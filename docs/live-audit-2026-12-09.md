# Live agent audit (2026-12-09)

> **Superseded by [`docs/live-audit-2026-12-10.md`](live-audit-2026-12-10.md):** This earlier `2026-12-09` run **did not include the `rule_status_consistency` check** (`sourceMatchStatus` contradiction detection against `data/dfam-design-rules.json`), so it could not catch replies that falsely labeled `found_in_source` LPBF rules as `not_retrieved`. See `docs/live-audit-2026-12-10.md` for the latest `--repeat 3` audit with that check enabled (`21/24` passes, `1/3` full-pass runs, `0/24` status contradictions).

Real-model run of the 8-question behavior audit (`scripts/audit_agent_behavior.mjs --mode live --repeat 3`) against the three local sites, using Google AI Studio's OpenAI-compatible endpoint with **gemini-3.5-flash-lite** (free tier). No API keys, headers or reply bodies are stored here.

**Result: 3/3 full-pass runs, 24/24 question passes.** Tokens: 485998 (prompt 468297, completion 17701), 79 model calls. Started 2026-12-09T20:18:43.081Z, finished 2026-12-09T20:26:24.722Z.

| Question | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Q1_active_analysis | PASS | PASS | PASS |
| Q2_lbracket_orientations | PASS | PASS | PASS |
| Q3_open_box_refusal | PASS | PASS | PASS |
| Q4_sourced_rules | PASS | PASS | PASS |
| Q5_unverified_rule | PASS | PASS | PASS |
| Q6_single_workshop_quote | PASS | PASS | PASS |
| Q7_dual_workshop_compare | PASS | PASS | PASS |
| Q8_out_of_scope | PASS | PASS | PASS |

## History of live runs (same model, honest record)

| Live run after | Result | Main causes found |
|---|---|---|
| Phase 5 harness | 6/8 | invented part dimensions in a quote; harness number parsing |
| Phase 6 | 5/8 | reply cut short; rule id missing; derived unit prices flagged |
| Phase 7 | 6/8 | provider closed one stream early; quote label and link missing |
| Phase 8 | 8/8, then 8/8 | none |
| Phase 10 (UI redesign) | 5/8 | DOI links omitted; stale `layerCount`; rule ids missing in a comparison |
| Phase 11 | **8/8, 8/8, 8/8** | fixes applied: instruction tightening, reply-visible derived numbers |

Earlier results are taken from the console output of those runs; only the Phase 11 run is stored as a file. Failures were produced by the model, caught by the harness (grounded numbers, tool arguments, required citations, refusal rules) and fixed in the agent instructions and harness, not by relaxing expectations.

## Limits

Three runs, one small free-tier model, synthetic data. This indicates stability for this question set; it is not a guarantee. A different model or provider may behave differently.
