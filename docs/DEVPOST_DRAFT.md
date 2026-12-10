# Devpost Submission Draft — Synthetic STL Design Studio & Multi-Workshop Agentic Web

## Tagline
Zero-upload browser STL geometry & BVH wall-thickness inspection paired with consent-gated, multi-workshop Open Agentic Web comparisons grounded in open-access DfAM literature.

## Inspiration
Hardware engineers inspecting a 3D part before ordering quotes usually face an uncomfortable trade-off: either upload raw proprietary CAD geometry to third-party web portals or manually copy dimensions into disconnected calculators while guessing which printed design rules actually apply. Using the **Open Agentic Web (Profile 0.3)** standard, we keep raw STL geometry strictly inside the visitor's browser while letting consenting page agents exchange compact scalar geometry summaries across independent workshop origins.

## What It Does
Our submission connects three independent static agentic websites running in the caller's browser:

1. **Synthetic STL Design Studio (`design_studio_assistant`):**
   - Runs 100% locally in a Web Worker (`stl-worker.js`) with **no AI key required** to parse ASCII & Binary STL meshes (capped at `100,000` triangles), check 2-manifold edge watertightness, integrate signed mesh volume (`volumeReliable`), trace BVH-accelerated inward opposite-normal minimum wall thickness, compare all 6 orthogonal build orientations (excluding the `0.05 mm` build-plate contact footprint from overhang areas), estimate downward ray-clipped support column volume, and compute synthetic nominal layer counts (`0.1 / 0.2 / 0.3 mm`), visualized with a pinned MIT-licensed `three.js v0.170.0` interactive viewer.
   - Displays a curated **Sourced Open-Access DfAM Design Rules Table** (`data/dfam-design-rules.json`, schema v2) containing `17` `found_in_source` limits linked by DOI and matched verbatim against NCBI PMC XML (`9` `primary_experiment`, `6` `secondary_compilation`, `2` `design_choice` including `1` `single_study_observation`; `21/21` source excerpts verified in `docs/RULE_SOURCE_VERIFICATION.md`) plus an explicit `not_retrieved` SLA escape-hole row (`value: null`) demonstrating zero hallucinated thresholds.
2. **Two Distinct Peer Workshops Generated via Desk Kit (`tools/desk-kit/`):**
   - **Synthetic Additive Workshop (`print_workshop_assistant`):** Loads `250 x 250 x 250 mm` envelope limits, synthetic material rates, and `DFAM-FFF-WALL-MIN` (`>= 1.0 mm`, DOI `10.3390/polym13040635`) dynamically from `workshop-config.json`.
   - **Synthetic Precision Workshop (`precision_workshop_assistant`):** Loads a tighter `180 x 180 x 200 mm` fine-feature envelope and `DFAM-LPBF-WALL-HYBRID` (`>= 0.4 mm`, DOI `10.3390/ma14195753`) from its own JSON config.
   - Both workshops share **read-only** capabilities (`get_workshop_state`, `evaluate_printability_quote`) over cross-origin `MessageChannel` bridges strictly restricted to Design Studio's origin. Every cross-origin call passes through a separate visitor Consent Card (showing the `<140`-character request preview) before any HTTP fetch touches the workshop.

## Try It
- Design Studio: https://dfam-design-studio.pages.dev
- Additive Workshop: https://dfam-print-workshop.pages.dev
- Precision Workshop: https://dfam-precision-workshop.pages.dev
- Code (MIT): https://github.com/cokacihan/dfam-agentic-web

Mesh analysis, the 3D view and the rules table need no key. The assistant uses your own LLM key: your messages and compact part measurements go to the provider you choose; the STL file is not uploaded.

## What We Measure vs. What We Do Not Measure (Transparency)
- **Measured Deterministically:** Bounding box (`mm`/`cm`/`in`), 2-manifold boundary/non-manifold/winding edge counts, exact signed tetrahedron volume (`volumeReliable`), BVH centroid inward opposite-normal wall thickness, `>45 deg` overhang area outside `0.05 mm` build-plate contact, BVH downward-clipped projected support column volume, and nominal synthetic layer counts (`ceil(Z / step)`).
- **Explicitly Not Measured (labeled inline with every result):** NURBS chordal deviation, triangle-triangle self-intersections, pinches narrower than triangle centroid spacing, lattice/tree support porosity or bridge survival spans, toolpaths/G-code, real laser/nozzle temperatures or scan speeds, commercial taxes, labor, or shipping.
- **Explicit Synthetic Labeling:** All workshop quotes and envelope profiles carry explicit `SYNTHETIC DEMO QUOTE — NOT A COMMERCIAL OFFER` labels and disclaimers; zero real manufacturing recipes or machine parameters are used.

## Analytical Validation & Audit Highlights (`VALIDATION.md`)
- **39 closed-form analytical comparisons** across Box (`40x30x20`), Hollow Cylinder (`N = 32, 64, 128`), Perforated Plate (`N = 64`), and Conformal L-Bracket:
  - Box & L-Bracket volume, surface area, overhang, support volume (`63,000 mm^3` in `-Z_UP` / `-X_UP`), and wall thickness match exact analytical values (**0.0000%** relative error).
  - Perforated Plate horizontal bore (`+X_UP`) overhang area error **0.0401%**, part-to-part bore support column volume error **0.0981%**.
  - Hollow Cylinder (`N = 64`) BVH wall thickness: `5.993 mm` vs smooth `6.000 mm` (**0.1167%** smooth error, **0.0038%** vs inscribed $N$-gon exact $(R_o - R_i)\cos(\pi/N)$).
- **13 malformed & edge-case tests** (empty inputs, truncated headers, `solid `-prefixed binary STL trap, `>100,000` cap, NaNs, inverted normals, open shell, non-manifold edges): **13/13 PASS**.
- **100,000-triangle Binary STL full pipeline benchmark** (Node `v24.13.1`, `win32/x64`): **508.09–590.59 ms** (**median 556.32 ms**), **38.32 MB** peak heap delta.
- **Automated tests:** `71/71` project tests pass; the offline (stub-model) behavior audit passes `8/8`.
- **Live model audit** (`gemini-3.5-flash-lite`, 8 questions, 3 runs, `docs/live-audit-2026-12-10.md`): **`21/24`** question passes, `1/3` runs fully passing, `0/24` rule-status contradictions and `0/24` ungrounded numbers detected by the automated checks. The three failures (a truncated peer reply, a missing literal label, and an unrequested second material) are documented. This is a small sample on one free-tier model, not a guarantee.

## How We Built It & Challenges
Built with zero external toolchains (`ES Modules` + `Node 24` + unmodified official `agentify-website` `runtime/` verified byte-identically via SHA-256 across all three sites). Key challenges solved included building a fast flat typed-array triangle BVH for synchronous-speed Web Worker wall-thickness & part-to-part support ray-clipping, eliminating pre-consent HTTP leaks by verifying Consent Card timing with server request JSONL logs, and separating the three origins across distinct hostnames to isolate BYOK credentials cleanly.

## What We Learned
Our first audit passed 24/24 and still missed a real error: the assistant labeled sourced LPBF rules as `not_retrieved` when a quote returned only the two rules it applied. We found it by reading the recorded demo against the data file, traced it to one instruction ("or absent"), fixed it, added a consistency check that fails any such contradiction, and re-ran the audit with the stricter rule.

## Reusable Tool: Desk Kit
`tools/desk-kit/` generates a new consent-gated workshop site from one JSON configuration file, so others can add their own agentic workshop origin.

## AI Tools Used
Google Gemini (in Antigravity) was used to write most of the code and documentation. Claude (Anthropic) was used to review commits, re-run tests in clean clones and check claims against the data. The demo agent was tested with `gemini-3.5-flash-lite`. The project was started on 8 December 2026, within the hackathon period.

## Architecture Diagram & Captured Screens

- One-page Devpost architecture diagram: [architecture-one-page.svg](images/architecture-one-page.svg)
- Design Studio (STL + Web Worker BVH + `three.js` preview): [design-studio.png](images/design-studio.png)
- Design Studio Consent Card (`<140`-char preview before any peer HTTP contact): [design-studio-consent-card.png](images/design-studio-consent-card.png)
- Dual synthetic quote (live model run): [design-studio-dual-quote.png](images/design-studio-dual-quote.png)
- Synthetic Additive Workshop (`250 mm` envelope): [print-workshop.png](images/print-workshop.png)
- Synthetic Precision Workshop (`180 mm` fine-feature envelope): [precision-workshop.png](images/precision-workshop.png)

## What's Next
Connecting publisher-funded proxy endpoints for keyless visitors (keeping `mock: false` compliance), expanding open-access DfAM rule categories (such as retrieved SLA drainage papers), and extending the Desk Kit for STEP tessellation pipelines.
