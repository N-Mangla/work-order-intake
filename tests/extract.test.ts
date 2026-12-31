import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { POST } from "../app/api/extract/route.ts";
import { samples } from "../lib/samples.ts";

function setModel(t: TestContext, model?: string) {
  const previous = process.env.OLLAMA_MODEL;
  if (model === undefined) delete process.env.OLLAMA_MODEL;
  else process.env.OLLAMA_MODEL = model;

  t.after(() => {
    if (previous === undefined) delete process.env.OLLAMA_MODEL;
    else process.env.OLLAMA_MODEL = previous;
  });
}

function extract(note: unknown) {
  return POST(new Request("http://localhost/api/extract", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ note }),
  }));
}

function modelResponse(extraction: unknown) {
  return Response.json({
    done: true,
    message: { content: JSON.stringify(extraction) },
  });
}

const note = "The scanner at the York warehouse will not power on. Please come Monday morning.";

test("invalid requests are rejected before contacting the model", async (t) => {
  setModel(t, "test-model");
  const upstream = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected model request");
  });
  const malformed = await POST(new Request("http://localhost/api/extract", {
    method: "POST",
    body: "{",
  }));
  assert.equal(malformed.status, 400);

  for (const value of [undefined, 42, " ", "123!", "a".repeat(4001)]) {
    const response = await extract(value);
    assert.equal(response.status, 400);
    assert.equal(typeof (await response.json()).error, "string");
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test("bundled samples work without a configured model", async (t) => {
  setModel(t);
  const upstream = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected model request");
  });
  for (const sample of samples) {
    const response = await extract(`  ${sample.note}\n`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { draft: sample.draft, source: "sample" });
  }
  const unavailable = await extract(note);
  assert.equal(unavailable.status, 503);
  assert.equal(upstream.mock.callCount(), 0);
});

test("live extraction keeps quoted evidence and leaves the exact schedule unconfirmed", async (t) => {
  setModel(t, "test-model");
  t.mock.method(globalThis, "fetch", async () => modelResponse({
    site: " York warehouse ",
    issue: "Scanner will not power on",
    requestedTiming: "Monday morning",
    siteExcerpts: ["at the York warehouse", "at the York warehouse", "at a different warehouse"],
    ambiguousSite: false,
  }));

  const response = await extract(note);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    source: "live",
    draft: {
      fields: {
        site: "York warehouse",
        issue: "Scanner will not power on",
        scheduledDate: "",
        scheduledTime: "",
      },
      requestedTiming: "Monday morning",
      siteExcerpts: ["at the York warehouse"],
      siteReviewReason: null,
    },
  });
});

test("unsupported model claims require site review rather than automatic confirmation", async (t) => {
  setModel(t, "test-model");
  t.mock.method(globalThis, "fetch", async () => modelResponse({
    site: "Leeds office",
    issue: null,
    requestedTiming: "Tuesday afternoon",
    siteExcerpts: ["at the Leeds office", "at the York warehouse"],
    ambiguousSite: false,
  }));

  const response = await extract(note);
  assert.equal(response.status, 200);
  const { draft } = await response.json();
  assert.equal(draft.fields.site, "Leeds office");
  assert.equal(draft.fields.issue, "");
  assert.equal(draft.requestedTiming, "");
  assert.deepEqual(draft.siteExcerpts, ["at the York warehouse"]);
  assert.equal(draft.siteReviewReason, "Check the original request and confirm where service is needed.");
});

test("an explicitly ambiguous site requires confirmation even with valid evidence", async (t) => {
  setModel(t, "test-model");
  t.mock.method(globalThis, "fetch", async () => modelResponse({
    site: "York warehouse",
    issue: "Scanner will not power on",
    requestedTiming: null,
    siteExcerpts: ["at the York warehouse"],
    ambiguousSite: true,
  }));

  const response = await extract(note);
  assert.equal(response.status, 200);
  const { draft } = await response.json();
  assert.equal(draft.requestedTiming, "");
  assert.equal(draft.siteReviewReason, "Check the original request and confirm where service is needed.");
});

test("invalid upstream output and upstream failure return a recoverable error", async (t) => {
  setModel(t, "test-model");
  t.mock.method(console, "error", () => {});
  const responses = [
    modelResponse({ site: "York warehouse" }),
    new Response("service unavailable", { status: 503 }),
  ];
  t.mock.method(globalThis, "fetch", async () => {
    const response = responses.shift();
    assert.ok(response, "Unexpected model request");
    return response;
  });

  for (let i = 0; i < 2; i++) {
    const response = await extract(note);
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.match(body.error, /Try again or use a sample request/);
    assert.equal(body.draft, undefined);
  }
});
