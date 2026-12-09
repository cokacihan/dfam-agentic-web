import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");

const DESIGN_STUDIO_REQUIRED_IDS = [
  "main-content",
  "hero",
  "how-it-works",
  "workspace",
  "nav-analyze-btn",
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
  "rules-section",
  "rules-details",
  "design-rules-body",
  "assistant",
  "assistant-status",
  "agent-app",
];

const WORKSHOP_REQUIRED_IDS = [
  "main-content",
  "hero",
  "how-it-works",
  "workspace",
  "nav-evaluate-btn",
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
  "rules-section",
  "rules-details",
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

test("Phase 10: All required DOM IDs, Cupertino sections, 4-card Bento, collapsible 4-col DfAM table, dark agent band, and footers exist on every site", async () => {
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
    assert.ok(/<header class="global-nav-bar">/.test(html), `${site} missing sticky global nav bar`);
    assert.ok(/<section id="assistant" class="band band-dark/.test(html), `${site} missing high-contrast dark agent band`);
    assert.ok(/<footer class="site-footer">/.test(html), `${site} missing semantic footer`);
    assert.ok(html.includes("MIT License"), `${site} footer missing MIT License note`);
    assert.ok(html.includes('href="#how-it-works"'), `${site} footer missing #how-it-works link`);

    const bentoMatches = html.match(/class="bento-card /g) || [];
    assert.equal(bentoMatches.length, 4, `${site} must provide 4-card asymmetric Bento grid`);

    const chipMatches = html.match(/class="prompt-chip" data-prompt="/g) || [];
    assert.equal(chipMatches.length, 3, `${site} must provide exactly 3 initial "Try asking" prompt chips`);

    // 4-column DfAM table inside collapsible Details
    const rulesTableMatch = html.match(/<table class="data-table rules-table">[\s\S]*?<thead>([\s\S]*?)<\/thead>/);
    assert.ok(rulesTableMatch, `${site} missing .rules-table`);
    const rulesCols = rulesTableMatch[1].match(/<th scope="col">/g) || [];
    assert.equal(rulesCols.length, 4, `${site} DfAM rules table must have exactly 4 columns (Rule/Limit/Evidence/Source)`);
  }

  // configure_deployment.mjs exact anchor pattern preservation
  const studioHtml = await readFile(path.join(ROOT, "sites/design-studio/index.html"), "utf8");
  assert.match(studioHtml, /<a\s+id="workshop-link"\s+href="[^"]+"/);
  assert.match(studioHtml, /<a\s+id="precision-workshop-link"\s+href="[^"]+"/);
});

test("Phase 10: Shared Cupertino tokens.css is byte-identical across all three sites with zero external assets or gradients", async () => {
  const studioTokens = await readFile(path.join(ROOT, "sites/design-studio/tokens.css"), "utf8");
  const printTokens = await readFile(path.join(ROOT, "sites/print-workshop/tokens.css"), "utf8");
  const precisionTokens = await readFile(path.join(ROOT, "sites/precision-workshop/tokens.css"), "utf8");

  assert.equal(printTokens, studioTokens, "print-workshop/tokens.css must match design-studio/tokens.css byte-for-byte");
  assert.equal(precisionTokens, studioTokens, "precision-workshop/tokens.css must match design-studio/tokens.css byte-for-byte");

  assert.ok(studioTokens.includes("@media (prefers-color-scheme: dark)"));
  assert.ok(studioTokens.includes("@media (prefers-reduced-motion: reduce)"));
  assert.ok(studioTokens.includes("--color-accent: #0071e3;"), "tokens.css must use unified Apple Blue #0071e3");
  assert.ok(studioTokens.includes("--radius-pill: 980px;"), "tokens.css must define 980px Apple pill radius");
  assert.ok(studioTokens.includes("--section-space: 120px;"), "tokens.css must define 120px desktop section spacing");

  for (const site of ["design-studio", "print-workshop", "precision-workshop"]) {
    const html = await readFile(path.join(ROOT, "sites", site, "index.html"), "utf8");
    const css = await readFile(path.join(ROOT, "sites", site, "styles.css"), "utf8");

    // No external CDNs, Unsplash, fonts, or remote assets
    for (const src of [studioTokens, css, html]) {
      assert.doesNotMatch(src, /fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|unsplash\.com/i);
    }
    assert.doesNotMatch(css, /@import\s+url\(|url\(\s*['"]?https?:/i, `${site}/styles.css must not load remote URLs`);
    assert.doesNotMatch(css, /linear-gradient|radial-gradient/i, `${site}/styles.css must avoid AI-cliche gradients`);

    // Cupertino sticky 48px nav frosted blur + table header fix + centered equal-weight consent card
    assert.match(css, /\.global-nav-bar\s*\{[^}]*position:\s*sticky[^}]*backdrop-filter:\s*saturate\(180%\)\s*blur\(20px\)/s);
    assert.match(css, /\.data-table\s+th\s*\{[^}]*white-space:\s*nowrap/s, `${site} table headers must prevent mid-word breaks`);
    assert.match(css, /\.data-table\s+th\s*\{[^}]*overflow-wrap:\s*normal/s, `${site} table headers must set overflow-wrap: normal`);
    assert.match(css, /#agent-app\s+\.ns-consent\s*\{[^}]*align-self:\s*center/s, `${site} consent card must be centered`);
  }

  // Removed hardcoded localhost fallbacks in design-studio/script.js
  const studioScript = await readFile(path.join(ROOT, "sites/design-studio/script.js"), "utf8");
  assert.doesNotMatch(studioScript, /http:\/\/localhost:8081|http:\/\/\[::1\]:8083/, "design-studio/script.js must not contain hardcoded localhost fallback hrefs");
});

test("Phase 10: Declared Cupertino light, dark, and black-band palette pairs satisfy WCAG AA contrast", async () => {
  const tokensCss = await readFile(path.join(ROOT, "sites/design-studio/tokens.css"), "utf8");
  const { light: tokensLight, dark: tokensDark } = splitLightDarkBlocks(tokensCss);

  // Light mode normal-text (>= 4.5:1) and large-display (>= 3.0:1) checks
  const lightBg = extractCssVar(tokensLight, "--color-bg");
  const lightAlt = extractCssVar(tokensLight, "--color-bg-alt");
  const lightInk = extractCssVar(tokensLight, "--color-ink");
  const lightSec = extractCssVar(tokensLight, "--color-ink-secondary");
  const lightDisplayMuted = extractCssVar(tokensLight, "--color-ink-display-muted");
  const accent = extractCssVar(tokensLight, "--color-accent");
  const accentOnSolid = extractCssVar(tokensLight, "--color-accent-on-solid");
  const accentLink = extractCssVar(tokensLight, "--color-accent-link");
  const errBg = extractCssVar(tokensLight, "--color-error-bg");
  const errInk = extractCssVar(tokensLight, "--color-error-ink");

  assert.ok(contrastRatio(lightInk, lightBg) >= 4.5);
  assert.ok(contrastRatio(lightInk, lightAlt) >= 4.5);
  assert.ok(contrastRatio(lightSec, lightBg) >= 4.5);
  assert.ok(contrastRatio(lightSec, lightAlt) >= 4.5);
  assert.ok(contrastRatio(lightDisplayMuted, lightBg) >= 3.0, "Apple #86868b display muted must pass WCAG AA large text (>= 3.0:1)");
  assert.ok(contrastRatio(lightDisplayMuted, lightAlt) >= 3.0, "Apple #86868b display muted on #f5f5f7 must pass WCAG AA large text (>= 3.0:1)");
  assert.ok(contrastRatio(accentOnSolid, accent) >= 4.5, "White text on Apple Blue #0071e3 must pass AA (>= 4.5:1)");
  assert.ok(contrastRatio(accentLink, lightBg) >= 4.5);
  assert.ok(contrastRatio(accentLink, lightAlt) >= 4.5);
  assert.ok(contrastRatio(errInk, errBg) >= 4.5);

  // Always-dark contrast band (#000000 / #161617)
  const darkBg = extractCssVar(tokensLight, "--color-dark-bg");
  const darkSurface = extractCssVar(tokensLight, "--color-dark-surface");
  const darkInk = extractCssVar(tokensLight, "--color-dark-ink");
  const darkSec = extractCssVar(tokensLight, "--color-dark-ink-secondary");
  const darkLink = extractCssVar(tokensLight, "--color-dark-accent-link");

  assert.ok(contrastRatio(darkInk, darkBg) >= 4.5);
  assert.ok(contrastRatio(darkInk, darkSurface) >= 4.5);
  assert.ok(contrastRatio(darkSec, darkBg) >= 4.5);
  assert.ok(contrastRatio(darkSec, darkSurface) >= 4.5);
  assert.ok(contrastRatio(darkLink, darkBg) >= 4.5);
  assert.ok(contrastRatio(darkLink, darkSurface) >= 4.5);

  // Dark mode media query tokens
  const dmBg = extractCssVar(tokensDark, "--color-bg");
  const dmSurface = extractCssVar(tokensDark, "--color-surface");
  const dmInk = extractCssVar(tokensDark, "--color-ink");
  const dmSec = extractCssVar(tokensDark, "--color-ink-secondary");
  const dmLink = extractCssVar(tokensDark, "--color-accent-link");
  const dmErrBg = extractCssVar(tokensDark, "--color-error-bg");
  const dmErrInk = extractCssVar(tokensDark, "--color-error-ink");

  assert.ok(contrastRatio(dmInk, dmBg) >= 4.5);
  assert.ok(contrastRatio(dmInk, dmSurface) >= 4.5);
  assert.ok(contrastRatio(dmSec, dmSurface) >= 4.5);
  assert.ok(contrastRatio(dmLink, dmSurface) >= 4.5);
  assert.ok(contrastRatio(dmErrInk, dmErrBg) >= 4.5);
});
