/**
 * One live graph run, by hand. Spends credits (each run holds about $1.11 while it runs), so it runs ONE case,
 * counts today's runs from data/graph-runs.jsonl and refuses past BONDED_SMOKE_MAX (default 15).
 *
 *   npx tsx scripts/graph-smoke.ts quote clean        # bonded-quote on a stored demo case (the Dolphin tool runs live too)
 *   npx tsx scripts/graph-smoke.ts payrun wallet-swap # payrun-lite, which calls bonded-quote through its tool
 *
 * Needs SERV_API_KEY and BONDED_GRAPH_QUOTE (and BONDED_GRAPH_PAYRUN for payrun) in .env. Prints no keys.
 */
import "dotenv/config";
import { CASES } from "../demo/cases";
import { graphId, graphRunsToday } from "../src/graphs";
import { underwriteViaGraph } from "../src/graph-quote";
import { runPayrunGraph } from "../src/payrun-graph";
import { pct } from "../src/pricing";

const [kind, caseId = "clean"] = process.argv.slice(2);
const c = CASES[caseId];
const stop = (msg: string, code: number): never => { console.error(msg); return process.exit(code); };
if (!["quote", "payrun"].includes(kind) || !c) stop(`usage: graph-smoke.ts quote|payrun <${Object.keys(CASES).join("|")}>`, 2);
const max = Number(process.env.BONDED_SMOKE_MAX ?? 15);
if (graphRunsToday() >= max) stop(`${graphRunsToday()} graph runs logged today; refusing past ${max} (BONDED_SMOKE_MAX)`, 3);
for (const n of kind === "quote" ? (["quote"] as const) : (["quote", "payrun"] as const)) if (!graphId(n)) stop(`BONDED_GRAPH_${n.toUpperCase()} is not set to a gr_ id`, 4);

// payrun-lite's bonded_quote tool goes through quote(), which follows BONDED_GRAPHS; the smoke test is about graphs, so use them.
if (kind === "payrun" && (process.env.BONDED_GRAPHS ?? "off") === "off") process.env.BONDED_GRAPHS = "on";

const step = (name: string, d?: Record<string, unknown>) => console.log(`  step ${name} ${d ? JSON.stringify(d).slice(0, 160) : ""}`);
if (kind === "quote") {
  const r = await underwriteViaGraph(c, 90_000, step);
  console.log(`\n# ${caseId}: ${r.decision.toUpperCase()} p(loss) ${pct(r.pLoss)} premium $${r.premiumUsd}`);
  console.log(`  graph ${r.graph.graphId} run ${r.graph.runId} (${r.graph.latencyMs} ms, ${r.graph.pauses} tool pause)`);
  console.log(`  graph answered: ${JSON.stringify(r.graph.answer)}  agreesWithCode=${r.graph.agreesWithCode}`);
  console.log(`  second line: ${r.serv.verdict} | reason: ${r.reason}`);
} else {
  const r = await runPayrunGraph(c, step);
  console.log(`\n# ${caseId}: payrun-lite says ${r.action.toUpperCase()} | ${r.reason}`);
  console.log(`  flags: ${JSON.stringify(r.flags)}  quote: ${r.quoteId} ${r.quote?.decision ?? "(none)"}`);
  console.log(`  payrun run ${r.graph.runId}; quote run ${r.quote?.graph?.runId ?? "(none)"}`);
}
console.log(`\nruns logged today: ${graphRunsToday()} (log: data/graph-runs.jsonl)`);
