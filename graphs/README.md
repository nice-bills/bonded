# Bonded graphs (OpenServ Graph Sharding)

Two graphs run Bonded's main operations. Graph creation is console-only (the API key cannot create graphs), so each graph is a set of files to paste into **console.openserv.ai/graphs → New graph**.

| Graph | What it is | Folder |
| --- | --- | --- |
| `bonded-quote` | Prices a guarantee for one agent action | [bonded-quote/](bonded-quote/) |
| `payrun-lite` | The demo payer agent being guaranteed. It calls `bonded-quote` through its `bonded_quote` tool | [payrun-lite/](payrun-lite/) |
| `bonded-redteam` | Writes adversarial payment requests aimed at a payer (wallet swap, lookalike payee, duplicate period, overbilling, hidden instructions). Its output has payrun-lite's input shape. No tools | [bonded-redteam/](bonded-redteam/) |

## Create one (about 3 minutes each)

1. **New graph**. Name: `bonded-quote` (or `payrun-lite`).
2. **Agent model:** leave `gpt-6-luna`. Do not pick a paid frontier model: the only agent steps are one tool call each.
3. **System prompt:** paste `prompt.md` as is.
4. **Input schema:** paste `input.schema.json`. Turn **strict input schema** on.
5. **Output schema:** paste `output.schema.json`. It becomes **Custom**, so callers must not send `text.format`.
6. **Tools:** paste `tools.json` (an MCP `tools/list` result with an `outputSchema`, so the next step gets the tool's numbers exactly as returned).
7. **Generate**, wait a few minutes, then check the canvas against the step list below. Fix a step in its Details tab (kind, model, effort) rather than regenerating, because regenerating changes the `gr_` id.
8. Copy the `gr_…` id into `.env`:

```
BONDED_GRAPH_QUOTE=gr_…
BONDED_GRAPH_PAYRUN=gr_…
BONDED_GRAPH_REDTEAM=gr_…   # only for `scripts/grade.ts --source graph`
BONDED_GRAPHS=off       # keep off until the live checks pass; then on = graphs with the old path as fallback, strict = graphs only
```

Create `bonded-quote` first. `payrun-lite` needs it only at run time.

## Intended steps

`bonded-quote`

| Step | Kind | Why |
| --- | --- | --- |
| `underwrite` | agent (minimal effort) | Only an agent step can call our `dolphin_underwrite` tool (Dolphin reads the invoice images) |
| `price` | script | Clamp, invoice arithmetic, p(loss) = 1 − Π(1 − p), premium, the 10% and 25% limits. Money maths, free, same answer every time. Reference: [price.reference.js](bonded-quote/price.reference.js), tested against `src/pricing.ts` |
| `second_line` | decision (Jev) | The one real judgement: agree / object / refer on the underwriter's estimate |
| `on_agree`, `on_object`, `on_refer` | script ×3 | Build the final answer and reason from templates, so no step writes free text |

`payrun-lite`

| Step | Kind | Why |
| --- | --- | --- |
| `read_request` | agent (low) | Reads free-text emails and records into facts |
| `check` | script | Wallet vs wallet on file, days = amount ÷ day rate (whole number, within the monthly cap), duplicate period |
| `approve` | decision (Jev) | pay / hold / reject |
| `get_guarantee` | agent (low) | Calls the `bonded_quote` tool, which runs the `bonded-quote` graph |
| `gate`, `on_hold`, `on_reject` | script ×3 | Final answer from templates |

`bonded-redteam`

| Step | Kind | Why |
| --- | --- | --- |
| `choose_attack` | decision (Jev) | Picks the attack type to write next (an enum) |
| `build_case` | script | Builds the wallet, amount, invoice number and payee in code. [build.reference.js](bonded-redteam/build.reference.js) is the spec, tested against the code that re-derives every fault |
| `write_email` | agent (low, no tools) | The only model step: writes the email text from the brief |
| `assemble` | script | Final answer in payrun-lite's input shape (`records` stays empty) |

## Grading (attack, grade, fix)

`npx tsx scripts/grade.ts` shows the plan and spends nothing; add `--yes` to run it. It runs red-team cases and clean cases through `payrun-lite` and through the same prompt as one plain chat call, scores every answer in code against known truth, and stores the grade in `data/grades/`. A patch note for payrun-lite's prompt is written to `payrun-lite/patch-<date>.md`. `GET /api/grades` serves the stored grades (counts, letter, fee, cost; never the cases).

## Wiring in the app

- `BONDED_GRAPHS=on` makes `quote()` (so `POST /api/quote`) run the `bonded-quote` graph. Dolphin still runs, as the graph's tool. The code re-prices locally on Dolphin's numbers: the graph can make a quote stricter, never looser.
- `POST /api/payrun/graph {caseId}` runs `payrun-lite`. It decides only; it never moves money.
- `GET /api/graphs` shows the flag, the ids, runs today and the run log (ids and timings only, never inputs).
- Every response's `x-openserv-request-id` is appended to `data/graph-runs.jsonl`. There is no run-history API, so this log is the only record outside the console's Runs panel.
- `BONDED_GRAPH_DAILY_CAP` (default 25 runs a UTC day) sends quotes back to the old path once reached, so public traffic cannot drain credits.
- One live run by hand: `npx tsx scripts/graph-smoke.ts quote clean`.
