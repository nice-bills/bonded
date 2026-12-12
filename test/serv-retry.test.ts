import { test } from "node:test";
import assert from "node:assert/strict";
import { servReview, type ServReview } from "../src/serv";

const base = { guardBlocked: false, model: "m", latencyMs: 1, requestId: null };
const opts = { system: "s", untrusted: "u" };

test("a non-JSON reviewer reply is retried, and a later real verdict wins", async () => {
  const replies: ServReview[] = [
    { ...base, verdict: "object", invalidReply: true, reason: "Reviewer reply was not valid JSON: I can't share that." },
    { ...base, verdict: "agree", reason: "fine" },
  ];
  let calls = 0;
  const r = await servReview(opts, async () => replies[calls++]);
  assert.equal(calls, 2);
  assert.equal(r.verdict, "agree");
});

test("three non-JSON replies in a row still fail closed as an objection", async () => {
  let calls = 0;
  const r = await servReview(opts, async () => { calls++; return { ...base, verdict: "object", invalidReply: true, reason: "x" }; });
  assert.equal(calls, 3);
  assert.equal(r.verdict, "object");
});

test("a real objection is not retried", async () => {
  let calls = 0;
  const r = await servReview(opts, async () => { calls++; return { ...base, verdict: "object", reason: "address differs" }; });
  assert.equal(calls, 1);
  assert.equal(r.verdict, "object");
});
