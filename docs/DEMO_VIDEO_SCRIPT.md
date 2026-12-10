# Demo Video Script (Measured Silent Pack: 1:44 — Under 2:00 Limit)

- **Measured length:** **1 minute 44 seconds** (`104.5 s`, safely under the 2:00 limit).
- **Narration rule:** Record live with **your own voice** (no synthetic/TTS voice). Short, clear B2-level English sentences (~135 words/min).
- **Screen setup:** Real browser at `1920x1080` (`en-US`), Phase 10 Cupertino UI, zero API keys visible on screen, in browser storage, in logs, or in files.
- **Workflow:**
  1. Generate silent scene recordings, preview, teleprompter, and SRT into gitignored `video/`:
     ```powershell
     node scripts/record_demo_video.mjs
     ```
  2. Record your voice clips into `video/voice/scene1.m4a` through `video/voice/scene5.m4a` while reading `video/teleprompter.md`.
  3. Merge voice, check scene lengths & loudness, and burn subtitles into `video/final-demo.mp4`:
     ```powershell
     node scripts/merge_voice.mjs
     ```

---

### Scene 1 [0:00 – 0:16] (16.2 s) — Three Independent Sites & Local-First Privacy
- **Screen:** Design Studio Hero (`1920x1080`, `SYNTHETIC DEMO` badge visible, live `three.js` 3D viewer orbiting slowly). Smooth scroll to the vision line *"Your CAD never leaves this tab."* and the 4-card Bento grid.
- **Narration (38 words):**
  > "Hi! This is Synthetic STL Design Studio, built for the Cognizant Open Agentic Web Challenge. It connects three independent static websites right inside your browser. Your CAD file never leaves this tab, and every quote is clearly synthetic."

---

### Scene 2 [0:16 – 0:40] (24.3 s) — Keyless Local STL Analysis & Sourced DfAM Rules
- **Screen:** In Workspace, select `Synthetic Watertight L-Bracket (90x45x30 mm)` and click **Analyze sample**. Switch build orientation from `+Z up` to `-Z up` to show `3,150 mm²` overhang, `63 cm³` projected support, and amber overhang faces in 3D. Return to `+Z up`. Expand **Details** to reveal the 4-column sourced DfAM rules table with DOI links and expand one rule row.
- **Narration (56 words):**
  > "Without any API key, a Web Worker analyzes ASCII or binary STL meshes up to one hundred thousand triangles. Here on the L-bracket, it checks watertightness, signed volume of fifty-eight point five cubic centimeters, ten-millimeter minimum wall thickness, and six build orientations. Below, seventeen DfAM rules link directly to open-access papers with their exact evidence types."

---

### Scene 3 [0:40 – 1:11] (30.4 s) — Live Agent & Two Separate Consent Cards
- **Screen:** Scroll to the black Assistant band (`#assistant`, connected to live `gemini-3.5-flash-lite` via a local auth proxy — no API key ever enters the browser). Click the **"Get quotes from both workshops"** suggestion chip. Pause on **Consent Card #1** (`Synthetic Additive Workshop`, under-140-character request) and click **Allow**. Pause on **Consent Card #2** (`Synthetic Precision Workshop`) and click **Allow**. Show the real model comparison (`$20.07` vs `$46.88`, `DFAM-FFF-WALL-MIN` vs `DFAM-LPBF-WALL-HYBRID`, `SYNTHETIC DEMO QUOTE`).
- **Narration (62 words):**
  > "Now I ask the assistant to compare quotes from both partner workshops. Before contacting any other origin, the runtime stops and shows a consent card with the exact short request. I approve Synthetic Additive Workshop, then approve Synthetic Precision Workshop separately. Both peer agents run inside my browser and return grounded synthetic demo quotes: twenty dollars seven cents versus forty-six eighty-eight."

---

### Scene 4 [1:11 – 1:29] (18.4 s) — Fail-Closed Open Mesh & Honest Boundaries
- **Screen:** Select `Synthetic Open-Top Box Shell (40x30x20 mm)` and click **Analyze sample**. Highlight `NOT WATERTIGHT (4 open edges)`, `volumeReliable = false`, `wallThickness unavailable`, single-line `"Not measured:"` notes, and the `DFAM-SLA-ESCAPE-HOLE-UNVERIFIED` (`Not retrieved`) rule row.
- **Narration (42 words):**
  > "Honesty matters when geometry is broken or data is missing. On an open-top box with four open edges, volume and wall thickness fail closed so no false quote is issued. Unretrieved rules like SLA drainage holes stay empty with zero guessed numbers."

---

### Scene 5 [1:29 – 1:44] (15.3 s) — Two Workshop Origins, Validation & Live Audit
- **Screen:** Briefly show Synthetic Additive Workshop (`250 mm` envelope) and Synthetic Precision Workshop (`180 mm` fine-feature envelope), then a clean verified facts screen: `71/71` automated tests, `100,000`-triangle cylinder in `556 ms` median (`VALIDATION.md`), `21/24` live audit passes across 3 runs with `0/24` rule-status contradictions and `0/24` ungrounded numbers (`docs/live-audit-2026-12-10.md`), JSON Workshop Desk Kit, MIT license, and Cloudflare Pages URLs.
- **Narration (38 words):**
  > "Both workshops are built from JSON with our Desk Kit. Everything is backed by seventy-one automated tests, analytical geometry validation, and twenty-one out of twenty-four live audit passes with zero fabricated numbers. All three static sites are live today. Thank you."
