# Architecture Overview

This project implements a multi-origin Open Agentic Web application for deterministic STL manufacturability inspection and synthetic multi-workshop quoting, built strictly from the pinned `cognizant-ai-labs/agentic-web` Profile 0.3 specification (`vendor/agentic-web/docs/worldwide_agentic_web_mvp_spec.md`) and unmodified official `runtime/`.

## 1. Three-Origin System Topology

![One-Page Multi-Origin Architecture Diagram](images/architecture-one-page.svg)

```mermaid
flowchart LR
  Browser["Visitor Browser (CAD stays local)"]
  Studio["Origin 1: Design Studio (http://127.0.0.1:8080)"]
  Worker["Web Worker: stl-worker.js (STL + BVH)"]
  Rules["Sourced Rules JSON (dfam-design-rules.json)"]
  WorkshopA["Origin 2: Synthetic Additive Workshop (http://localhost:8081)"]
  WorkshopB["Origin 3: Synthetic Precision Workshop (http://[::1]:8083)"]
  Router["Visitor BYOK LLM Router"]

  Browser -->|"Loads static site"| Studio
  Studio -->|"STL bytes/text in memory"| Worker
  Studio -->|"Reads local sourced rules"| Rules
  Studio -->|"HTTPS + BYOK Authorization only"| Router
  Browser -->|"Consent Card #1 -> HTTP GET bundle"| WorkshopA
  Browser -->|"Hidden iframe MessageChannel bridge"| WorkshopA
  Browser -->|"Consent Card #2 -> HTTP GET bundle"| WorkshopB
  Browser -->|"Hidden iframe MessageChannel bridge"| WorkshopB
```

Separating the three origins onto distinct loopback hostnames locally (`127.0.0.1`, `localhost`, `[::1]`) prevents `runtime/byok.js` loopback cookie sharing between sites and enforces real browser CORS and hidden-iframe origin isolation (`references/linking.md` and `references/bundle_and_hosting.md`).

## 2. Site Roles & Execution Flow

1. **Design Studio (`sites/design-studio/`) — Caller Origin:**
   - Parses ASCII and Binary STL files (`js/stl-bounding-box.js`) up to `MAX_TRIANGLES = 100,000` with explicit coordinate unit selection (`mm` default, `cm`, `in`).
   - Offloads full mesh analysis to a dedicated ES Module Web Worker (`js/stl-worker.js` importing `js/stl-bounding-box.js` and `js/stl-advanced-analysis.js`), keeping a synchronous fallback when `Worker` is unavailable (Node unit tests).
   - Computes edge-matched 2-manifold watertightness, signed tetrahedron volume (`volumeReliable`), BVH-accelerated inward opposite-normal minimum wall thickness, 6-orientation overhang areas (excluding build plate within `0.05 mm`), projected column support volume (clipped against lower part hits via BVH or the build plate), and synthetic nominal layer counts (`0.1 / 0.2 / 0.3 mm`).
   - Renders an interactive 3D orientation & overhang preview using locally bundled MIT `three.js v0.170.0` (`lib/three-0.170.0/`).
   - Loads `data/dfam-design-rules.json` via `js/design-rules-loader.js` and exposes local actions (`get_design_state`, `get_design_rules`, `select_sample_stl`, `set_inspection_options`) through `site-actions.js`.
   - Declares partner workshops in `design_studio_assistant.hocon` (`tools` + `link_labels`) and `agent-manifest.json` (`allowed_peers` with `peer_policy.mode: "closed"`).

2. **Workshop Origins (`sites/print-workshop/` & `sites/precision-workshop/`) — Peer Origins:**
   - Generated deterministically from JSON configs (`tools/desk-kit/configs/*.json`) using the Workshop Desk Kit (`tools/desk-kit/generate_workshop.mjs`).
   - Dynamically load envelope limits, synthetic material rate tables, and sourced rule IDs from `workshop-config.json` and `data/dfam-design-rules.json` via portable `loadJsonRelative()` in `js/workshop-rules.js` (supporting both HTTP `fetch()` in browser/iframe and `file://` in Node).
   - Share strictly **read-only** capabilities (`effect: "read"`, `availability: "bridge"`) over `bridge/action-bridge.html` + `bridge/bridge-actions.js` to explicit `callerOrigins`:
     - `get_workshop_state`
     - `evaluate_printability_quote`
   - Keep calculator mutations (`set_calculator_dimensions`, `effect: "write"`, `availability: "local-only"`) restricted to each workshop's own top-level page.

3. **Unmodified Official Browser Runtime (`sites/*/runtime/`):**
   - Copied verbatim (38 files, verified byte-for-byte via SHA-256 in `tests/desk_kit_stage4.test.mjs`) from `vendor/agentic-web/skills/agentify-website/runtime/`.
   - When the visitor invokes a partner tool, `Engine` enforces `peer_policy.mode === "closed"`, triggers a per-partner Consent Card before any HTTP fetch to the partner origin, instantiates the partner's declarative `.network.json` inside the caller's browser, connects a hidden `bridge/action-bridge.html` `MessageChannel`, and returns structured tool data to the front agent.

## 3. Verification, Validation, and Audit Pipeline

- **Analytical Geometry Validation (`scripts/generate_validation.mjs` -> `VALIDATION.md`):** Compares measured outputs against closed-form formulas for Box, Hollow Cylinder (`N = 32, 64, 128`), Perforated Plate (`N = 64`), and Conformal L-Bracket, exercises 13 malformed/edge-case inputs, and benchmarks the full `100,000`-triangle pipeline.
- **Agent Behavior Audit (`scripts/audit_agent_behavior.mjs` + `tests/audit/questions.json`):** Runs a fixed 8-question suite in deterministic stub mode (or user-run live BYOK mode), logs model calls, and audits every numeric claim in the agent's reply against executed tool outputs, sourced rules JSON (`sourceMatchStatus === "found_in_source"`), and prompt inputs.
- **Source Verbatim Verification (`scripts/verify_rule_sources.mjs` -> `docs/RULE_SOURCE_VERIFICATION.md`):** Fetches normalized JATS full-text XML from NCBI PMC E-utilities and verifies DOI equality and exact substring matches for all `verbatim` excerpts in `data/dfam-design-rules.json`.
