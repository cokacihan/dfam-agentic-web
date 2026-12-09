# Engineering Limitations & Scope Boundaries

Every deterministic output on both the Design Studio and Workshop sites is paired with explicit `"Not measured:"` notes and strict synthetic/literature labels. Key system boundaries are documented below.

## 1. Geometry Parsing & Topological Limits

- **STL-Only Mesh Input (No STEP/IGES/BREP):** Parses ASCII and Binary STL only. STL stores flat facet approximations with no embedded unit metadata (visitors must verify/select `mm`, `cm`, or `in` explicitly) and no analytical NURBS curves or GD&T tolerances (`STL_NOT_MEASURED_NOTES.mesh`, `STL_NOT_MEASURED_NOTES.unitsAndBounds`).
- **Discretization Error on Curved Surfaces:** Because STL represents cylinders/holes with inscribed $N$-gons, smooth analytical area and volume converge as $O(1/N^2)$ (measured `0.1606%` volume error at `N = 64`, `0.0402%` at `N = 128` in `VALIDATION.md`).
- **100,000-Triangle Cap:** `STL_THRESHOLDS.MAX_TRIANGLES = 100_000` deterministically rejects larger meshes to bound browser memory and parse/BVH latency (`median 556.32 ms` in Node `v24.13.1` full analysis benchmark).
- **No Triangle-Triangle Self-Intersection Check:** `watertightness` verifies 2-manifold edge pairing and zero degenerate triangles (`area <= 1e-8 mm^2`), but does not perform spatial self-intersection detection or nested disconnected shell separation (`STL_NOT_MEASURED_NOTES.watertightness`).

## 2. Stage 2 Analysis Bounds (`stl-advanced-analysis.js`)

- **Minimum Wall Thickness Sampling Bound:** Measured via BVH-accelerated inward opposite-normal ray casting from up to `4,000` strided triangle centroids (`+/-45 deg` opposite-normal cone, `eps = 0.0001 mm`).
  - Fails closed (`available: false`, `minWallThicknessMm: null`) whenever `volumeReliable === false`.
  - Exact within `+/-0.001 mm` on planar parallel walls, scaled by $\cos(\pi/N)$ on inscribed cylindrical walls (`5.993 mm` vs `6.000 mm` smooth at `N = 64`), and does **not** detect narrow local pinches smaller than triangle centroid spacing (`ADVANCED_NOT_MEASURED_NOTES.wallThickness`).
- **Projected Column Support Volume Upper Bound:** Support volume integrates `A_proj * dropHeight` downward along `-upVector` under overhangs exceeding `45 deg` from vertical (`>0.05 mm` above build plate), clipped to lower part triangles via BVH or the build plate. It models a solid vertical column upper bound, not sparse lattice/tree support porosity, horizontal bridge survival, or tool accessibility for physical support removal (`ADVANCED_NOT_MEASURED_NOTES.supportVolume`).
- **Synthetic Nominal Layer Count:** Uses fixed synthetic slice steps (`0.1 / 0.2 / 0.3 mm`, default `0.2 mm`) via `ceil(Z / step)` without adaptive layer heights, rafts, or thermal build-time estimation (`ADVANCED_NOT_MEASURED_NOTES.layerCount`).

## 3. Literature Rules vs Real Machine Process Parameters

- **No Real Machine / Laser / Process Parameters:** None of the sites contain laser power (W), scan speed (mm/s), hatch spacing, chamber/nozzle temperatures, or proprietary alloy/polymer process recipes.
- **Sourced Open-Access DfAM Table (`data/dfam-design-rules.json`):** Contains 17 geometric limits matched verbatim in open-access full-text PMC papers (`PMC7924027`, `PMC8510185`, `PMC9571528`, `PMC9612078`, `PMC10404880`, `PMC12845589`) classified by `evidenceType` (`9 primary_experiment`, `6 secondary_compilation`, `2 design_choice` including `1 single_study_observation`) and `scope`, plus 1 explicit `not_retrieved` SLA escape-hole entry (`DFAM-SLA-ESCAPE-HOLE-UNVERIFIED`, `value: null`). As documented in `docs/RULE_SOURCE_VERIFICATION.md`, *"found in source"* indicates exact provenance against published PMC XML, **not** independent laboratory qualification across materials or machines.
- **Automated Rule Checking Scope:** Workshops check `envelopeLimitMm`, `minAxisMm`, `volumeReliable`, and optional `minWallThicknessMm` against the configured sourced wall rule (`DFAM-FFF-WALL-MIN` or `DFAM-LPBF-WALL-HYBRID`). Arbitrary internal channel diameters, bridge spans, and moving joint clearances are displayed in the sourced table for human/agent reference rather than segmented by automatic feature recognition.

## 4. Synthetic Quoting & Runtime Constraints

- **Strictly Synthetic Demo Pricing:** Workshop prices (`SYNTHETIC DEMO QUOTE — NOT A COMMERCIAL OFFER`) are deterministic illustrative formulas over true volume, Z height, overhang area, and optional support volume, omitting real material pricing, labor, queue scheduling, post-processing, taxes, and shipping.
- **Keyless Chat Behavior (`mock: false`):** Per official `SKILL.md:63` (*"no `demo_mode`; facts only from tool results"*), `references/bundle_and_hosting.md:45` (*"`mock: false` for a real site"*), and `runtime/llm.js:15-45` (`browserMockCompletion` only produces raw `(mock summary)` text without real structured tool calls), all three sites set `"mock": false`. Visitors without an LLM key use each site's deterministic browser UI directly (or explicitly opt into local `scripts/dev_stub_router.mjs` flagged `⚠ MOCK LLM — no real model` for scripted local testing).
- **Partner SHA-256 Fingerprint Guard Scope:** `PartnerFingerprintGuard` (`sites/design-studio/js/partner-fingerprint-guard.js`) operates in the caller layer without modifying official `runtime/`. It hashes CORS-public partner files (`agent-manifest.json`, `*.network.json`, `links.json`, optional `coded_tools.bundle`) and re-prompts on change, but does not cross-origin hash non-CORS iframe scripts (`bridge/bridge-actions.js`) and has a narrow TOCTOU fetch window against unmodified `runtime/remote.js`.
- **Static Bundle Boundary (`agent_mcp.available: false`):** All three bundles host cleanly on static HTTPS servers with CORS `_headers`, so there is no dynamic backend MCP server or server-side persistence.
