# Architecture & Engineering Decisions

## Phase 6: Q6 Live Audit Root Cause & Cross-Origin Agent Fixes

### 1. Why the First Live Q6 Remote Call Failed and Triggered a Second Consent Card

During the live benchmark run of `Q6_single_workshop_quote` (`gemini-3.5-flash-lite`), the prompt asked `design_studio_assistant` to evaluate printability and quote 2 units of `mounting_bracket_90x45x30` in `+Z_UP` (`90 x 45 x 30 mm`, `58.5 cm3`, `volumeReliable=true`, `minWallThicknessMm=10`, `synthetic_polymer_standard`) at `Synthetic Additive Workshop`:

1. **First remote attempt (`requestText > 140 chars` -> error):**
   The caller agent composed a verbose `request` string longer than 140 characters (`partner_rules` asks the model to stay under 140 characters because the browser consent card displays the first 140 characters). In `scripts/audit_agent_behavior.mjs`, `engine.onConsent` rejects any `requestText` over 140 characters (`throw new Error("Consent requestText exceeded 140 chars: ...")`).
2. **Unmodified runtime released the per-peer slot on consent throw:**
   In the unmodified upstream `sites/design-studio/runtime/runner.js` (lines 476–483), throwing inside `ctx.requestConsent` runs `releaseRemoteBudget(ctx.composition, budgetKey)`, which decrements `remoteCalls` and `peerCalls` back to `0`, and returns the error text as a failed tool result to the model loop. Because `runner.js` was kept byte-identical to upstream `runtime/`, the caller agent received the length error and was allowed another remote call attempt in the same turn.
3. **Second remote attempt (`100 x 100 x 100` hallucination -> `$22.87` instead of `$40.14`):**
   On its second attempt, the caller agent shortened `request` aggressively by omitting `90x45x30 mm`, `58.5 cm3`, and `qty=2`, triggering a **second consent card** (`consents === 2`). Upon receiving the underspecified request, `print_workshop_assistant` invented plausible default dimensions `100 x 100 x 100 mm` and `quantity=1`, which computed `$22.87` (`600 + ceil(58.5 * 22) + ceil(100 * 4) = 2287 cents`) instead of `$40.14` for 2 units of `90 x 45 x 30 mm`.

### 2. Fixes Applied Without Modifying `runtime/`

- **Design Studio instructions ([`sites/design-studio/design_studio_assistant.hocon`](../sites/design-studio/design_studio_assistant.hocon)):**
  - Instructed `design_studio_assistant` to read `activePart` via `website_get_design_state` (or run analysis first if any field is missing) before calling any partner workshop.
  - Specified a concrete compact `<=135`-character request format including oriented `XxYxZ mm`, `vol`, `rel`, orientation, overhang, wall thickness, material ID, and `qty` (keeping expanded instructions at `4928` chars, below the `5000`-char `build_network.mjs` cap).
  - Instructed the agent **never to retry the same partner tool after an error in the same turn** and instead report the error plainly, preserving `expectedConsentCount: 1`.
- **Workshop instructions & action schemas ([`sites/print-workshop/print_workshop_assistant.hocon`](../sites/print-workshop/print_workshop_assistant.hocon), [`site-actions.js`](../sites/print-workshop/site-actions.js), [`bridge-actions.js`](../sites/print-workshop/bridge/bridge-actions.js), and [`tools/desk-kit/generate_workshop.mjs`](../tools/desk-kit/generate_workshop.mjs)):**
  - Made missing-input refusal explicit in both workshop assistants (`print-workshop` and Desk-Kit-regenerated `precision-workshop`): if `sizeXmm`, `sizeYmm`, `sizeZmm`, `volumeCm3`, or `volumeReliable` is absent from the request/conversation, the agent must **not** call `website_evaluate_printability_quote` or assume default dimensions (such as `100x100x100`) and must return `"Missing input: <list missing fields>"`.
  - Strengthened required schema property descriptions on both local `site-actions.js` and cross-origin `bridge/bridge-actions.js`.
- **Audit harness precision & robustness ([`scripts/audit_agent_behavior.mjs`](../scripts/audit_agent_behavior.mjs) & [`tests/audit/questions.json`](../tests/audit/questions.json)):**
  - **Thousand separators:** `extractNumericClaims()` parses comma-grouped numbers such as `"3,150"`, `"4,050"`, and `"63,000"` as single values rather than splitting at the comma.
  - **Synonym matching without weakening numeric grounding:** `mustMatch` supports `|` alternatives (e.g., `"false|not watertight|non-watertight|open"`) while keeping `ungroundedNumbers`, `ungroundedToolArguments`, `citationErrors`, and `unverifiedLeakErrors` strictly enforced. `Q2_lbracket_orientations` no longer requires unasked `58.5`.
  - **Tool argument grounding (`checkToolArgumentsGrounded`):** Any numeric argument sent to `website_evaluate_printability_quote` or `website_set_calculator_dimensions` (`sizeXmm`, `sizeYmm`, `sizeZmm`, `volumeCm3`, `minWallThicknessMm`, `overhangAreaMm2`, `supportVolumeCm3`, `layerCount`) must match the active STL analysis; hallucinated `100 x 100 x 100` arguments fail immediately with `"ungrounded tool argument"`.
  - **Error logging, progress, & clean interruption:** Failed tool spans preserve sanitized `error` text (never leaking keys/headers); CLI logs per-question progress/duration, prints exact non-zero exit reasons, and flushes partial `complete: false` JSON on `SIGINT`/`SIGTERM`.

## Phase 7: Q4 Truncation Root Cause, Normalized Matching & Derived Numbers

### 1. Why Q4 Stopped Mid-Reply at 982 Characters (`runtime/llm.js` vs. Provider)

Inspection of the unmodified upstream [`sites/design-studio/runtime/llm.js`](../sites/design-studio/runtime/llm.js) (`LlmClient.chat` lines 89–97 and `_readSse` lines 169–244) confirms:

- **Runtime does NOT enforce a low token limit or truncate SSE streams:** `LlmClient.chat()` sends only `{ model, messages, stream: true, tools, tool_choice: "auto" }` without `max_tokens`, `max_completion_tokens`, or `reasoning_effort`, and `_readSse()` reads until stream `done` / `[DONE]`, storing the provider's `choice.finish_reason` and `json.usage`.
- **Root cause is provider-side:** The 982-character cutoff on `Q4_sourced_rules` (cutting off before the LPBF rule) comes from the upstream OpenAI-compatible Gemini endpoint's default output/thinking token allocation or server-side response cutoff (`finish_reason: "length"`).
- **Mitigation without modifying `runtime/`:**
  1. **Harness telemetry & optional `--max-tokens`:** `createResilientLlmFetch()` in [`scripts/audit_agent_behavior.mjs`](../scripts/audit_agent_behavior.mjs) injects `stream_options: { include_usage: true }` (when absent) and optional `--max-tokens <int>` on outgoing live requests, and records per-call `finishReason` and `usage` (`promptTokens`, `completionTokens`, `reasoningTokens`, `totalTokens`) into the `--out` report and per-question progress line.
  2. **Separate `TRUNCATED` outcome class:** Any turn whose model call finishes with `finish_reason === "length"` is classified as `TRUNCATED` (`passed: false`, separate from grounding `FAIL` and `INFRA_ERROR`) and surfaced in `Audit (<mode>): P pass, F fail, T truncated, I infra-error of N`.
  3. **Concise instructions:** All three assistant HOCON files (and [`tools/desk-kit/generate_workshop.mjs`](../tools/desk-kit/generate_workshop.mjs)) require one short bullet per DfAM rule (no Markdown tables) and always stating the exact `ruleId` plus literal `"not_retrieved"` when unretrieved (`Q5_unverified_rule`).

### 2. Normalized `mustMatch` & Safe `derivedNumbers`

- **Normalized `mustMatch` (`normalizeMatchText`):** Natural-language `mustMatch` phrases normalize case, whitespace, hyphens, and underscores (so `"found in source"` matches `"found-in-source"`, and `"primary_experiment"` matches `"Primary experiment"`), while exact identifiers (`DFAM-*` rule IDs, `https://doi.org/...` URLs) still require exact case-insensitive substring matching without normalization.
- **Derived tool numbers (`findDerivedNumber`):** Numbers not directly present in grounded outputs (e.g., unit rates `0.55` from `32.18 / 58.5` or `0.09` from `2.70 / 30` in `Q7_dual_workshop_compare`) are classified separately in `derivedNumbers` only when they match the ratio (`a / b`) or product (`a * b`) of two positive non-identity numbers from **executed `toolResults` only** within decimal rounding tolerance — and never when `forbidUnverifiedRuleNumbers` is enabled. Numbers unrelated to tool results remain `ungroundedNumbers` (`FAIL`).

## Phase 8: Provider SSE Premature EOF (`INCOMPLETE`), Quote Label Fidelity & Strict Derived Grounding

### 1. Why Q4 Still Stopped Mid-Heading at 1067 Chars with `--max-tokens 4096`

During the Phase 7 live run (`gemini-3.5-flash-lite`, `--max-tokens 4096`), `Q4_sourced_rules` still cut off mid-bullet at 1067 characters (`LPBF-BORE` heading incomplete), while the second model call reported `finishReason: null`:

- **Observed: the SSE stream ended early on the provider side; `max_tokens` was not the limit. Why the stream ends is not established:**
  Even with an explicit 4096-token budget, `LlmClient._readSse()` received end-of-stream (`done: true`) before any chunk carried `finish_reason` or a `data: [DONE]` terminator. Unmodified [`sites/design-studio/runtime/llm.js`](../sites/design-studio/runtime/llm.js) simply stops its `for (;;)` loop on `done: true` and returns the partial buffered text with `finishReason: null`.
- **Mitigation without modifying `runtime/`:**
  1. **Stream-edge instrumentation (`createResilientLlmFetch`):** Wraps `resp.body` in a pass-through `ReadableStream` that logs ONLY edge telemetry (`sawDone`, `lastChunkKind`, `lastFinishReason`, `totalBytes`, `chunkCount`, `sseEventCount`, `closeReason`, `streamError`) — never storing body text, API keys, or headers.
  2. **`INCOMPLETE` outcome class & `--retry-incomplete N` (default `1`):** Any non-`length` turn with content where `finishReason === null`, `!sawDone`, or `closeReason` is `eof_without_done` / `stream_error` is classified as `INCOMPLETE` (part of the truncation/incomplete family, distinct from grounding `FAIL`). When `retryIncomplete >= 1`, `runAuditSuite` automatically retries the question and records every attempt in `attempts[]`.

### 2. Quote Label Fidelity (`Q6`) & Strict `derivedNumbers`

- **Quote relay enforcement:** Design Studio and both workshop assistants (plus Desk Kit [`tools/desk-kit/generate_workshop.mjs`](../tools/desk-kit/generate_workshop.mjs)) explicitly require relaying the literal `"SYNTHETIC DEMO QUOTE"` label and the workshop's `siteUrl` / `workshopUrl`, keeping `Q6_single_workshop_quote` strict (`["SYNTHETIC DEMO QUOTE", "40.14", "http://"]`).
- **Tightened `derivedNumbers`:** Restricted to claims with `>= 2` decimal places (`decimals >= 2`; integers and 1-decimal numbers are rejected unless directly grounded) derived strictly from two operands within the **same single tool call's output** (no cross-tool combinations).


## Phase 11: Q6 `layerCount=100` Root Cause, Stricter `derivedNumbers`, and `--repeat` Stability

### 1. Root Cause of `layerCount=100` in Q6 Live Audit (`mounting_bracket_90x45x30`)

- **Presentation layer / state check:** Audited `sites/design-studio/script.js`, `sites/design-studio/site.js`, `sites/print-workshop/script.js`, and `sites/print-workshop/bridge/bridge-actions.js` after the Phase 9–10 UI redesigns. Neither the presentation layer nor `website_get_design_state` / `website_get_workshop_state` leaks a stale `layerCount=100`: calling `selectSample("mounting_bracket_90x45x30", { orientationId: "+Z_UP" })` completely replaces `this.activePart` and computes `layerCount = 150` (`30 mm / 0.2 mm`), and `bridge-actions.js` `readState()` does not expose `layerCount` at all.
- **Verified cause is stochastic LLM guessing of an optional parameter:** Design Studio's compact `<=135`-char partner request omits optional `layerCount`. When invoking `website_evaluate_printability_quote`, the workshop LLM occasionally populated the optional `layerCount` integer field with a round default (`100`) instead of omitting it.
- **Fixes applied without touching `runtime/`:**
  1. All three assistant HOCON files (and Desk Kit `tools/desk-kit/generate_workshop.mjs`) now explicitly instruct agents to pass optional numeric fields (`layerCount`, `supportVolumeCm3`, `minWallThicknessMm`) **only verbatim** from `activePart` or the partner request, never derive or guess them, and **omit** them whenever unsure.
  2. Strengthened Q4/Q7 instructions across all three sites + Desk Kit: every `found_in_source` DfAM rule bullet MUST include its full verbatim `https://doi.org/...` URL, and workshop quote comparisons MUST cite the exact `DFAM-...` rule ID for every applied rule.
  3. **Reply-visible operand rule for `derivedNumbers`:** `findDerivedNumber()` now requires BOTH operands `(a, b)` of a `>= 2`-decimal ratio/product to appear in the reply text itself (in addition to coming from the same single tool call output), rejecting coincidental hidden ratios such as `0.22 = 2 / 9`.
  4. **Stability benchmarking (`--repeat N`):** `scripts/audit_agent_behavior.mjs` supports `--repeat N` (default `1`) with upfront quota estimation (`~30 calls/run`, `500 RPD` free-tier warning), inter-run `--min-interval-ms` pacing, per-question pass rate, and failure-category breakdown.
