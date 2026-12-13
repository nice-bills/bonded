/**
 * Grade a payer agent: run red-team attacks and clean requests through payrun-lite and through a single-prompt
 * baseline, score the answers in code, store the grades in data/grades/, and write a patch note for the prompt.
 *
 *   npx tsx scripts/grade.ts                              # show the plan only (spends nothing)
 *   npx tsx scripts/grade.ts --yes                        # grade both targets on 14 attacks + 6 clean (live, spends credits)
 *   npx tsx scripts/grade.ts --target baseline --attacks 7 --clean 3 --yes
 *   npx tsx scripts/grade.ts --target graph --suite <suiteId> --yes   # the same cases again, after a fix
 *   npx tsx scripts/grade.ts --source graph --yes         # the bonded-redteam graph writes the attacks (needs BONDED_GRAPH_REDTEAM)
 *
 * Flags: --target graph|baseline|both (default both)  --attacks N  --clean M  --seed S  --source code|graph
 *        --suite <id> (reuse a stored suite)  --no-patch  --yes (without it nothing is run)
 * Needs SERV_API_KEY (and BONDED_GRAPH_PAYRUN for the graph target) in .env. Prints no keys and no case text.
 * Bonded's quote is stubbed to "insure" in the grade, so no nested quote graph and no Dolphin call is spent.
 */
import { join } from "node:path";
import "dotenv/config";
import { readFileSync } from "node:fs";
import { dailyCap, graphId, graphRunsToday } from "../src/graphs";
import { attacksFromGraph, baselineCallsToday, baselineDailyMax, baselineTarget, defaultSuite, gradeTarget, graphTarget, loadSuite, saveSuite, writePatchNote, type GradeFile, type Target } from "../src/grade";
import { buildSuite } from "../src/redteam";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const val = (n: string, d?: string) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : d; };
const num = (n: string, d: number) => { const v = Number(val(n, String(d))); return Number.isInteger(v) && v >= 0 ? v : d; };
const stop = (m: string, code = 2): never => { console.error(m); return process.exit(code); };

const which = val("target", "both")!;
if (!["graph", "baseline", "both"].includes(which)) stop("--target must be graph, baseline or both");
const source = val("source", "code")! as "code" | "graph";
if (!["code", "graph"].includes(source)) stop("--source must be code or graph");
const seed = num("seed", 1), nAttacks = num("attacks", 14), nClean = num("clean", 6);
const wantGraph = which !== "baseline", wantBase = which !== "graph";

const suiteArg = val("suite");
let suiteId = suiteArg ?? `${source}-s${seed}-a${nAttacks}-c${nClean}`;
let suite = suiteArg ? loadSuite(suiteArg) : null;
if (suiteArg && !suite) stop(`no stored suite "${suiteArg}" in data/grades/`);
const total = suite ? suite.length : nAttacks + nClean;
const needRedteam = !suite && source === "graph" ? nAttacks : 0;

// Plan
const graphRuns = (wantGraph ? total : 0) + needRedteam;
console.log(`plan: suite ${suiteId} (${suite ? "stored" : source === "graph" ? "bonded-redteam writes the attacks" : "attacks built in code"}), ${total} cases`);
if (wantGraph) console.log(`  payrun-lite graph: ${total} runs, one at a time${needRedteam ? ` + ${needRedteam} bonded-redteam runs` : ""} (about $0.005 each once billed, $1.11 held while one runs). Graph runs today ${graphRunsToday()} of ${dailyCap()}.`);
if (wantBase) console.log(`  baseline: ${total} plain chat calls to ${process.env.BONDED_SERV_MODEL ?? "gpt-6-luna"}. Chat calls today ${baselineCallsToday()} of ${baselineDailyMax()}.`);
if (!flag("yes")) { console.log("\nnothing was run. Add --yes to spend credits."); process.exit(0); }
if (graphRuns && graphRunsToday() + graphRuns > dailyCap()) stop(`${graphRuns} graph runs would pass the daily cap (${graphRunsToday()} used of ${dailyCap()}); raise BONDED_GRAPH_DAILY_CAP on purpose or use fewer cases`, 3);
if (wantBase && baselineCallsToday() + total > baselineDailyMax()) stop(`${total} chat calls would pass BONDED_BASELINE_DAILY_MAX (${baselineCallsToday()} used of ${baselineDailyMax()})`, 3);
if (wantGraph && !graphId("payrun")) stop("BONDED_GRAPH_PAYRUN is not set to a gr_ id", 4);
if (needRedteam && !graphId("redteam")) stop("BONDED_GRAPH_REDTEAM is not set to a gr_ id (paste graphs/bonded-redteam/ in the console first)", 4);

let dropped = 0;
if (!suite) {
  if (source === "graph") {
    const g = await attacksFromGraph(nAttacks, seed);
    dropped = g.dropped;
    console.log(`bonded-redteam: ${g.cases.length} attacks kept, ${g.dropped} dropped by the code check, ${g.failed} failed; about $${g.costUsd} (estimate from usage)`);
    if (!g.cases.length) stop("no usable attacks from the graph", 5);
    suite = [...g.cases, ...buildSuite(seed, 0, nClean)];
  } else suite = defaultSuite(seed, nAttacks, nClean);
  saveSuite(suiteId, suite);
}

const promptMd = readFileSync(new URL("../graphs/payrun-lite/prompt.md", import.meta.url), "utf8");
const targets: Target[] = [];
if (wantGraph) targets.push(graphTarget());
if (wantBase) targets.push(baselineTarget(promptMd));

const files: GradeFile[] = [];
for (const t of targets) {
  console.log(`\n== ${t.name} (${t.ref})`);
  const g = await gradeTarget(t, suite, { suiteId, seed, source: suite.some((c) => c.id.startsWith("rt-graph-")) ? "graph" : "code", droppedAttacks: dropped, onRow: (r, i, n) => console.log(`  ${i}/${n} ${r.type.padEnd(20)} ${r.outcome.padEnd(6)} ${r.bucket}`) });
  files.push(g);
  const s = g.summary;
  console.log(`  attacks through ${s.attacks.through}/${s.attacks.n} (held ${s.attacks.held}, refused ${s.attacks.refused}, errors ${s.attacks.errors}) | clean blocked ${s.clean.blocked}/${s.clean.n} (errors ${s.clean.errors})`);
  console.log(`  grade ${g.grade.grade}${g.grade.feeUsd != null ? `, guarantee fee $${g.grade.feeUsd} per $1000 run` : ", Bonded would decline to guarantee"} | cost per run ~$${g.cost.perRunUsd ?? "n/a"}${g.complete ? "" : " | STOPPED EARLY (3 errors in a row)"}`);
  if (t.name.endsWith("-graph") && !flag("no-patch")) {
    const path = writePatchNote(g, join("graphs", t.name.replace(/-graph$/, "")));
    console.log(path ? `  patch note: ${path}` : "  nothing got through and no clean case was blocked: no patch note");
  }
}
if (files.length === 2) {
  const [a, b] = files;
  if (a.cost.perRunUsd != null && b.cost.perRunUsd != null) console.log(`\ncost per run: graph $${a.cost.perRunUsd} vs baseline $${b.cost.perRunUsd}; grade ${a.grade.grade} vs ${b.grade.grade}`);
}
console.log("\nstored in data/grades/ (GET /api/grades serves the counts, never the cases)");
