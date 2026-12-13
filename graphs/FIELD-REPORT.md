# Graph Sharding: field report

What we learned building 3 production graphs for Bonded (payrun-lite, bonded-quote, bonded-redteam), December 2026. Each item says what happened, how we worked around it, and what we would change.

## What worked
- **Typed steps fit the job.** Facts are read by a model step, checks and money math are code steps, and the final call is a decision step. No model ever builds a wallet address, an amount or an invoice number.
- **One graph can call another.** payrun-lite pauses on a tool call, Bonded runs bonded-quote, and payrun-lite resumes with `previous_response_id`. Two graphs, one payment decision.
- **Graphs can test graphs.** bonded-redteam writes attacks, payrun-lite answers them, and code scores every answer. 25 attacks of 7 kinds: none got through, no honest payment blocked.
- **Cheap per run.** About $0.002 per payrun-lite run and $0.005 per red-team attack.

## What broke, and what we would change
1. **Agent steps set to "minimal" effort fail when they call a tool.** The run fails instantly (502 "Graph run failed", about 170 ms). "low" works. *Change:* reject the setting when the graph is saved, or say why it failed.
2. **Edits are lost without "Overwrite graph".** Pressing Done in a step editor does not save. Our first fix never applied. *Change:* warn about unsaved edits.
3. **Strict input schemas must list every field as required.** Otherwise generation is refused (`case.title must list in required`). We made every field required and send `""` for empty ones. *Change:* allow optional fields, or explain the rule in the editor.
4. **Graphs can only be created in the console.** The API key gets 401, so building graphs cannot be scripted or put in CI. *Change:* a create/update API.
5. **No run history API.** The run id is only in the `x-openserv-request-id` header, so we keep our own run log. *Change:* list runs by graph.
6. **About $1.11 is held while a run is open,** though a run costs about $0.005. With little credit left, holds limit how many runs can be open at once. *Change:* a smaller hold, or a hold sized to the graph.
7. **Regenerate gives a new `gr_` id, and there is a gap.** The old graph is archived at once, but the new id answers 404 "Graph not found" until generation ends (over 10 minutes for our patched prompt). Every caller must switch ids, and nothing can run in between. *Change:* keep the old graph live until the new one is ready, and keep one stable id across versions.
8. **The baseline single prompt is slightly cheaper per run** (about $0.0015 against $0.0020) and matched it on 7 red-team attacks, but on a code-written set it wrongly blocked 1 of 3 honest payments (grade BB against the graph's BBB). The graph earns its place by being checkable step by step, not by cost alone.
