# Demo Video Script (115 Seconds — Under 2:00 Limit)

Target length: **1 minute 55 seconds** (narrated live with your own voice; screen capture shows the three local origins running cleanly).

---

### [0:00 – 0:20] Hook & Three-Origin Architecture
- **Screen:** Show the Design Studio page (`http://127.0.0.1:8080/`) alongside two browser tabs for Synthetic Additive Workshop (`http://localhost:8081/`) and Synthetic Precision Workshop (`http://[::1]:8083/`).
- **Narration:** *"Hi, I'm presenting Synthetic STL Design Studio for the Cognizant Open Agentic Web Challenge. It connects three independent static websites right inside your browser—with raw CAD geometry never leaving your machine, zero real machine recipes, and full transparency about what is measured versus what isn't."*

### [0:20 – 0:50] Keyless Local STL + Web Worker BVH Analysis & 3D Preview
- **Screen:** In Design Studio, switch Built-in Sample to `Synthetic Watertight L-Bracket (90x45x30 mm)`, change Orientation from `+Z up` to `-Z up`, and toggle Synthetic Slice Step (`0.20 mm` -> `0.10 mm`). Rotate the `three.js` 3D preview to highlight the amber overhang triangles. Scroll briefly to show single-line `"Not measured:"` notes and the Sourced Open-Access DfAM Rules table with clickable DOI links.
- **Narration:** *"Without entering any API key, a dedicated Web Worker parses binary or ASCII STL files up to 100,000 triangles, verifies 2-manifold watertightness and signed volume, traces inward opposite-normal BVH rays for minimum wall thickness—10 millimeters here—computes build-plate-excluded overhangs and support column volume across six orientations, and renders the amber overhangs in 3D alongside peer-reviewed open-access DfAM citations."*

### [0:50 – 1:15] Multi-Workshop Comparison Behind Separate Consent Cards
- **Screen:** Scroll to `#assistant` (already loaded with your low-limit BYOK test key—never show the key itself), ask: `"Compare synthetic printability and quotes for this L-bracket across both workshops."` Show Consent Card #1 (`Synthetic Additive Workshop`) showing the `<140`-character request; click **Allow**. Show Consent Card #2 (`Synthetic Precision Workshop`); click **Allow**.
- **Narration:** *"When I ask the assistant to compare both workshops, the runtime halts before touching either peer origin. I inspect each under-140-character request and approve two separate consent cards. Both peer networks run inside my browser using their read-only bridges, applying distinct envelopes and sourced wall rules—1.0 millimeter versus 0.4 millimeter—and returning clearly labeled synthetic demo quotes."*

### [1:15 – 1:35] Fail-Closed Non-Watertight & Not-Retrieved Rule Refusals
- **Screen:** Switch sample to `Synthetic Open-Top Box Shell (40x30x20 mm)` showing `volumeReliable = false` and `wallThickness unavailable`. Then ask the assistant: `"What is the SLA resin drainage escape-hole limit, and can you set laser power?"` Show the assistant refusing cleanly with `"not_retrieved"` and zero invented numbers.
- **Narration:** *"On an open mesh, volume reliability and wall thickness fail closed so no false quote is issued. And for rules without retrieved primary sources like SLA escape holes—or out-of-scope laser parameters—the agent states not retrieved and gives zero hallucinated numbers."*

### [1:35 – 1:55] Analytical Validation, Audit & Workshop Desk Kit
- **Screen:** Show terminal output of `node scripts/generate_validation.mjs` (39 checks, 13 malformed cases, ~545 ms 100k benchmark) and `node scripts/audit_agent_behavior.mjs --mode stub` (8/8 pass) plus `tools/desk-kit/configs/precision-workshop.json`.
- **Narration:** *"Every geometric claim is backed by closed-form analytical validation in VALIDATION.md, an automated numeric grounding audit across fixed benchmark prompts, and a JSON-driven Desk Kit to spin up new agentic workshops in seconds. Thanks for watching."*
