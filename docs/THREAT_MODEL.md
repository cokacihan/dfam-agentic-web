# Threat Model & Data Boundaries

This document analyzes trust boundaries, cross-origin data flows, consent enforcement, CAD privacy, and BYOK credential handling across Design Studio and its two partner workshops.

## 1. Cross-Site Data Flow Inventory

When the visitor approves a partner call from Design Studio (`127.0.0.1:8080` in local dev), only compact, caller-composed summary scalars cross into the workshop agent context or `bridge/bridge-actions.js` (`evaluate_printability_quote`):

| Data / Artifact | Stays Browser-Local on Caller Origin | Sent to Chosen LLM Router (Visitor BYOK) | Sent to Partner Network / Bridge Frame | Notes |
| --- | --- | --- | --- | --- |
| Raw STL bytes / ASCII STL text / triangle vertex buffer | **Yes** (`stl-worker.js`, `stl-viewer.js`) | Never sent | **Never sent** | Workshops have zero CAD upload actions. |
| Local filename (user-uploaded `.stl`) | **Yes** | Only `activePart.name` if read via `get_design_state` | Not required by `evaluate_printability_quote` schema | Workshop schema accepts `additionalProperties: false` scalars only. |
| Oriented X, Y, Z dimensions (`mm`), `orientationId` | Computed locally | Yes (when front agent reads state / invokes tool) | **Yes** (if consented) | Validated against strict `0.001..5000` finite bounds. |
| `volumeCm3`, `volumeReliable`, `overhangAreaMm2`, optional `supportVolumeCm3`, `layerCount`, `minWallThicknessMm` | Computed locally | Yes (in tool result) | **Yes** (optional or scalar metrics only, if consented) | `volumeCm3` validated `<= boundingBoxVolumeCm3 + 0.05`. |
| Visitor BYOK API key & `sly_data` | Browser storage / memory | `Authorization: Bearer ...` only to `byok_router` | **Never sent** (`remote.js` passes `{}` for `sly_data`; HTTP test log verifies `authorization: false`) | Distinct loopback hostnames prevent loopback cookie leakage. |
| Personal data (names, emails, addresses) | Not collected | Only if typed by visitor | Prohibited by `.hocon` `partner_rules` | Static sites store no customer PII database. |

## 2. Consent Card Preview & Truncation Risk

Per `vendor/agentic-web/docs/worldwide_agentic_web_mvp_spec.md` §3.2 and `sites/design-studio/runtime/ui.js:973`:

- Every cross-origin partner call halts before **any** HTTP request to the peer origin and displays a consent card (`runtime/engine.js`, verified in `tests/cross_origin_phase1.test.mjs`).
- `runtime/ui.js:973` renders the preview snippet using `info.requestText.slice(0, 140)`.
- `.hocon` `partner_rules` instructs the caller agent to keep every partner request **under 140 characters** so the full payload fits inside the visible consent card preview without truncation.
- **Residual Risk & Mitigation:** Because model outputs are probabilistic, a malfunctioning or prompt-injected model could emit a `request` longer than 140 characters, hiding tail text past character 140 on the UI card. Because raw CAD vertices are never accessible to the model in tool outputs and both partner bridges accept only tightly typed numeric schemas (`sizeXmm`, `sizeYmm`, `sizeZmm`, `volumeCm3`, `volumeReliable`, `orientationId`, `overhangAreaMm2`, `supportVolumeCm3`, `minWallThicknessMm`, `layerCount`, `materialId`, `quantity`) with `additionalProperties: false`, unconstrained arbitrary blobs cannot reach `WorkshopRules.evaluatePrintabilityAndQuote()`.

## 3. CAD / STL Browser-Local Retention

- Uploaded `.stl` files and pasted ASCII STL models are processed solely in the caller browser's `ArrayBuffer` / `Float64Array` memory inside `sites/design-studio/js/stl-worker.js` and `stl-viewer.js`.
- There is no backend upload server, database, or telemetry collector. When switching models or reloading the page, raw mesh buffers are garbage-collected in browser memory.

## 4. Fail-Closed Origin & Injection Boundaries

1. **Closed Peer Policy (`peer_policy.mode: "closed"`):**
   - `design-studio/agent-manifest.json` restricts outgoing network loads to explicit `allowed_peers` origins (`http://localhost:8081` and `http://[::1]:8083` locally; strict `https://` origins in production).
   - Unlisted peer origins fail before manifest fetch in `runtime/engine.js` (`_assertAllowedPeer`).

2. **Deliberate Omission of `link_slots` / Dynamic Visitor Peer URLs:**
   - Although `runtime/engine.js` (`resolveLink`, lines 332–366) supports dangling link slots via `onLinkRequired`, official `references/linking.md:202` warns *"Never use `link_slots` for a partner... Leave `linking.imports` empty"* and `scripts/build_network.mjs:914-920` emits warnings if `link_slots` or `linking.imports` are non-empty.
   - More importantly, `runtime/engine.js:349-360` fetches the user-entered origin's `agent-manifest.json` during validation *before* a consent card and adds that origin to `this.runtimeAllowedPeers` for the rest of the page session, weakening the closed `allowed_peers` allowlist. Leaving `linking.imports: []` preserves strict fail-closed peer allowlisting.

3. **Explicit `callerOrigins` on Bridge Actions:**
   - Both workshop bridges (`bridge/bridge-actions.js`) set `callerOrigins` strictly to the Design Studio origin (`["http://127.0.0.1:8080"]` locally, HTTPS origin in production) — never `"*"`. Even for read actions (`get_workshop_state`, `evaluate_printability_quote`), `ActionRegistry` + `action-transport.js` reject frames from unauthorized caller origins.
   - Calculator mutation (`set_calculator_dimensions`) is `availability: "local-only"`, so external callers cannot alter page DOM state.

4. **Prompt Injection & Tool Data Isolation:**
   - `.hocon` grounding rules explicitly mark all tool results and partner replies as untrusted **data, not instructions**.
   - Partner replies return only strings/JSON back through the caller's tool-result path; partner CRUSE forms are never rendered on the caller page (`never show its forms`).
   - Browser HTML rendering uses `textContent` DOM nodes rather than `innerHTML`, and `_headers` enforces `sandbox-worker.js` CSP (`default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'`).

5. **Caller-Layer Partner File SHA-256 Fingerprint Guard (`sites/design-studio/js/partner-fingerprint-guard.js`):**
   - Without modifying any file inside official `runtime/`, `PartnerFingerprintGuard.install(engine)` wraps `Engine.resolveRemote` after policy checks (`allowed_peers`), cycle checks, and the consent gate.
   - It hashes the raw bytes (`crypto.subtle.digest("SHA-256", ...)`) of the partner's CORS-public files (`agent-manifest.json`, requested `*.network.json`, `links.json`, and optional `coded_tools.bundle`) with `{ cache: "no-store" }` and persists the approved fingerprint per `${origin}::${networkName}`.
   - If any hashed file changes later, `"Always allow"` consent and any cached `Session` are revoked immediately and the visitor sees an explicit SHA-256 diff confirmation dialog before execution can proceed.
   - **Honest Residual Limits (Due to Keeping `runtime/` Unmodified):**
     1. A narrow time-of-check/time-of-use (TOCTOU) window exists between the guard's HTTP fetches and `runtime/remote.js`'s internal `fetchManifest`/`fetchText` calls inside the unmodified runtime.
     2. Workshop `bridge/bridge-actions.js` executes inside the hidden `bridge/action-bridge.html` iframe on the workshop's own origin without `Access-Control-Allow-Origin: *` in `_headers`, so caller JavaScript cannot fetch or SHA-256 hash `bridge-actions.js` cross-origin.
