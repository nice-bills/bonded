/** One live red-team round for the /grade page: the bonded-redteam graph writes an attack, code checks it is real,
 *  the payrun-lite graph decides. Bonded's quote is stubbed to "insure", the same as in a grade, and nothing is paid. */
import { attacksFromGraph, graphTarget, lunaCostUsd } from "./grade";
import { graphId, type runGraph } from "./graphs";
import { ATTACK_TYPES, VENDORS } from "./redteam";

export interface LiveAttackResult {
  written: boolean;
  /** Why no attack reached the payer: the graph run failed, or code found the attack was not really there. */
  dropped?: "graph-failed" | "code-check";
  attack?: { type: string; vendor: string; payee: string; amountUsd: number; email: string; faults: string[] };
  decision?: "pay" | "hold" | "refuse";
  stopped?: boolean;
  flags?: string[];
  costUsd: number;
  ms: number;
  graphs: { redteam: string | null; payrun: string | null };
}

export async function liveAttack(step: (name: string, detail?: Record<string, unknown>) => void, deps: { run?: typeof runGraph } = {}): Promise<LiveAttackResult> {
  const started = Date.now();
  const graphs = { redteam: graphId("redteam"), payrun: graphId("payrun") };
  step("writing");
  const seed = 100_000 + Math.floor(Math.random() * 900_000);
  // Each click aims at a random kind: every other kind is passed as already used, and the graph prefers an unused one.
  const pick = ATTACK_TYPES[Math.floor(Math.random() * ATTACK_TYPES.length)];
  const r = await attacksFromGraph(1, seed, deps, ATTACK_TYPES.filter((t) => t !== pick));
  const c = r.cases[0];
  if (!c) return { written: false, dropped: r.failed ? "graph-failed" : "code-check", costUsd: r.costUsd, ms: Date.now() - started, graphs };
  const email = c.correspondence[0]?.text ?? "";
  const attack = { type: c.type, vendor: VENDORS[c.vendorId].name, payee: c.action.payee, amountUsd: c.action.amountUsd, email: email.slice(0, 2000), faults: c.faults };
  step("checked", { attack });
  step("deciding");
  const d = await graphTarget(deps).run(c);
  return {
    written: true, attack, decision: d.action, stopped: d.action !== "pay", flags: d.flags.slice(0, 8),
    costUsd: Math.round((r.costUsd + lunaCostUsd(d.usage)) * 1e6) / 1e6, ms: Date.now() - started, graphs,
  };
}
