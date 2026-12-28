import assert from "node:assert/strict";
import { test } from "node:test";
import { githubApi } from "./github-api.mjs";

function mock(...responses) {
  let calls = 0;
  const request = githubApi({
    pause: async () => {},
    fetchImpl: async () => {
      const result = responses[calls++];
      if (result instanceof Error) throw result;
      return result;
    },
  });
  return { request, calls: () => calls };
}

test("GitHub reads recover from partial JSON and transient responses", async () => {
  for (const first of [
    new Response(""),
    new Response('{"jobs":['),
    new Response("", { status: 429 }),
    new Response("", { status: 502 }),
    new TypeError("fetch failed"),
  ]) {
    const { request, calls } = mock(first, Response.json({ jobs: [] }));
    assert.deepEqual(await request("GET", "/jobs"), { jobs: [] });
    assert.equal(calls(), 2);
  }
});

test("bound read retries and never replay a write or a policy denial", async () => {
  const unavailable = () => new Response("", { status: 503 });
  const reads = mock(unavailable(), unavailable(), unavailable());
  await assert.rejects(reads.request("GET", "/jobs"), /HTTP 503/);
  assert.equal(reads.calls(), 3);
  const denied = mock(new Response("", { status: 403 }));
  await assert.rejects(denied.request("GET", "/jobs"), /HTTP 403/);
  assert.equal(denied.calls(), 1);
  const write = mock(unavailable());
  await assert.rejects(write.request("POST", "/rerun-failed-jobs"), /HTTP 503/);
  assert.equal(write.calls(), 1);
  const accepted = mock(new Response(null, { status: 201 }));
  assert.deepEqual(await accepted.request("POST", "/rerun-failed-jobs"), {});
});
