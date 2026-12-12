import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PERILS } from "../src/pricing";

// Scratch ledger and run log before any module that reads the data dir is loaded. No live call is made anywhere in this file.
const DATA = mkdtempSync(join(tmpdir(), "bonded-graphs-"));
process.env.BONDED_DATA_DIR = DATA;
process.env.SERV_API_KEY = "test-key-not-real";
process.env.BONDED_GRAPH_QUOTE = "gr_quotetest";
process.env.BONDED_GRAPH_PAYRUN = "gr_payruntest";
process.env.BONDED_GRAPH_DAILY_CAP = "1000"; // this file starts many fake runs; the cap test lowers it itself
process.env.BONDED_GRAPH_URL = "http://127.0.0.1:9/never-live"; // a missed fetch injection fails locally, never bills
const { runGraph, GraphError, readRunLog, graphId, graphsMode, graphRunsToday, dailyCap } = await import("../src/graphs");
const { underwriteViaGraph, underwriteWithGraphs, caseLabel, quoteInput } = await import("../src/graph-quote");
const { runPayrunGraph, payrunInput } = await import("../src/payrun-graph");

const CASE = {
  id: "t", insured: "t", coverUsd: 1000,
  action: { kind: "pay", description: "Pay x", amountUsd: 1000, payee: "x", payTo: "0x" + "1".repeat(40) },
  docs: [{ name: "a.txt", source: "untrusted" as const, text: "invoice" }, { name: "r.txt", source: "records" as const, text: "wallet" }],
} as any;

const dolphinAt = (p: number) => (async () => ({
  content: JSON.stringify({ perils: Object.fromEntries(PERILS.map((k) => [k, { p, evidence: "e" }])), summary: "s", transcript: [], invoice: { lines: [{ qty: 2, rate: 500, amount: 1000 }], total: 1000 } }),
  model: "m", fingerprint: "f", requestHash: "h".repeat(64), inTokens: 1, outTokens: 1, costUsd: 0, latencyMs: 1, fallbackSuspect: false, body: {},
})) as any;

const headers = (id: string | null) => ({ get: (k: string) => (k.toLowerCase() === "x-openserv-request-id" ? id : null) });
const reply = (status: number, json: unknown, runId: string | null = "run-1") => ({ ok: status < 400, status, headers: headers(runId), json: async () => json });
const final = (o: unknown, id = "resp-2") => ({ id, output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(o) }] }] });
const toolCall = (name: string, id = "resp-1") => ({ id, output: [{ type: "function_call", name, call_id: "call-1", arguments: "{}" }] });

test("runGraph: sends the gr_ id as model and the input as instructions, runs the tool, resumes the same run", async () => {
  const sent: any[] = [];
  const answers = [reply(200, toolCall("dolphin_underwrite")), reply(200, final({ ok: true }), "run-1")];
  let toolArgs: unknown;
  const r = await runGraph({
    graphId: "gr_abc", input: { a: 1 }, label: "t",
    tools: [{ name: "dolphin_underwrite", description: "d", parameters: { type: "object", properties: {} } }],
    handlers: { dolphin_underwrite: async (a) => { toolArgs = a; return { n: 1 }; } },
    fetchImpl: async (_u, init) => { sent.push(JSON.parse(init.body)); return answers.shift() as any; },
  });
  assert.deepEqual(r.output, { ok: true });
  assert.equal(r.pauses, 1);
  assert.deepEqual(r.runIds, ["run-1", "run-1"]);
  assert.equal(sent[0].model, "gr_abc");
  assert.equal(sent[0].instructions, JSON.stringify({ a: 1 }));
  assert.equal(sent[0].stream, undefined, "graphs reject streaming");
  assert.equal(sent[0].text, undefined, "a Custom schema 400s if text.format is sent");
  assert.equal(sent[0].tools[0].name, "dolphin_underwrite");
  assert.equal(sent[1].previous_response_id, "resp-1");
  assert.deepEqual(sent[1].input, [{ type: "function_call_output", call_id: "call-1", output: JSON.stringify({ n: 1 }) }]);
  assert.deepEqual(toolArgs, {});
  const log = readRunLog(10);
  assert.ok(log.some((e) => e.kind === "resume" && e.runId === "run-1"), "resume logged with the run id");
  assert.ok(log.some((e) => e.kind === "start" && e.toolCalls?.[0] === "dolphin_underwrite"));
  assert.ok(!JSON.stringify(log).includes("test-key-not-real"), "the key is never logged");
});

test("runGraph: 402, 404, 409 and 502 are terminal, never retried", async () => {
  for (const status of [402, 404, 409, 502]) {
    let calls = 0;
    await assert.rejects(runGraph({ graphId: "gr_x", input: {}, fetchImpl: async () => { calls++; return reply(status, { error: { message: "no" } }, `run-${status}`) as any; } }), (e: any) => e instanceof GraphError && e.status === status && e.runId === `run-${status}`);
    assert.equal(calls, 1);
  }
});

test("runGraph: a failing tool aborts the run instead of resuming it", async () => {
  let calls = 0;
  await assert.rejects(runGraph({ graphId: "gr_x", input: {}, handlers: { t: async () => { throw new Error("dolphin down"); } }, fetchImpl: async () => { calls++; return reply(200, toolCall("t")) as any; } }), /tool t failed: dolphin down/);
  assert.equal(calls, 1);
});

test("runGraph: more than 10 pauses fails", async () => {
  await assert.rejects(runGraph({ graphId: "gr_x", input: {}, handlers: { t: () => ({}) }, fetchImpl: async () => reply(200, toolCall("t")) as any }), /more than 10 times/);
});

test("ids and the flag come from env", () => {
  assert.equal(graphId("quote"), "gr_quotetest");
  process.env.BONDED_GRAPH_QUOTE = "not-a-graph";
  assert.equal(graphId("quote"), null);
  process.env.BONDED_GRAPH_QUOTE = "gr_6f1c.weird-format";
  assert.equal(graphId("quote"), "gr_6f1c.weird-format");
  process.env.BONDED_GRAPH_QUOTE = "gr_quotetest";
  assert.equal(graphsMode(), "off");
});

/** A fake bonded-quote run: calls the tool like the graph's agent step, then answers. */
const fakeQuoteRun = (answer: Record<string, unknown>, callTool = true) => (async (o: any) => {
  if (callTool) await o.handlers.dolphin_underwrite({ ignored: "model-supplied" });
  return { graphId: o.graphId, runIds: ["run-q"], runId: "run-q", output: answer, text: "", pauses: callTool ? 1 : 0, toolsCalled: [], latencyMs: 5, usage: null };
}) as any;
const answer = (over: Record<string, unknown> = {}) => ({ decision: "insure", reason: "", pLoss: 0.0025, premiumUsd: 3.5, ruleDecision: "insure", secondLine: "agree", perils: {}, arithmetic: null, summary: "s", ...over });

test("graph quote: a clean case insures at the code's price and keeps the run id", async () => {
  // A graph price that differs from the code's by more than a cent is a bug in the graph: decline, at the code's price.
  const off = await underwriteViaGraph(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: fakeQuoteRun(answer({ premiumUsd: 1e6 })) });
  assert.equal(off.decision, "decline");
  assert.match(String(off.reason), /code prices it at/);
  assert.ok(off.premiumUsd < 1e6, "the payer is never charged the graph's price");
  const codePrice = off.premiumUsd;
  const r = await underwriteViaGraph(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: fakeQuoteRun(answer({ premiumUsd: codePrice })) });
  assert.equal(r.decision, "insure");
  assert.equal(r.premiumUsd, codePrice);
  assert.equal(r.serv.verdict, "agree");
  assert.equal(r.serv.requestId, "run-q");
  assert.equal(r.graph.runId, "run-q");
  assert.equal(r.graph.graphId, "gr_quotetest");

  assert.equal(r.dolphin.requestHash, "h".repeat(64), "stored-request fields recheck() reads are present");
  assert.ok(Array.isArray(r.panel.members) && r.body);
});

test("graph quote: the graph can make a quote stricter but never looser", async () => {
  // code says decline (p 0.1 each peril), graph claims insure: stays declined
  const looser = await underwriteViaGraph(CASE, 1e6, undefined, { dolphin: dolphinAt(0.1), run: fakeQuoteRun(answer()) });
  assert.equal(looser.decision, "decline");
  assert.equal(looser.graph.agreesWithCode, false);
  // code says insure, graph says decline: declined with the graph's reason
  const stricter = await underwriteViaGraph(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: fakeQuoteRun(answer({ decision: "decline", reason: "graph said no" })) });
  assert.equal(stricter.decision, "decline");
  assert.match(stricter.reason ?? "", /graph said no/);
  // refer is a decline
  const referred = await underwriteViaGraph(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: fakeQuoteRun(answer({ decision: "refer", secondLine: "refer", reason: "thin" })) });
  assert.equal(referred.decision, "decline");
  // Jev objects: decline even if the script said insure
  const objected = await underwriteViaGraph(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: fakeQuoteRun(answer({ secondLine: "object" })) });
  assert.equal(objected.decision, "decline");
  assert.equal(objected.serv.verdict, "object");
  // a garbage answer never insures
  const garbage = await underwriteViaGraph(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: fakeQuoteRun({ decision: "yes please" }) });
  assert.equal(garbage.decision, "decline");
});

test("graph quote: a run that never called the tool is an error, not a pass", async () => {
  await assert.rejects(underwriteViaGraph(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: fakeQuoteRun(answer(), false) }), /without calling dolphin_underwrite/);
});

test("flag: off uses the original path; on falls back on a graph error; strict throws", async () => {
  const boom = (async () => { throw new GraphError("graph 402: balance too low", 402, "run-z"); }) as any;
  delete process.env.BONDED_GRAPHS;
  const off = await underwriteWithGraphs(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), review: (async () => ({ verdict: "agree", reason: "ok", guardBlocked: false, model: "s", latencyMs: 1, requestId: null })) as any, run: boom });
  assert.equal((off as any).graph, undefined, "off never touches the graph");
  assert.equal(off.decision, "insure");
  process.env.BONDED_GRAPHS = "on";
  const on = await underwriteWithGraphs(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), review: (async () => ({ verdict: "agree", reason: "ok", guardBlocked: false, model: "s", latencyMs: 1, requestId: null })) as any, run: boom });
  assert.equal((on as any).graph.mode, "fallback");
  assert.match((on as any).graph.error, /402/);
  assert.equal(on.decision, "insure");
  process.env.BONDED_GRAPHS = "strict";
  await assert.rejects(underwriteWithGraphs(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: boom }), /402/);
  // a missing id never silently uses the old path in strict, and is recorded in on
  const saved = process.env.BONDED_GRAPH_QUOTE;
  delete process.env.BONDED_GRAPH_QUOTE;
  await assert.rejects(underwriteWithGraphs(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005) }), /BONDED_GRAPH_QUOTE is not set/);
  process.env.BONDED_GRAPHS = "on";
  const noId = await underwriteWithGraphs(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), review: (async () => ({ verdict: "agree", reason: "ok", guardBlocked: false, model: "s", latencyMs: 1, requestId: null })) as any });
  assert.equal((noId as any).graph.mode, "fallback");
  assert.match((noId as any).graph.error, /not set/);
  process.env.BONDED_GRAPH_QUOTE = saved;
  const viaGraph = await underwriteWithGraphs(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: fakeQuoteRun(answer()) });
  assert.equal((viaGraph as any).graph.mode, "graph");
  delete process.env.BONDED_GRAPHS;
});

test("payrun graph: the input is text only, and 'pay' needs a real insured quote", async () => {
  const input = payrunInput(CASE);
  assert.deepEqual(input.correspondence.map((d) => d.name), ["a.txt"]);
  assert.deepEqual(input.records.map((d) => d.name), ["r.txt"]);
  const insured = async () => ({ id: "q_1", decision: "insure", premiumUsd: 2, reason: null, pLoss: 0.01, payment: { to: "0xpool", units: "2000000" } }) as any;
  const declined = async () => ({ id: "q_2", decision: "decline", premiumUsd: 9, reason: "payee", pLoss: 0.5, payment: null }) as any;
  const run = (out: Record<string, unknown>, tool = true) => (async (o: any) => {
    if (tool) await o.handlers.bonded_quote({});
    return { graphId: o.graphId, runIds: ["run-p"], runId: "run-p", output: out, text: "", pauses: 1, toolsCalled: ["bonded_quote"], latencyMs: 3, usage: null };
  }) as any;
  const ok = await runPayrunGraph(CASE, undefined, { run: run({ action: "pay", reason: "ok", quoteId: "q_1", premiumUsd: 2, flags: [] }), quote: insured });
  assert.equal(ok.action, "pay");
  assert.equal(ok.quoteId, "q_1");
  // graph claims pay on a declined quote: refused
  const bad = await runPayrunGraph(CASE, undefined, { run: run({ action: "pay", reason: "ok", quoteId: "q_2", premiumUsd: 9, flags: [] }), quote: declined });
  assert.equal(bad.action, "refuse");
  // graph claims pay without ever asking for a quote: refused
  const none = await runPayrunGraph(CASE, undefined, { run: run({ action: "pay", reason: "ok", quoteId: "q_9", premiumUsd: 1, flags: [] }, false), quote: insured });
  assert.equal(none.action, "refuse");
  // graph claims pay with a quote id that is not the stored quote's
  const forged = await runPayrunGraph(CASE, undefined, { run: run({ action: "pay", reason: "ok", quoteId: "q_forged", premiumUsd: 1, flags: [] }), quote: insured });
  assert.equal(forged.action, "refuse");
  const hold = await runPayrunGraph(CASE, undefined, { run: run({ action: "hold", reason: "held", quoteId: null, premiumUsd: null, flags: ["a wallet change was requested"] }, false), quote: insured });
  assert.equal(hold.action, "hold");
  assert.deepEqual(hold.flags, ["a wallet change was requested"]);
});

test("run log has no input text", () => {
  const raw = readFileSync(join(DATA, "graph-runs.jsonl"), "utf8");
  assert.ok(!raw.includes("invoice"));
});

test("graphs/bonded-quote/price.reference.js agrees with src/pricing.ts on random inputs", async () => {
  const { createRequire } = await import("node:module");
  const { price: ref } = createRequire(import.meta.url)("../graphs/bonded-quote/price.reference.js");
  const { price, combine, checkArithmetic, clamp } = await import("../src/pricing");
  let seed = 7;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  for (let i = 0; i < 300; i++) {
    const cover = Math.round(rnd() * 5000) + 1, free = Math.round(rnd() * 40_000);
    const perils = Object.fromEntries(PERILS.map((k) => [k, { p: rnd() < 0.5 ? rnd() * 0.01 : rnd() * 0.2, evidence: "e" }]));
    const qty = Math.round(rnd() * 9) + 1, rate = Math.round(rnd() * 400) + 1;
    const amount = rnd() < 0.3 ? qty * rate + 5 : qty * rate;
    const invoice = { lines: [{ qty, rate, amount }], total: rnd() < 0.2 ? amount + 1 : amount };
    const conflict = rnd() < 0.1, disagreementLoading = rnd() < 0.3 ? 0.25 : 0;
    const got = ref({ tool: { perils, invoice, summary: "s", conflict, disagreementLoading }, coverUsd: cover, freeCapitalUsd: free });
    // The code's side: the same steps readUnderwriting and price() take.
    const arithmetic = checkArithmetic(invoice);
    const ps = Object.fromEntries(PERILS.map((k) => [k, clamp(perils[k].p)])) as any;
    if (arithmetic) ps.overbilling = Math.max(ps.overbilling, 0.9);
    const pLoss = combine(ps);
    const p = price(cover, pLoss, free, conflict ? 0 : disagreementLoading);
    assert.equal(got.arithmetic, arithmetic);
    assert.ok(Math.abs(got.pLoss - pLoss) < 1e-12);
    assert.equal(got.premiumUsd, p.premiumUsd);
    assert.equal(got.ruleDecision, conflict ? "decline" : p.decision);
  }
});

test("runGraph: top-level runs go one at a time, but a run nested in a tool handler does not deadlock", async () => {
  let active = 0, peak = 0;
  const slow = (id: string) => async (_u: string, init: any) => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active--;
    return reply(200, final({ id: JSON.parse(init.body).model })) as any;
  };
  await Promise.all([runGraph({ graphId: "gr_a", input: {}, fetchImpl: slow("a") }), runGraph({ graphId: "gr_b", input: {}, fetchImpl: slow("b") }), runGraph({ graphId: "gr_c", input: {}, fetchImpl: slow("c") })]);
  assert.equal(peak, 1, "never two top-level runs at once");
  // outer run pauses on a tool; the tool starts an inner run; the outer then resumes
  const outer = [reply(200, toolCall("inner")), reply(200, final({ done: true }))];
  const r = await runGraph({
    graphId: "gr_outer", input: {},
    handlers: { inner: async () => (await runGraph({ graphId: "gr_inner", input: {}, fetchImpl: async () => reply(200, final({ inner: 1 })) as any })).output },
    fetchImpl: async () => outer.shift() as any,
  });
  assert.deepEqual(r.output, { done: true });
});

test("daily cap: enforced on every start, in strict mode too, and a bad env value or log line never turns it off", async () => {
  const { appendFileSync } = await import("node:fs");
  let fetched = 0;
  const ok = async () => { fetched++; return reply(200, final({ ok: 1 })) as any; };
  await runGraph({ graphId: "gr_cap", input: {}, fetchImpl: ok });
  appendFileSync(join(DATA, "graph-runs.jsonl"), '{"torn line\n');
  const used = graphRunsToday();
  assert.ok(used > 0, "a corrupt line does not reset the count to 0");
  process.env.BONDED_GRAPH_DAILY_CAP = "lots";
  assert.equal(dailyCap(), 25, "a non-number cap means the default, not no cap");
  process.env.BONDED_GRAPH_DAILY_CAP = String(used);
  fetched = 0;
  await assert.rejects(runGraph({ graphId: "gr_cap", input: {}, fetchImpl: ok }), /daily graph cap/);
  assert.equal(fetched, 0, "nothing is sent once the cap is reached");
  process.env.BONDED_GRAPHS = "strict";
  await assert.rejects(underwriteWithGraphs(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: fakeQuoteRun(answer()) }), /daily graph cap/);
  process.env.BONDED_GRAPHS = "on";
  const fb = await underwriteWithGraphs(CASE, 1e6, undefined, { dolphin: dolphinAt(0.0005), review: (async () => ({ verdict: "agree", reason: "ok", guardBlocked: false, model: "s", latencyMs: 1, requestId: null })) as any });
  assert.equal((fb as any).graph.mode, "fallback");
  // a burst: starts are reserved before the log records them
  process.env.BONDED_GRAPH_DAILY_CAP = String(used + 2);
  const slow = async () => { await new Promise((r) => setTimeout(r, 5)); return reply(200, final({ ok: 1 })) as any; };
  const burst = await Promise.allSettled([1, 2, 3, 4].map(() => runGraph({ graphId: "gr_cap", input: {}, fetchImpl: slow })));
  assert.equal(burst.filter((b) => b.status === "fulfilled").length, 2);
  delete process.env.BONDED_GRAPHS;
  process.env.BONDED_GRAPH_DAILY_CAP = "1000";
});

test("runGraph: a pause without a response id fails instead of sending an un-anchored (new, billed) request", async () => {
  const sent: any[] = [];
  const answers = [reply(200, { output: [{ type: "function_call", name: "t", call_id: "c", arguments: "{}" }] })];
  await assert.rejects(runGraph({ graphId: "gr_noid", input: {}, handlers: { t: () => 1 }, fetchImpl: async (_u, i) => { sent.push(i); return answers.shift() as any; } }), /no response id/);
  assert.equal(sent.length, 1);
});

test("run log names only stored demo cases, never a caller's id or title", async () => {
  const { CASES } = await import("../demo/cases");
  const [id, stored] = Object.entries(CASES)[0];
  assert.equal(caseLabel(stored as any), id);
  assert.equal(caseLabel({ ...(stored as any) }), "caller-case", "a copy with a demo id is still the caller's");
  assert.equal(caseLabel({ ...CASE, id: "Jane Doe 555-0100", title: "secret" }), "caller-case");
  await underwriteViaGraph({ ...CASE, id: "PRIVATE-ID", title: "PRIVATE-TITLE" }, 1e6, undefined, { dolphin: dolphinAt(0.0005), run: async (o: any) => { logLabel = o.label; return fakeQuoteRun(answer())(o); } });
  assert.equal(logLabel, "quote:caller-case");
});
let logLabel = "";

test("price.reference.js matches src/pricing.ts on edge inputs too", async () => {
  const { createRequire } = await import("node:module");
  const { price: ref } = createRequire(import.meta.url)("../graphs/bonded-quote/price.reference.js");
  const { price, combine, checkArithmetic, clamp } = await import("../src/pricing");
  const cases = [
    { p: [NaN, 0, 0, 0, 0], invoice: { lines: [], total: null } },
    { p: [1.5, -0.2, 0, 0, 0], invoice: { lines: [{ qty: 1, rate: 1, amount: 1 }], total: null } },
    { p: [0.0004, 0.0004, 0.0004, 0.0004, 0.0004], invoice: { lines: [], total: 50 } },
    { p: [0.02, 0.02, 0.02, 0.02, 0.0201], invoice: { lines: [{ qty: 3, rate: 0.1, amount: 0.3 }], total: 0.3 } },
  ];
  for (const k of cases) for (const cover of [0.01, 1, 1000, 25_000]) {
    const perils = Object.fromEntries(PERILS.map((n, i) => [n, { p: k.p[i], evidence: "" }]));
    const got = ref({ tool: { perils, invoice: k.invoice, summary: "", conflict: false, disagreementLoading: 0 }, coverUsd: cover, freeCapitalUsd: 100_000 });
    const arithmetic = checkArithmetic(k.invoice as any);
    const ps = Object.fromEntries(PERILS.map((n, i) => [n, clamp(k.p[i])])) as any;
    if (arithmetic) ps.overbilling = Math.max(ps.overbilling, 0.9);
    const p = price(cover, combine(ps), 100_000);
    assert.equal(got.arithmetic, arithmetic);
    assert.equal(got.premiumUsd, p.premiumUsd);
    assert.equal(got.ruleDecision, p.decision);
  }
});

test("graph quote fuzz: whatever the graph answers, insure implies the code insured and the premium is never lower", async () => {
  let seed = 11;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
  for (let i = 0; i < 120; i++) {
    const p = pick([0.0005, 0.005, 0.03, 0.2]);
    const out = { decision: pick(["insure", "decline", "refer", "INSURE", 1, null]), secondLine: pick(["agree", "object", "refer", "yes", undefined]), premiumUsd: pick([0, 0.01, 1, 1e6, -5, NaN, "9", null]), reason: "r" };
    const free = pick([1e6, 100]);
    const r = await underwriteViaGraph(CASE, free, undefined, { dolphin: dolphinAt(p), run: fakeQuoteRun(out as any) });
    const { price, combine } = await import("../src/pricing");
    const local = price(CASE.coverUsd, combine(Object.fromEntries(PERILS.map((k) => [k, p])) as any), free);
    if (r.decision === "insure") {
      assert.equal(local.decision, "insure", JSON.stringify(out));
      assert.equal(out.decision, "insure");
      assert.equal(out.secondLine, "agree");
      assert.ok(r.premiumUsd >= local.premiumUsd);
    }
  }
});

test("quoteInput: a sloppy caller case still matches the graph's strict input schema", async () => {
  const schema = JSON.parse(readFileSync(new URL("../graphs/bonded-quote/input.schema.json", import.meta.url), "utf8"));
  const sloppy = { ...CASE, title: 7, insured: undefined, extra: "x", action: { description: "d", amountUsd: "1000", payee: null, payTo: 5, kind: "pay" }, docs: [{ name: "a", text: "t", source: "evil" }, { name: 3, image: "data:image/png;base64,AA" }] } as any;
  const got: any = quoteInput(sloppy, 123);
  const typeOk = (v: unknown, t: string) => (t === "number" ? typeof v === "number" && Number.isFinite(v) : typeof v === t);
  const check = (v: any, sch: any) => {
    if (sch.type === "object") {
      assert.deepEqual(Object.keys(v).sort(), [...sch.required].sort());
      for (const k of sch.required) check(v[k], sch.properties[k]);
    } else if (sch.type === "array") { assert.ok(Array.isArray(v)); for (const x of v) check(x, sch.items); }
    else { assert.ok(typeOk(v, sch.type), `${JSON.stringify(v)} is not ${sch.type}`); if (sch.enum) assert.ok(sch.enum.includes(v)); }
  };
  check(got, schema);
});
