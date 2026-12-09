import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");

const DESIGN_STUDIO_REQUIRED_IDS = [
  "main-content",
  "how-it-works",
  "workspace",
  "hero-analyze-btn",
  "sample-select",
  "load-sample-btn",
  "unit-select",
  "orientation-select",
  "slice-step-select",
  "stl-file-input",
  "ascii-form",
  "ascii-name-input",
  "ascii-stl-input",
  "inspect-ascii-btn",
  "worker-status",
  "stl-error",
  "part-name",
  "part-source",
  "stl-format",
  "triangle-count",
  "note-mesh",
  "selected-unit-label",
  "unit-bounds-size",
  "bbox-min",
  "bbox-max",
  "bbox-size",
  "note-bounds",
  "watertight-status",
  "watertight-edges",
  "note-watertight",
  "volume-status",
  "volume-signed",
  "volume-reason",
  "note-volume",
  "wall-thickness-status",
  "wall-thickness-meta",
  "wall-thickness-error-bound",
  "note-wall-thickness",
  "selected-orientation-summary",
  "overhang-area",
  "base-contact-area",
  "support-volume",
  "layer-count-summary",
  "note-overhang",
  "note-support-volume",
  "note-layer-count",
  "partner-info",
  "workshop-link",
  "precision-workshop-link",
  "viewer-canvas-wrap",
  "viewer-status",
  "reset-view-btn",
  "viewer-license",
  "note-preview",
  "orientation-table-body",
  "note-orientations",
  "design-rules-body",
  "assistant",
  "assistant-status",
  "agent-app",
];

const WORKSHOP_REQUIRED_IDS = [
  "main-content",
  "how-it-works",
  "workspace",
  "hero-evaluate-btn",
  "synthetic-disclaimer",
  "envelope-summary",
  "materials-list",
  "quote-form",
  "dim-x",
  "dim-y",
  "dim-z",
  "volume-cm3",
  "overhang-mm2",
  "orientation-select",
  "material-select",
  "quantity-input",
  "volume-reliable",
  "evaluate-btn",
  "quote-error",
  "quote-result",
  "result-status",
  "result-dimensions",
  "result-clearance",
  "note-envelope",
  "result-orientation",
  "result-true-volume",
  "result-overhang",
  "note-volume-orient",
  "result-quote",
  "result-breakdown",
  "result-rule-check",
  "result-label",
  "note-quote",
  "result-issues",
  "design-rules-body",
  "assistant",
  "assistant-status",
  "agent-app",
];

function hexToRgb(hex) {
  const clean = hex.replace(/^#/, "").trim();
  assert.equal(clean.length, 6, `Expected 6-digit hex color, got "${hex}"`);
  return [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) =>
    (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssVar(cssBlock, varName) {
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = cssBlock.match(new RegExp(`${escaped}\\s*:\\s*(#[0-9a-fA-F]{6})\\s*;`));
  assert.ok(m, `Missing hex token ${varName}`);
  return m[1];
}

function splitLightDarkBlocks(css) {
  const darkIdx = css.indexOf("@media (prefers-color-scheme: dark)");
  assert.ok(darkIdx !== -1, "Missing @media (prefers-color-scheme: dark) block");
  return {
    light: css.slice(0, darkIdx),
    dark: css.slice(darkIdx),
  };
}

test("Phase 9: All required DOM IDs, prompt chips, badges, 3-step flow, and footers exist on every site", async () => {
  const checks = [
    ["design-studio", DESIGN_STUDIO_REQUIRED_IDS],
    ["print-workshop", WORKSHOP_REQUIRED_IDS],
    ["precision-workshop", WORKSHOP_REQUIRED_IDS],
  ];

  for (const [site, ids] of checks) {
    const html = await readFile(path.join(ROOT, "sites", site, "index.html"), "utf8");
    for (const id of ids) {
      const pattern = new RegExp(`id="${id}"`);
      assert.ok(pattern.test(html), `${site}/index.html is missing required id="${id}"`);
    }

    assert.ok(html.includes('<link rel="stylesheet" href="tokens.css">'), `${site} must link tokens.css`);
    assert.ok(html.includes("SYNTHETIC DEMO"), `${site} must display visible SYNTHETIC DEMO badge`);
    assert.ok(/<footer class="site-footer">/.test(html), `${site} missing semantic footer`);
    assert.ok(html.includes("MIT License"), `${site} footer missing MIT License note`);
    assert.ok(html.includes('href="#how-it-works"'), `${site} footer missing #how-it-works link`);

    const chipMatches = html.match(/class="prompt-chip" data-prompt="/g) || [];
    assert.equal(chipMatches.length, 3, `${site} must provide exactly 3 initial "Try" prompt chips`);

    const stepMatches = html.match(/class="flow-step"/g) || [];
    assert.equal(stepMatches.length, 3, `${site} must provide 3-step workflow`);
  }

  // configure_deployment.mjs exact anchor pattern preservation
  const studioHtml = await readFile(path.join(ROOT, "sites/design-studio/index.html"), "utf8");
  assert.match(studioHtml, /<a\s+id="workshop-link"\s+href="[^"]+"/);
  assert.match(studioHtml, /<a\s+id="precision-workshop-link"\s+href="[^"]+"/);
});

test("Phase 9: Shared tokens.css is byte-identical across all three sites with zero external CDNs or AI cliches", async () => {
  const studioTokens = await readFile(path.join(ROOT, "sites/design-studio/tokens.css"), "utf8");
  const printTokens = await readFile(path.join(ROOT, "sites/print-workshop/tokens.css"), "utf8");
  const precisionTokens = await readFile(path.join(ROOT, "sites/precision-workshop/tokens.css"), "utf8");

  assert.equal(printTokens, studioTokens, "print-workshop/tokens.css must match design-studio/tokens.css byte-for-byte");
  assert.equal(precisionTokens, studioTokens, "precision-workshop/tokens.css must match design-studio/tokens.css byte-for-byte");

  assert.ok(studioTokens.includes("@media (prefers-color-scheme: dark)"));
  assert.ok(studioTokens.includes("@media (prefers-reduced-motion: reduce)"));

  for (const site of ["design-studio", "print-workshop", "precision-workshop"]) {
    const html = await readFile(path.join(ROOT, "sites", site, "index.html"), "utf8");
    const css = await readFile(path.join(ROOT, "sites", site, "styles.css"), "utf8");

    // No external CDNs, fonts, or remote stylesheet/script/image assets
    for (const src of [studioTokens, css, html]) {
      assert.doesNotMatch(src, /fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com/i);
    }
    assert.doesNotMatch(css, /@import\s+url\(|url\(\s*['"]?https?:/i, `${site}/styles.css must not load remote URLs`);
    assert.doesNotMatch(css, /linear-gradient|radial-gradient|backdrop-filter/i, `${site}/styles.css must avoid gradients/glassmorphism`);

    // Table header word-break fix
    assert.match(css, /\.data-table\s+th\s*\{[^}]*white-space:\s*nowrap/s, `${site} table headers must prevent mid-word breaks`);
    assert.match(css, /\.data-table\s+th\s*\{[^}]*overflow-wrap:\s*normal/s, `${site} table headers must set overflow-wrap: normal`);
  }

  // Removed hardcoded localhost fallbacks in design-studio/script.js
  const studioScript = await readFile(path.join(ROOT, "sites/design-studio/script.js"), "utf8");
  assert.doesNotMatch(studioScript, /http:\/\/localhost:8081|http:\/\/\[::1\]:8083/, "design-studio/script.js must not contain hardcoded localhost fallback hrefs");
});

test("Phase 9: Declared light and dark palette pairs satisfy WCAG AA (>= 4.5:1) contrast", async () => {
  const tokensCss = await readFile(path.join(ROOT, "sites/design-studio/tokens.css"), "utf8");
  const { light: tokensLight, dark: tokensDark } = splitLightDarkBlocks(tokensCss);

  for (const [mode, block] of [["light", tokensLight], ["dark", tokensDark]]) {
    const bg = extractCssVar(block, "--color-bg");
    const surface = extractCssVar(block, "--color-surface");
    const ink = extractCssVar(block, "--color-ink");
    const inkSecondary = extractCssVar(block, "--color-ink-secondary");
    const inkMuted = extractCssVar(block, "--color-ink-muted");
    const errorBg = extractCssVar(block, "--color-error-bg");
    const errorInk = extractCssVar(block, "--color-error-ink");
    const warnBg = extractCssVar(block, "--color-warn-bg");
    const warnInk = extractCssVar(block, "--color-warn-ink");

    assert.ok(contrastRatio(ink, surface) >= 4.5, `${mode} ink on surface failed AA`);
    assert.ok(contrastRatio(ink, bg) >= 4.5, `${mode} ink on bg failed AA`);
    assert.ok(contrastRatio(inkSecondary, surface) >= 4.5, `${mode} secondary ink on surface failed AA`);
    assert.ok(contrastRatio(inkMuted, surface) >= 4.5, `${mode} muted ink on surface failed AA`);
    assert.ok(contrastRatio(inkMuted, bg) >= 4.5, `${mode} muted ink on bg failed AA`);
    assert.ok(contrastRatio(errorInk, errorBg) >= 4.5, `${mode} error ink on error bg failed AA`);
    assert.ok(contrastRatio(warnInk, warnBg) >= 4.5, `${mode} warn ink on warn bg failed AA`);
  }

  // Check each site's single accent on surface AND solid button ink contrast in both light & dark
  const lightSurface = extractCssVar(tokensLight, "--color-surface");
  const darkSurface = extractCssVar(tokensDark, "--color-surface");
  for (const site of ["design-studio", "print-workshop", "precision-workshop"]) {
    const css = await readFile(path.join(ROOT, "sites", site, "styles.css"), "utf8");
    const { light, dark } = splitLightDarkBlocks(css);
    for (const [mode, block, surface] of [["light", light, lightSurface], ["dark", dark, darkSurface]]) {
      const accent = extractCssVar(block, "--site-accent");
      const solid = extractCssVar(block, "--site-accent-solid");
      const onSolid = extractCssVar(block, "--site-accent-on-solid");
      const accentRatio = contrastRatio(accent, surface);
      const btnRatio = contrastRatio(onSolid, solid);
      assert.ok(accentRatio >= 4.5, `${site} (${mode}) accent ${accent} on ${surface} = ${accentRatio.toFixed(2)} < 4.5`);
      assert.ok(btnRatio >= 4.5, `${site} (${mode}) button ${onSolid} on ${solid} = ${btnRatio.toFixed(2)} < 4.5`);
    }
  }
});
