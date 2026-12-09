import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");

test("Stage 7: All three sites satisfy keyboard, semantic table/ARIA, 375px CSS, and security policy checks", async () => {
  for (const site of ["design-studio", "print-workshop", "precision-workshop"]) {
    const siteDir = path.join(ROOT, "sites", site);
    const html = await readFile(path.join(siteDir, "index.html"), "utf8");
    const css = await readFile(path.join(siteDir, "styles.css"), "utf8");
    const manifest = JSON.parse(await readFile(path.join(siteDir, "agent-manifest.json"), "utf8"));
    const headers = await readFile(path.join(siteDir, "_headers"), "utf8");

    // 1. Official spec discipline: no <link rel="agent-manifest">, mock: false, empty linking.imports
    assert.ok(!html.includes('rel="agent-manifest"'), `${site} must not include <link rel="agent-manifest">`);
    assert.equal(manifest.llm_router.mock, false, `${site} must keep llm_router.mock=false`);
    assert.equal(manifest.deployment.browser_mock, false, `${site} must keep deployment.browser_mock=false`);
    assert.deepEqual(manifest.linking.imports, [], `${site} must keep linking.imports empty (no link_slots)`);
    assert.equal(manifest.peer_policy.mode, "closed");

    // 2. Skip link, main landmark, table region & th scope, honest keyless note
    assert.ok(html.includes('class="skip-link" href="#main-content"'), `${site} missing skip-link`);
    assert.ok(html.includes('<main id="main-content"'), `${site} missing #main-content`);
    assert.ok(html.includes('scope="col"'), `${site} missing <th scope="col">`);
    assert.ok(html.includes('class="table-wrap" role="region" tabindex="0"'), `${site} missing scrollable table region`);
    assert.ok(/no scripted or fake agent replies/i.test(html), `${site} missing honest keyless BYOK note`);

    // 3. Keyboard focus-visible and <=480px (375px narrow viewport) rules
    assert.ok(css.includes(":focus-visible"), `${site} styles.css missing :focus-visible`);
    assert.ok(css.includes("@media (max-width: 480px)"), `${site} styles.css missing narrow-screen 480px query`);
    assert.ok(css.includes("grid-template-columns: 1fr"), `${site} missing single-column mobile fallback`);
    assert.ok(css.includes("overflow-wrap: anywhere"), `${site} missing overflow-wrap for long DOIs/URLs`);

    // 4. Static headers file covers sandbox-worker CSP and manifest CORS
    assert.ok(headers.includes("/agent-manifest.json"));
    assert.ok(headers.includes("/runtime/sandbox-worker.js"));
  }

  // Design Studio 3D viewer supports keyboard orbit/zoom/reset
  const viewerSrc = await readFile(path.join(ROOT, "sites/design-studio/js/stl-viewer.js"), "utf8");
  assert.ok(viewerSrc.includes('canvas.tabIndex = 0'));
  assert.ok(viewerSrc.includes('ArrowLeft'));
  const deskKitDoc = await readFile(path.join(ROOT, "docs/DESK_KIT.md"), "utf8");
  assert.match(deskKitDoc, /github\.io/i);
  assert.match(deskKitDoc, /not separate origins/i);
  assert.match(deskKitDoc, /check_partner\.mjs/);

  const svg = await readFile(path.join(ROOT, "docs/images/architecture-one-page.svg"), "utf8");
  assert.ok(svg.trim().startsWith("<svg") && svg.trim().endsWith("</svg>"), "Invalid architecture-one-page.svg");

  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const shot of [
    "docs/images/design-studio.png",
    "docs/images/design-studio-consent-card.png",
    "docs/images/print-workshop.png",
    "docs/images/precision-workshop.png",
  ]) {
    const buf = await readFile(path.join(ROOT, shot));
    assert.ok(buf.byteLength > 10_000, `${shot} appears unexpectedly small (${buf.byteLength} bytes)`);
    assert.deepEqual(buf.subarray(0, 8), pngMagic, `${shot} missing valid 8-byte PNG header`);
  }
});

test("Stage 7: All required English engineering & release documents exist with zero placeholders outside templates", async () => {
  for (const rel of [
    "VALIDATION.md",
    "README.md",
    "docs/ARCHITECTURE.md",
    "docs/DECISIONS.md",
    "docs/DESK_KIT.md",
    "docs/THREAT_MODEL.md",
    "docs/LIMITATIONS.md",
    "docs/RULE_SOURCE_VERIFICATION.md",
    "docs/DEVPOST_DRAFT.md",
    "docs/DEMO_VIDEO_SCRIPT.md",
    "docs/AGENTIC_WEBSITES_PR_ENTRY.md",
    "config/deployment.local.json",
    "config/deployment.production.example.json",
  ]) {
    const content = await readFile(path.join(ROOT, rel), "utf8");
    assert.ok(content.trim().length > 100 || rel.endsWith(".json"), `${rel} appears empty`);
    assert.ok(!/\bTODO\b/.test(content), `${rel} contains unresolved TODO`);
    assert.doesNotMatch(content, /\b17 (?:literature-)?verified\b/i, `${rel} contains stale "17 verified" wording`);
  }
  const deskKitDoc = await readFile(path.join(ROOT, "docs/DESK_KIT.md"), "utf8");
  assert.match(deskKitDoc, /github\.io/i);
  assert.match(deskKitDoc, /not separate origins/i);
  assert.match(deskKitDoc, /check_partner\.mjs/);

  const svg = await readFile(path.join(ROOT, "docs/images/architecture-one-page.svg"), "utf8");
  assert.ok(svg.trim().startsWith("<svg") && svg.trim().endsWith("</svg>"), "Invalid architecture-one-page.svg");

  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const shot of [
    "docs/images/design-studio.png",
    "docs/images/design-studio-consent-card.png",
    "docs/images/print-workshop.png",
    "docs/images/precision-workshop.png",
  ]) {
    const buf = await readFile(path.join(ROOT, shot));
    assert.ok(buf.byteLength > 10_000, `${shot} appears unexpectedly small (${buf.byteLength} bytes)`);
    assert.deepEqual(buf.subarray(0, 8), pngMagic, `${shot} missing valid 8-byte PNG header`);
  }
});
