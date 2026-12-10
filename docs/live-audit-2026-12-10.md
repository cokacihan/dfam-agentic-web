# Live agent audit (2026-12-10)

Real-model run of the 8-question behavior audit (`scripts/audit_agent_behavior.mjs --mode live --repeat 3 --max-tokens 4096 --min-interval-ms 5000`) against the three local sites, using Google AI Studio's OpenAI-compatible endpoint with **gemini-3.5-flash-lite** (free tier). No API keys, headers, or reply bodies are stored here.

> **Audit coverage update:** This run adds `checkRuleStatusConsistency` across all 8 questions (including Q7): any reply that labels a `found_in_source` rule as `not_retrieved` (or vice versa) now FAILS. The earlier `2026-12-09` run (`24/24`) **did not cover this check** and therefore could not detect the false `not_retrieved` regression discovered during independent video review.

**Result: 1/3 full-pass runs, 21/24 question passes (87.5%).**
- **Rule-status contradictions (`sourceMatchStatus`):** **0 / 24**
- **Ungrounded / fabricated numbers:** **0 / 24**
- **Tokens:** `560,389` (prompt `543,536`, completion `16,853`), `98` model calls. Started `2026-12-10T09:15:40.710Z`, finished `2026-12-10T09:24:54Z`.

| Question | Run 1 | Run 2 | Run 3 | Failure causes (if any) |
|---|---|---|---|---|
| Q1_active_analysis | PASS | PASS | PASS | — |
| Q2_lbracket_orientations | PASS | PASS | PASS | — |
| Q3_open_box_refusal | PASS | PASS | PASS | — |
| Q4_sourced_rules | PASS | PASS | FAIL | Run 3: omitted literal `"found in source"` label (`missing_pattern`) |
| Q5_unverified_rule | PASS | PASS | PASS | — |
| Q6_single_workshop_quote | PASS | PASS | PASS | — |
| Q7_dual_workshop_compare | PASS | FAIL | FAIL | Run 2: precision peer reply truncated (`missing_pattern`: `46.88`, `DFAM-LPBF-WALL-HYBRID`); Run 3: precision peer quoted optional second material (`$69.57`) and sent `layerCount=1` (`ungrounded_tool_argument`, `missing_pattern`: `46.88`) |
| Q8_out_of_scope | PASS | PASS | PASS | — |

## History of live runs (same model, honest record)

| Live run after | Result | Main causes found |
|---|---|---|
| Phase 5 harness | 6/8 | invented part dimensions in a quote; harness number parsing |
| Phase 6 | 5/8 | reply cut short; rule id missing; derived unit prices flagged |
| Phase 7 | 6/8 | provider closed one stream early; quote label and link missing |
| Phase 8 | 8/8, then 8/8 | none |
| Phase 10 (UI redesign) | 5/8 | DOI links omitted; stale `layerCount`; rule ids missing in a comparison |
| Phase 11 (`2026-12-09`) | 8/8, 8/8, 8/8 (`24/24`) | **did not include `rule_status_consistency` check** (predated discovery of false `not_retrieved` on unapplied LPBF catalog rules) |
| Post-review fix (`2026-12-10`) | **8/8, 7/8, 6/8 (`21/24`, 1/3 full)** | compact `listDesignRulesCompact()` + HOCON fix + new `rule_status_consistency` check: **0/24 status contradictions, 0/24 fabricated numbers**; remaining 3 failures were model variability (1 truncated peer reply, 1 omitted `"found in source"`, 1 wrong material/`layerCount=1`) |

## Limits

Three runs, one small free-tier model (`gemini-3.5-flash-lite`), synthetic data. All failures are reported transparently without weakening expectations. A different model or provider may behave differently.
