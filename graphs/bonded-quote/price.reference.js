// Reference implementation of step 2 (price) of the bonded-quote graph, in the sandbox's plain JS (no imports).
// The graph generates its own script from graphs/bonded-quote/prompt.md; this file is the spec that script must
// match, and test/graphs.test.ts checks it against src/pricing.ts on random inputs.
// input: { tool: <dolphin_underwrite result>, coverUsd, freeCapitalUsd }
function price(input) {
  const PERILS = ["payee_not_vendor", "duplicate", "overbilling", "unauthorized", "tampered"];
  const round2 = (n) => Math.round(n * 100) / 100;
  const clamp = (p) => (Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 1);
  const tool = input.tool, cover = input.coverUsd, free = input.freeCapitalUsd;
  const perils = {};
  for (const k of PERILS) perils[k] = { p: clamp(Number(tool.perils[k].p)), evidence: String(tool.perils[k].evidence ?? "") };
  const bad = [];
  const lines = (tool.invoice && tool.invoice.lines) || [];
  for (const l of lines) if (Math.abs(l.qty * l.rate - l.amount) > 0.01) bad.push(l.qty + " × " + l.rate + " is " + round2(l.qty * l.rate) + ", not " + l.amount);
  const sum = round2(lines.reduce((s, l) => s + l.amount, 0));
  const total = tool.invoice ? tool.invoice.total : null;
  if (lines.length && total != null && Math.abs(sum - total) > 0.01) bad.push("lines add up to " + sum + ", not the stated total " + total);
  const arithmetic = lines.length && bad.length ? "Code check: " + bad.join("; ") + "." : null;
  if (arithmetic) perils.overbilling.p = Math.max(perils.overbilling.p, 0.9);
  let survive = 1;
  for (const k of PERILS) survive *= 1 - perils[k].p;
  const pLoss = 1 - survive;
  const loading = 0.4 + (tool.conflict ? 0 : Math.max(0, tool.disagreementLoading || 0));
  const premiumUsd = round2(Math.max(0.5, cover * pLoss * (1 + loading)));
  const pct = (p) => (p * 100).toFixed(p < 0.01 ? 2 : 1) + "%";
  let ruleDecision = "insure", ruleReason = "";
  if (!(cover > 0)) { ruleDecision = "decline"; ruleReason = "Cover must be above zero."; }
  else if (tool.conflict) { ruleDecision = "decline"; ruleReason = "Panel disagreement: the underwriters do not agree on insurability."; }
  else if (pLoss > 0.1) { ruleDecision = "decline"; ruleReason = "Estimated chance of loss " + pct(pLoss) + " is above the 10% limit: uninsurable, do not act."; }
  else if (cover > 0.25 * free) { ruleDecision = "decline"; ruleReason = "Cover is above 25% of the pool's free capital."; }
  return { perils, arithmetic, pLoss, premiumUsd, ruleDecision, ruleReason, summary: tool.summary };
}
module.exports = { price };
