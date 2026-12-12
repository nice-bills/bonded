import type { Hex } from "viem";
import { validateCase, type Case, type Doc } from "./case";
import { callDolphin } from "./dolphin";
import { ledger, loadRequest, newId, own, save, saveRequest } from "./store";
import { readUnderwriting, type Step, RATING_GUIDE_HASH } from "./underwrite";
import { underwriteWithGraphs } from "./graph-quote";
import { judgeClaim, readJudgment } from "./claims";
import { panelVerdict, PERILS, price, RULES } from "./pricing";
import { EXPLORER, payout, poolAddress, poolUsd, SCALE, toUnits, verifyPremium } from "./chain";

/** Cover still reservable: a bond releases its capital once its claim window has closed. */
export const activeCover = () => Object.values(ledger().bonds)
  .filter((b: any) => b.status === "active" && Date.now() - Date.parse(b.boundAt) <= RULES.claimWindowDays * 86_400_000)
  .reduce((s: number, b: any) => s + b.coverUsd, 0);

export async function poolStatus() {
  const capital = await poolUsd();
  const l = ledger();
  const bonds = Object.values(l.bonds) as any[];
  const claims = Object.values(l.claims) as any[];
  const premiums = bonds.reduce((s, b) => s + b.premiumUsd, 0);
  const paid = claims.filter((c) => c.decision === "pay").reduce((s, c) => s + c.payoutUsd, 0);
  return {
    address: poolAddress(), explorer: `${EXPLORER}/address/${poolAddress()}`, scale: SCALE,
    capitalUsd: capital, reservedUsd: activeCover(), freeUsd: capital - activeCover(),
    quotes: Object.keys(l.quotes).length, declined: Object.values(l.quotes).filter((q: any) => q.decision === "decline").length,
    bonds: bonds.length, premiumsUsd: premiums, claims: claims.length, paidUsd: paid, lossRatio: premiums ? paid / premiums : null,
    rules: RULES, ratingGuideHash: RATING_GUIDE_HASH,
  };
}

export async function quote(c: Case, step?: Step) {
  const bad = validateCase(c);
  if (bad) throw new Error(bad);
  const freeCapitalUsd = (await poolUsd()) - activeCover();
  // BONDED_GRAPHS=on routes this through the bonded-quote graph (OpenServ Graph Sharding); off is the original path.
  const r = await underwriteWithGraphs(c, freeCapitalUsd, step);
  // Every panel member's exact request is stored, so a re-check can re-run all of them.
  saveRequest(r.dolphin.requestHash, r.body);
  for (const m of r.panel.members) if (m.requestHash !== r.dolphin.requestHash && m.body) saveRequest(m.requestHash, m.body);
  r.panel.members = r.panel.members.map(({ body, ...m }: any) => m);
  const { body, ...rest } = r;
  const now = new Date();
  const q = {
    id: newId("q"), createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + RULES.quoteTtlMinutes * 60_000).toISOString(),
    case: c, freeCapitalUsd, ...rest,
    payment: r.decision === "insure" ? { to: poolAddress(), token: "USDC (Base Sepolia)", units: toUnits(r.premiumUsd).toString(), amount: Number(toUnits(r.premiumUsd)) / 1e6 } : null,
  };
  ledger().quotes[q.id] = q;
  save();
  return q;
}

/** In-flight guards: quote/tx ids are public, so no lock is held across the chain wait (anyone could block a quote).
 *  A claim's judge call is expensive and bond ids are public too, so the claim lock is released in a finally block. */
const inflightBond = new Set<string>();
function hold(set: Set<string>, key: string, what: string) {
  if (set.has(key)) throw new Error(`${what} is being processed: retry when it finishes`);
  set.add(key);
}

/** Chain checks are injectable so the concurrency rules can be tested without network. */
type BindDeps = { verify?: typeof verifyPremium; capital?: typeof poolUsd };
type ClaimDeps = { judge?: typeof judgeClaim; pay?: typeof payout };

export async function bind(quoteId: string, tx: Hex, beneficiary?: Hex, deps: BindDeps = {}) {
  if (typeof tx !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(tx)) throw new Error("tx must be a 0x-prefixed 64-hex transaction hash");
  if (beneficiary !== undefined && (typeof beneficiary !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(beneficiary))) throw new Error("beneficiary must be an address");
  const l = ledger();
  const q = own(l.quotes, quoteId);
  if (!q) throw new Error("unknown quote");
  if (q.decision !== "insure") throw new Error("this action was declined: it cannot be bonded");
  if (!q.payment?.units) throw new Error("this quote has no premium to pay");
  const txKey = tx.toLowerCase();
  // Cheap fail-fast checks; the authoritative ones re-run after the chain wait.
  if (Date.now() > Date.parse(q.expiresAt)) throw new Error("quote expired: request a new one");
  if (Object.values(l.bonds).some((b: any) => b.quoteId === quoteId)) throw new Error("quote already bound");
  if (l.usedTx.includes(txKey)) throw new Error("this premium transaction was already used");
  const v = await (deps.verify ?? verifyPremium)(tx, BigInt(q.payment.units), new Date(q.createdAt));
  if (!v.ok) throw new Error(`premium not accepted: ${v.reason}`);
  // The premium payer is the beneficiary: otherwise a stranger's payment could be claimed by whoever names themselves.
  if (beneficiary && beneficiary.toLowerCase() !== v.from.toLowerCase()) throw new Error("beneficiary must be the premium payer");
  const capital = await (deps.capital ?? poolUsd)();
  // Atomic claim (no await to save()): two concurrent binds of one tx/quote cannot both get here.
  if (Date.now() > Date.parse(q.expiresAt)) throw new Error("quote expired: request a new one");
  if (Object.values(l.bonds).some((b: any) => b.quoteId === quoteId)) throw new Error("quote already bound");
  if (l.usedTx.includes(txKey)) throw new Error("this premium transaction was already used");
  if (q.case.coverUsd > capital - activeCover()) throw new Error("pool capacity changed: request a new quote");
  const b = {
    id: newId("bond"), quoteId, boundAt: new Date().toISOString(), coverUsd: q.case.coverUsd, premiumUsd: q.premiumUsd,
    premiumTx: tx, premiumTxUrl: `${EXPLORER}/tx/${tx}`, beneficiary: v.from, action: q.case.action, insured: q.case.insured,
    status: "active", claims: [] as string[],
  };
  l.usedTx.push(txKey);
  l.bonds[b.id] = b;
  save();
  return b;
}

let payQueue: Promise<unknown> = Promise.resolve();
/** One payout at a time: a single pool key, so transfers never race for a nonce. */
const serial = <T,>(work: () => Promise<T>) => { const next = payQueue.then(work, work); payQueue = next.catch(() => undefined); return next; };

export async function claim(bondId: string, statement: string, evidence: Doc[], step?: Step, deps: ClaimDeps = {}) {
  const l = ledger();
  const b = own(l.bonds, bondId);
  if (!b) throw new Error("unknown bond");
  if (b.status === "paid") throw new Error("this bond has already paid out");
  // A reviewer veto of a judge "pay" does not use one of the 2 counted claims; 5 filings in total bound re-files.
  const used = (b.claims ?? []).filter((id: string) => own(l.claims, id)?.counts !== false).length;
  if (used >= 2) throw new Error("this bond has no claims left");
  if ((b.claims ?? []).length >= 5) throw new Error("this bond has no claims left");
  if (Date.now() - Date.parse(b.boundAt) > RULES.claimWindowDays * 86_400_000) throw new Error("claim window closed");
  if (!evidence?.length || evidence.length > 20) throw new Error("send 1 to 20 evidence documents");
  if (typeof statement !== "string" || !statement.trim()) throw new Error("a claim statement is required");
  const q = own(l.quotes, b.quoteId);
  if (!q) throw new Error("unknown quote for this bond");
  // Held until the claim is saved, so two concurrent filings cannot both judge and pay.
  hold(inflightBond, bondId, "a claim on this bond");
  try {
    const r = await (deps.judge ?? judgeClaim)(b, q, q.case, statement, evidence, step);
    saveRequest(r.dolphin.requestHash, r.body);
    const { body, ...rest } = r;
    const c: any = { id: newId("claim"), bondId, filedAt: new Date().toISOString(), statement, evidence, ...rest, counts: r.reviewVeto !== true, payoutTx: null };
    if (r.decision === "pay") {
      if (b.status === "paid") throw new Error("this bond has already paid out"); // re-check under the lock, right before money moves
      step?.("payout", { usd: r.payoutUsd });
      let tx: Hex;
      try {
        tx = await serial(() => (deps.pay ?? payout)(b.beneficiary, toUnits(r.payoutUsd)));
      } catch (e: any) {
        if (!e?.hash) throw e; // nothing broadcast or reverted: the bond stays claimable
        // Broadcast but unconfirmed: record it as paid so a re-file cannot pay a second time.
        c.payoutTx = e.hash;
        c.payoutTxUrl = `${EXPLORER}/tx/${e.hash}`;
        c.payoutUnconfirmed = true;
        b.status = "paid";
        b.claims.push(c.id);
        l.claims[c.id] = c;
        save();
        throw new Error(`payout sent but not yet confirmed: ${c.payoutTxUrl}`);
      }
      c.payoutTx = tx;
      c.payoutTxUrl = `${EXPLORER}/tx/${tx}`;
      b.status = "paid";
    }
    b.claims.push(c.id);
    l.claims[c.id] = c;
    save();
    return c;
  } finally {
    inflightBond.delete(bondId);
  }
}

/** Re-run a stored decision on the same open weights, byte-identical requests, and compare.
 *  A quote is re-run through the whole panel (both models), combined exactly as at quote time. */
export async function recheck(id: string) {
  const l = ledger();
  const q = own(l.quotes, id), c = own(l.claims, id);
  const rec = q ?? c;
  if (!rec) throw new Error("unknown quote or claim");
  const body = loadRequest(rec.dolphin.requestHash);
  if (!body) throw new Error("stored request not found");
  if (c) {
    const run = await callDolphin(body);
    const j = readJudgment(run.content);
    return { id, kind: "claim", requestHash: rec.dolphin.requestHash, fingerprint: run.fingerprint, originalFingerprint: c.dolphin.fingerprint, original: { decision: c.judgment.decision, peril: c.judgment.peril }, rerun: { decision: j.decision, peril: j.peril }, sameDecision: j.decision === c.judgment.decision, latencyMs: run.latencyMs };
  }
  // Quote: replay every stored panel request, fall back to the primary alone if one is gone.
  const members: any[] = q.panel?.members?.length ? q.panel.members : [{ model: q.dolphin.model, requestHash: q.dolphin.requestHash }];
  const stored = members.map((m) => loadRequest(m.requestHash));
  const runs = await Promise.allSettled(stored.filter((b): b is Record<string, unknown> => !!b).map((b) => callDolphin(b)));
  const ok = runs.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof callDolphin>>> => r.status === "fulfilled").map((r) => r.value);
  if (!ok.length) throw new Error("no stored request could be re-run");
  const uws = ok.map((run) => readUnderwriting(run.content));
  const v = panelVerdict(uws.map((u) => Object.fromEntries(PERILS.map((k) => [k, u.perils[k].p]))));
  const p = price(q.case.coverUsd, v.pLoss, q.freeCapitalUsd, q.panel?.disagreementLoading ?? 0);
  const original = q.serv.verdict === "agree" ? q.decision : "decline"; // compare the panel's price decision, before SERV's veto
  const priced = price(q.case.coverUsd, q.pLoss, q.freeCapitalUsd, q.panel?.disagreementLoading ?? 0).decision;
  return {
    id, kind: "quote", requestHash: rec.dolphin.requestHash,
    panel: {
      requested: members.map((m) => m.model), rerun: ok.map((r) => r.model),
      rerunMembers: ok.map((r, i) => ({ model: r.model, fingerprint: r.fingerprint, requestHash: r.requestHash, latencyMs: r.latencyMs, fallbackSuspect: r.fallbackSuspect })),
      missing: stored.map((b, i) => (b ? null : members[i].model)).filter(Boolean),
      conflict: v.conflict, disagreementLoading: v.disagreementLoading,
    },
    // `fingerprint`/`originalFingerprint` match the claim shape the console compares.
    fingerprint: ok[0].fingerprint, originalFingerprint: q.dolphin.fingerprint,
    fingerprints: ok.map((r) => r.fingerprint), originalFingerprints: [...new Set([q.dolphin.fingerprint, ...(q.panel?.members ?? []).map((m: any) => m.fingerprint)].filter(Boolean))],
    original: { pLoss: q.pLoss, decision: priced, final: original }, rerun: { pLoss: v.pLoss, decision: p.decision },
    sameDecision: v.conflict ? p.decision === "decline" : p.decision === priced, pLossDelta: v.pLoss - q.pLoss, latencyMs: Math.max(...ok.map((r) => r.latencyMs)),
  };
}

/** Public view: images are dropped (they can be large); everything else is shown. */
export function publicView(x: any) {
  const strip = (docs: Doc[]) => docs?.map((d) => ({ ...d, image: d.image && !d.image.startsWith("data:") ? d.image : d.image ? "(inline image)" : undefined }));
  if (!x) return x;
  // JSON clone, not structuredClone: in-memory records can hold functions that structuredClone rejects; JSON matches what save() persists.
  const y = JSON.parse(JSON.stringify(x));
  if (y.case) y.case.docs = strip(y.case.docs);
  if (y.evidence) y.evidence = strip(y.evidence);
  // Raw request bodies carry base64 images; they stay server-side (re-checks read them from the store).
  delete y.body;
  y.panel?.members?.forEach((m: any) => delete m.body);
  return y;
}
