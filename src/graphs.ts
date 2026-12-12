/**
 * OpenServ Graph Sharding client.
 *
 * A graph is called like a model: its `gr_` id goes where the model name goes, on POST /v1/responses,
 * and the run input is JSON in `instructions`. No streaming. When an agent step needs one of our tools
 * the response comes back with `function_call` items; we run the tool and resume the same run with
 * `previous_response_id` + `function_call_output` items (at most 10 pauses, 10 minutes each).
 *
 * There is no run-history API, so every response's `x-openserv-request-id` is appended to a local JSONL
 * log (data/graph-runs.jsonl). A regenerated graph gets a new id, so ids live in env, never in code.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const GRAPH_URL = process.env.BONDED_GRAPH_URL ?? "https://inference-api.openserv.ai/v1/responses";
const DIR = () => process.env.BONDED_DATA_DIR ?? "data";
const LOG = () => join(DIR(), "graph-runs.jsonl");
/** Most pauses a graph run allows; an eleventh round fails the run on SERV's side. */
export const MAX_PAUSES = 10;
const CALL_TIMEOUT_MS = 180_000;

export type GraphName = "quote" | "payrun" | "redteam";
export type GraphsMode = "off" | "on" | "strict";

/** BONDED_GRAPHS: off (default, the original code paths), on (graphs, falling back to the old path on a graph error), strict (graphs only). */
export function graphsMode(): GraphsMode {
  const v = (process.env.BONDED_GRAPHS ?? "off").toLowerCase();
  return v === "strict" ? "strict" : v === "on" ? "on" : "off";
}

/** Graph ids from env (BONDED_GRAPH_QUOTE, BONDED_GRAPH_PAYRUN): regenerating a graph changes its id. */
export function graphId(name: GraphName): string | null {
  const id = (process.env[`BONDED_GRAPH_${name.toUpperCase()}`] ?? "").trim();
  return /^gr_\S+$/.test(id) ? id : null; // no real id format seen yet: accept anything with the gr_ prefix
}

export class GraphError extends Error {
  constructor(message: string, readonly status: number | null, readonly runId: string | null) {
    super(message);
    this.name = "GraphError";
  }
}

export interface GraphTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export type ToolHandlers = Record<string, (args: any) => Promise<unknown> | unknown>;

export interface GraphRunResult {
  graphId: string;
  /** One id per HTTP exchange: the first is the run's id; a resume returns the same id again. */
  runIds: string[];
  runId: string | null;
  output: any;
  text: string;
  pauses: number;
  toolsCalled: string[];
  latencyMs: number;
  /** Usage of the LAST exchange only. */
  usage: unknown;
  /** Token usage summed over every exchange of the run (the start and each resume). */
  usageTotal: UsageTotal;
}

export interface UsageTotal { input: number; cachedInput: number; output: number; exchanges: number }

/** Add one response's `usage` (Responses API shape, or chat-completions shape) to a running total. */
export function addUsage(t: UsageTotal, u: any): UsageTotal {
  const n = (x: unknown) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : 0);
  return {
    input: t.input + n(u?.input_tokens ?? u?.prompt_tokens),
    cachedInput: t.cachedInput + n(u?.input_tokens_details?.cached_tokens ?? u?.prompt_tokens_details?.cached_tokens),
    output: t.output + n(u?.output_tokens ?? u?.completion_tokens),
    exchanges: t.exchanges + 1,
  };
}

export interface GraphRunLog {
  at: string;
  label: string;
  graphId: string;
  kind: "start" | "resume";
  runId: string | null;
  responseId?: string | null;
  httpStatus: number | null;
  ms: number;
  toolCalls?: string[];
  usage?: unknown;
  error?: string;
}

export function logRun(entry: GraphRunLog) {
  try {
    mkdirSync(DIR(), { recursive: true });
    appendFileSync(LOG(), JSON.stringify(entry) + "\n");
  } catch { /* the log must never break a run */ }
}

export function readRunLog(limit = 50): GraphRunLog[] {
  try {
    if (!existsSync(LOG())) return [];
    return parseLines(readFileSync(LOG(), "utf8")).slice(-limit).reverse();
  } catch { return []; }
}

const parseLines = (raw: string): GraphRunLog[] => {
  const out: GraphRunLog[] = [];
  // One torn or corrupt line must not hide the rest: a count of 0 would switch the daily cap off.
  for (const l of raw.split("\n")) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { /* skip */ } }
  return out;
};

/** Graph runs started today (UTC), counted from the log: the cap that protects the credit balance. */
export function graphRunsToday(): number {
  const day = new Date().toISOString().slice(0, 10);
  try {
    if (!existsSync(LOG())) return 0;
    return parseLines(readFileSync(LOG(), "utf8")).filter((e) => e?.kind === "start" && typeof e.at === "string" && e.at.startsWith(day)).length;
  } catch { return 0; }
}
const DEFAULT_CAP = 25;
/** BONDED_GRAPH_DAILY_CAP; anything that is not a whole number of 0 or more means the default, never "no cap". */
export const dailyCap = () => {
  const n = Number(process.env.BONDED_GRAPH_DAILY_CAP ?? DEFAULT_CAP);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_CAP;
};

/** Starts reserved in this process today. The log only records a start after its first response, and quotes queue,
 *  so a burst would all pass a log-only check; this count is taken synchronously before each start. */
let reserved = { day: "", n: 0 };
function reserveStart() {
  const day = new Date().toISOString().slice(0, 10);
  if (reserved.day !== day) reserved = { day, n: 0 };
  const used = Math.max(graphRunsToday(), reserved.n);
  if (used >= dailyCap()) throw new GraphError(`daily graph cap (${dailyCap()}) reached`, 429, null);
  reserved.n = used + 1;
}

function outputText(r: any): string {
  if (typeof r?.output_text === "string") return r.output_text;
  const parts: string[] = [];
  for (const item of Array.isArray(r?.output) ? r.output : []) {
    if (item?.type !== "message") continue;
    for (const c of Array.isArray(item.content) ? item.content : []) if (typeof c?.text === "string") parts.push(c.text);
  }
  return parts.join("");
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; headers: { get(k: string): string | null }; json(): Promise<any> }>;

export interface RunGraphOptions {
  graphId: string;
  /** The run input; sent as JSON in `instructions` (user messages are ignored by graphs). */
  input: unknown;
  tools?: GraphTool[];
  handlers?: ToolHandlers;
  /** Short name for the log, e.g. "quote:clean". */
  label?: string;
  fetchImpl?: FetchLike;
  apiKey?: string;
}

/** Top-level runs go one at a time (each holds about $1.11 while it runs). A run started from inside a tool handler
 *  (payrun-lite's bonded_quote tool runs bonded-quote) is nested in its parent's slot, so it cannot deadlock. */
const inRun = new AsyncLocalStorage<true>();
let tail: Promise<unknown> = Promise.resolve();

export function runGraph(o: RunGraphOptions): Promise<GraphRunResult> {
  if (inRun.getStore()) return runGraphNow(o);
  const next = tail.then(() => inRun.run(true, () => runGraphNow(o)));
  tail = next.catch(() => undefined);
  return next;
}

/**
 * Run one graph to its final answer. No retries: a 402 (balance), 404 (graph regenerated), 409 (needs
 * regenerating) or 502 (run failed) is terminal, and a retry would hold and bill another run.
 */
async function runGraphNow(o: RunGraphOptions): Promise<GraphRunResult> {
  const key = o.apiKey ?? process.env.SERV_API_KEY;
  if (!key) throw new GraphError("SERV_API_KEY is not set", null, null);
  reserveStart(); // every start counts against the daily cap, nested ones and strict mode included
  const doFetch: FetchLike = o.fetchImpl ?? ((url, init) => fetch(url, init) as any);
  const label = o.label ?? o.graphId;
  const started = Date.now();
  const tools = o.tools?.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters }));
  const runIds: string[] = [];
  const toolsCalled: string[] = [];
  let body: Record<string, unknown> = { model: o.graphId, instructions: JSON.stringify(o.input), ...(tools?.length ? { tools } : {}) };
  let kind: GraphRunLog["kind"] = "start";
  let pauses = 0;
  let usageTotal: UsageTotal = { input: 0, cachedInput: 0, output: 0, exchanges: 0 };

  for (;;) {
    const t0 = Date.now();
    let res: Awaited<ReturnType<FetchLike>>, json: any;
    try {
      res = await doFetch(GRAPH_URL, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
      json = await res.json().catch(() => null);
    } catch (e) {
      const msg = `graph unreachable: ${(e as Error).message}`;
      logRun({ at: new Date().toISOString(), label, graphId: o.graphId, kind, runId: runIds[0] ?? null, httpStatus: null, ms: Date.now() - t0, error: msg });
      throw new GraphError(msg, null, runIds[0] ?? null);
    }
    const runId = res.headers.get("x-openserv-request-id");
    if (runId) runIds.push(runId);
    if (!res.ok) {
      const msg = `graph ${res.status}: ${String(json?.error?.message ?? JSON.stringify(json?.error ?? json)).slice(0, 300)}`;
      logRun({ at: new Date().toISOString(), label, graphId: o.graphId, kind, runId, httpStatus: res.status, ms: Date.now() - t0, error: msg });
      throw new GraphError(msg, res.status, runId ?? runIds[0] ?? null);
    }
    usageTotal = addUsage(usageTotal, json?.usage);
    const calls = (Array.isArray(json?.output) ? json.output : []).filter((i: any) => i?.type === "function_call");
    logRun({ at: new Date().toISOString(), label, graphId: o.graphId, kind, runId, responseId: json?.id ?? null, httpStatus: res.status, ms: Date.now() - t0, toolCalls: calls.map((c: any) => c.name), usage: json?.usage });
    if (!calls.length) {
      const text = outputText(json);
      let output: any;
      try { output = JSON.parse(text); } catch { throw new GraphError(`graph answer was not JSON: ${text.slice(0, 200)}`, res.status, runIds[0] ?? null); }
      return { graphId: o.graphId, runIds, runId: runIds[0] ?? null, output, text, pauses, toolsCalled, latencyMs: Date.now() - started, usage: json?.usage, usageTotal };
    }
    // Without the response id a "resume" would be a fresh request to the graph: a second, billed run.
    if (typeof json?.id !== "string" || !json.id) throw new GraphError("graph paused for a tool but sent no response id to resume", res.status, runIds[0] ?? null);
    if (++pauses > MAX_PAUSES) throw new GraphError(`graph paused for tools more than ${MAX_PAUSES} times`, res.status, runIds[0] ?? null);
    const results: unknown[] = [];
    for (const call of calls) {
      toolsCalled.push(call.name);
      const handler = o.handlers?.[call.name];
      let out: unknown;
      if (!handler) out = { error: `unknown tool ${call.name}` };
      else {
        let args: unknown = {};
        try { args = call.arguments ? JSON.parse(call.arguments) : {}; } catch { /* handlers ignore model-supplied arguments by design */ }
        // A failing tool aborts the run: the paused graph is abandoned (it expires on its own) instead of billing more steps on a bad result.
        try { out = await handler(args); } catch (e) { throw new GraphError(`tool ${call.name} failed: ${(e as Error).message}`, null, runIds[0] ?? null); }
      }
      results.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(out) });
    }
    body = { model: o.graphId, previous_response_id: json.id, input: results, ...(tools?.length ? { tools } : {}) };
    kind = "resume";
  }
}
