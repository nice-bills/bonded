/**
 * Quoting on the bonded-quote graph (OpenServ Graph Sharding).
 *
 * The graph is the pricing terms: one agent step calls our `dolphin_underwrite` tool, a script prices it
 * (clamp, arithmetic check, combined p(loss), premium, decline rules), a Jev decision step is the second-line
 * reviewer (agree / object / refer), and scripts write the final answer. See graphs/bonded-quote/.
 *
 * The code stays authoritative: the app already holds Dolphin's raw answer (it ran the tool), so it re-prices
 * locally with src/pricing.ts. The graph may only make a quote STRICTER (decline, refer, or a higher premium);
 * it can never turn a local decline into an insure.
 */
import { underwrite, quoteResult, runPanel, type PanelResult, type Step, type UnderwriteDeps } from "./underwrite";
import type { Case } from "./case";
import { PERILS, pct, round2 } from "./pricing";
import { dailyCap, graphId, graphRunsToday, graphsMode, runGraph, type GraphRunResult, type GraphTool } from "./graphs";
import type { ServReview } from "./serv";
import { CASES } from "../demo/cases";

/** The run log is served publicly (GET /api/graphs): only a stored demo case is named; a caller's own id or title never is. */
export function caseLabel(c: Case): string {
  const id = typeof c.id === "string" ? c.id : "";
  return id && Object.hasOwn(CASES, id) && (CASES as Record<string, unknown>)[id] === c ? id : "caller-case";
}

export const QUOTE_TOOL: GraphTool = {
  name: "dolphin_underwrite",
  description: "Read the whole case file with Bonded's pinned open-weight underwriter and return per-peril probabilities with evidence, the invoice figures as printed, and a one-sentence summary. Takes no arguments: the caller already holds the case.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

/** What the graph is told about the case: text only (images stay with the tool). */
export function quoteInput(c: Case, freeCapitalUsd: number) {
  // The graph's input schema is strict, but validateCase does not type every field of a caller's own case:
  // coerce here so a sloppy case cannot burn a capped run on a 400 (whose error text could echo its input).
  const s = (x: unknown) => (typeof x === "string" ? x : x == null ? "" : String(x));
  const n = (x: unknown) => (Number.isFinite(Number(x)) ? Number(x) : 0);
  const a = c.action ?? ({} as Case["action"]);
  return {
    case: {
      title: s(c.title),
      insured: s(c.insured),
      coverUsd: n(c.coverUsd),
      freeCapitalUsd: n(freeCapitalUsd),
      action: { description: s(a.description), amountUsd: n(a.amountUsd), payee: s(a.payee), payTo: s(a.payTo) },
      documents: c.docs.map((d) => ({ name: s(d.name), source: d.source === "records" ? ("records" as const) : ("untrusted" as const) })),
    },
  };
}

/** The tool result the graph's script step receives: Dolphin's figures, nothing the model could have retyped. */
export function toolResult(r: PanelResult) {
  const perils = Object.fromEntries(PERILS.map((k) => [k, { p: r.uw.perils[k].p, evidence: r.uw.perils[k].evidence }]));
  return {
    perils,
    invoice: { lines: r.uw.invoice?.lines ?? [], total: r.uw.invoice?.total ?? null },
    summary: r.uw.summary,
    conflict: r.verdict.conflict,
    disagreementLoading: r.verdict.disagreementLoading,
  };
}

export interface GraphDeps extends UnderwriteDeps {
  run?: typeof runGraph;
}

export interface GraphMeta {
  mode: "graph";
  graphId: string;
  runId: string | null;
  runIds: string[];
  pauses: number;
  latencyMs: number;
  /** What the graph answered, before the code's own price was applied. */
  answer: { decision: string; premiumUsd: number | null; pLoss: number | null; secondLine: string | null; ruleDecision: string | null };
  /** True when the graph's price and decision equal the local recomputation. */
  agreesWithCode: boolean;
}

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

export async function underwriteViaGraph(c: Case, freeCapitalUsd: number, step: Step = () => {}, deps: GraphDeps = {}) {
  const id = graphId("quote");
  if (!id) throw new Error("BONDED_GRAPH_QUOTE is not set to a gr_ id");
  const run = deps.run ?? runGraph;

  // The panel runs inside the tool call; keep its promise so a graph that never calls the tool is an error, not a silent pass.
  const held: { panel?: Promise<PanelResult> } = {};
  step("graph", { graph: "bonded-quote", id });
  const g: GraphRunResult = await run({
    graphId: id,
    label: `quote:${caseLabel(c)}`,
    input: quoteInput(c, freeCapitalUsd),
    tools: [QUOTE_TOOL],
    // Handlers ignore anything the model passes: the tool always reads THIS case.
    handlers: { dolphin_underwrite: async () => toolResult(await (held.panel ??= runPanel(c, freeCapitalUsd, step, deps.dolphin))) },
  });
  if (!held.panel) throw new Error("the bonded-quote graph finished without calling dolphin_underwrite");
  const r = await held.panel;

  const out = g.output ?? {};
  const answerDecision = ["insure", "decline", "refer"].includes(out.decision) ? (out.decision as string) : "decline";
  const secondLine = ["agree", "object", "refer"].includes(out.secondLine) ? (out.secondLine as string) : "object";
  const graphPremium = num(out.premiumUsd);
  const local = r.price; // src/pricing.ts on Dolphin's own numbers: the authoritative price

  let decision: "insure" | "decline" = "insure";
  let reason: string | null = null;
  if (r.verdict.conflict) {
    decision = "decline";
    reason = `Panel disagreement: the two underwriters do not agree on insurability (p(loss) ${pct(r.verdict.pLossList[0])} vs ${pct(r.verdict.pLossList[1])}).`;
  } else if (local.decision === "decline") {
    decision = "decline";
    reason = local.reason;
  } else if (answerDecision !== "insure") {
    decision = "decline";
    reason = String(out.reason || (answerDecision === "refer" ? "Referred: the graph could not price this action." : "The bonded-quote graph declined this action."));
  } else if (graphPremium === null) {
    decision = "decline";
    reason = "The bonded-quote graph returned no premium: declined, never priced from a guess.";
  } else if (Math.abs(graphPremium - local.premiumUsd) > 0.01) {
    // The graph's script step should reproduce the code's price to the cent. A mismatch either way is a bug:
    // decline rather than charge the payer a price the code cannot explain.
    decision = "decline";
    reason = `The bonded-quote graph priced this at $${graphPremium.toFixed(2)}, but the code prices it at $${local.premiumUsd.toFixed(2)}: declined until they agree.`;
  }
  // The code's price is authoritative; the graph can only decline, never set the price.
  const premiumUsd = round2(local.premiumUsd);
  const agreesWithCode = answerDecision === local.decision && graphPremium !== null && Math.abs(graphPremium - local.premiumUsd) <= 0.01;
  step("serv", { graph: "second_line", verdict: secondLine });
  const serv: ServReview = {
    guardBlocked: false,
    verdict: secondLine === "agree" ? "agree" : "object",
    reason: secondLine === "agree" ? "Jev (the graph's second-line step) agreed with the underwriter's estimate." : secondLine === "refer" ? "Jev (the graph's second-line step) referred the case: the evidence is too thin or contradictory." : "Jev (the graph's second-line step) objected: the estimate is inconsistent with the rating guide.",
    model: `jev (graph ${id})`,
    latencyMs: g.latencyMs,
    requestId: g.runId,
  };
  if (decision === "insure" && serv.verdict === "object") {
    decision = "decline";
    reason = String(out.reason || `Second-line reviewer objected: ${serv.reason}`);
  }
  step("decided", { decision, graph: id, runId: g.runId });

  const graph: GraphMeta = {
    mode: "graph",
    graphId: id,
    runId: g.runId,
    runIds: g.runIds,
    pauses: g.pauses,
    latencyMs: g.latencyMs,
    answer: { decision: answerDecision, premiumUsd: graphPremium, pLoss: num(out.pLoss), secondLine, ruleDecision: typeof out.ruleDecision === "string" ? out.ruleDecision : null },
    agreesWithCode,
  };
  return { ...quoteResult(r, { decision, reason, premiumUsd, serv }), graph };
}

/** The quote path the service calls: the graph when the flag is on, with the old path as the fallback (never in strict mode). */
export async function underwriteWithGraphs(c: Case, freeCapitalUsd: number, step: Step = () => {}, deps: GraphDeps = {}) {
  const mode = graphsMode();
  if (mode === "off") return underwrite(c, freeCapitalUsd, step, deps);
  const fallback = async (error: string) => {
    if (mode === "strict") throw new Error(error);
    step("graph-fallback", { reason: error });
    return { ...(await underwrite(c, freeCapitalUsd, step, deps)), graph: { mode: "fallback" as const, error } };
  };
  if (!graphId("quote")) return fallback("BONDED_GRAPH_QUOTE is not set to a gr_ id");
  if (graphRunsToday() >= dailyCap()) return fallback(`daily graph cap (${dailyCap()}) reached`);
  try {
    return await underwriteViaGraph(c, freeCapitalUsd, step, deps);
  } catch (e) {
    return fallback((e as Error).message.slice(0, 300));
  }
}
