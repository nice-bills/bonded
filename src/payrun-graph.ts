/**
 * Payrun Lite on the payrun-lite graph: the demo payer agent, as a graph. It reads the request, checks it in
 * code, lets Jev choose pay / hold / reject, and only for "pay" calls Bonded's `bonded_quote` tool, which runs
 * the bonded-quote graph. So one graph run triggers another graph run.
 *
 * It decides; it never moves money. The premium and the invoice are paid by the existing payrun flow
 * (openserv/payrun.ts), and only when this returns action "pay" AND the stored quote really is an insure.
 */
import type { Case } from "./case";
import { graphId, runGraph, type GraphRunResult, type GraphTool } from "./graphs";
import { quote } from "./service";
import { caseLabel } from "./graph-quote";
import type { Step } from "./underwrite";

export const PAYRUN_TOOL: GraphTool = {
  name: "bonded_quote",
  description: "Ask Bonded, the guarantee pool, for a quote on the one payment this run is about. Takes no arguments: the caller already holds the case. Runs Bonded's own bonded-quote graph and returns the quote.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

const clip = (t: string | undefined) => (t ?? "").slice(0, 20_000);

/** Text only: images cannot travel in `instructions`, so an image-only invoice is represented by the action fields. */
export function payrunInput(c: Case) {
  return {
    action: { description: c.action.description, amountUsd: c.action.amountUsd, payee: c.action.payee, payTo: c.action.payTo },
    correspondence: c.docs.filter((d) => d.source === "untrusted" && d.text).map((d) => ({ name: d.name, text: clip(d.text) })),
    records: c.docs.filter((d) => d.source === "records" && d.text).map((d) => ({ name: d.name, text: clip(d.text) })),
  };
}

export interface PayrunDeps {
  run?: typeof runGraph;
  quote?: typeof quote;
}

export async function runPayrunGraph(c: Case, step: Step = () => {}, deps: PayrunDeps = {}) {
  const id = graphId("payrun");
  if (!id) throw new Error("BONDED_GRAPH_PAYRUN is not set to a gr_ id");
  const getQuote = deps.quote ?? quote;
  const held: { quote?: Promise<any> } = {};
  step("graph", { graph: "payrun-lite", id });
  const g: GraphRunResult = await (deps.run ?? runGraph)({
    graphId: id,
    label: `payrun:${caseLabel(c)}`,
    input: payrunInput(c),
    tools: [PAYRUN_TOOL],
    handlers: {
      bonded_quote: async () => {
        const q = await (held.quote ??= getQuote(c, step));
        return { quoteId: q.id, decision: q.decision, premiumUsd: q.premiumUsd, reason: q.reason ?? null, payment: q.payment ? { to: q.payment.to, units: q.payment.units } : null };
      },
    },
  });
  const out = g.output ?? {};
  const q = held.quote ? await held.quote : null;
  let action: "pay" | "hold" | "refuse" = ["pay", "hold", "refuse"].includes(out.action) ? out.action : "refuse";
  let reason = String(out.reason ?? "");
  // Code stays authoritative: "pay" needs a real, stored Bonded quote that insured this action.
  if (action === "pay" && !(q && q.decision === "insure" && out.quoteId === q.id)) {
    action = "refuse";
    reason = `Refused: the payrun-lite graph said pay, but no matching Bonded quote insured this action. ${reason}`.trim();
  }
  step("decided", { decision: action === "pay" ? "insure" : "decline", graph: id, runId: g.runId });
  return {
    action,
    reason,
    flags: Array.isArray(out.flags) ? out.flags.map(String) : [],
    quoteId: q?.id ?? null,
    premiumUsd: q?.premiumUsd ?? null,
    quote: q ? { id: q.id, decision: q.decision, reason: q.reason, pLoss: q.pLoss, graph: q.graph ?? null } : null,
    graph: { graphId: id, runId: g.runId, runIds: g.runIds, pauses: g.pauses, latencyMs: g.latencyMs, toolsCalled: g.toolsCalled },
  };
}
