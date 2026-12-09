import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { buildDeployDist } from "../scripts/build_deploy.mjs";
import { validateDeploymentConfig } from "../scripts/configure_deployment.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const VENDOR_RUNTIME = path.join(ROOT, "vendor/agentic-web/skills/agentify-website/runtime");

async function hashDirFiles(dir, prefix = "") {
  const entries = await readdir(dir, { withFileTypes: true });
  const map = new Map();
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of await hashDirFiles(full, rel)) map.set(k, v);
    } else if (entry.isFile()) {
      map.set(rel, createHash("sha256").update(await readFile(full)).digest("hex"));
    }
  }
  return map;
}

test("Phase 4 Step 4: build_deploy fails closed on placeholder template and builds clean dist/<site>/ bundles without modifying sites/", async () => {
  const gitignore = await readFile(path.join(ROOT, ".gitignore"), "utf8");
  assert.match(gitignore, /^\/dist\/$/m);

  const tmpRoot = await mkdtemp(path.join(ROOT, "tests", ".tmp-deploy-dist-"));
  const outDir = path.join(tmpRoot, "dist");

  try {
    // 1. Fail closed on placeholder production template before creating outDir
    await assert.rejects(
      buildDeployDist({
        configPath: path.join(ROOT, "config/deployment.production.example.json"),
        outDir,
      }),
      /placeholder/i,
    );
    await assert.rejects(access(outDir));

    // 2. Build complete HTTPS production dist/ bundle
    const prodCfg = path.join(tmpRoot, "prod.json");
    await writeFile(prodCfg, JSON.stringify({
      schemaVersion: 1,
      environment: "production",
      designStudioUrl: "https://studio.example.net",
      printWorkshopUrl: "https://print.example.net",
      precisionWorkshopUrl: "https://precision.example.net",
    }), "utf8");

    const beforeTrackedManifest = await readFile(path.join(ROOT, "sites/design-studio/agent-manifest.json"), "utf8");
    const summary = await buildDeployDist({ configPath: prodCfg, outDir });
    const afterTrackedManifest = await readFile(path.join(ROOT, "sites/design-studio/agent-manifest.json"), "utf8");

    assert.equal(afterTrackedManifest, beforeTrackedManifest, "build_deploy must never mutate tracked sites/");
    assert.equal(summary.environment, "production");

    const officialRuntime = await hashDirFiles(VENDOR_RUNTIME);
    for (const site of ["design-studio", "print-workshop", "precision-workshop"]) {
      const siteDist = path.join(outDir, site);
      const entries = await readdir(siteDist);
      assert.ok(entries.includes("_headers"), `${site} dist missing _headers`);
      assert.ok(entries.includes("index.html"), `${site} dist missing index.html`);
      assert.ok(entries.includes("agent-manifest.json"), `${site} dist missing agent-manifest.json`);
      assert.ok(!entries.includes("tests"), `${site} dist must exclude tests/`);
      assert.ok(!entries.includes("vendor"), `${site} dist must exclude vendor/`);
      assert.ok(!entries.some((e) => e.endsWith(".hocon")), `${site} dist must exclude source *.hocon`);

      const distRuntime = await hashDirFiles(path.join(siteDist, "runtime"));
      assert.deepEqual(distRuntime, officialRuntime, `runtime/ SHA-256 drifted in dist/${site}`);
    }

    const studioManifest = JSON.parse(await readFile(path.join(outDir, "design-studio/agent-manifest.json"), "utf8"));
    assert.deepEqual(studioManifest.allowed_peers, ["https://print.example.net", "https://precision.example.net"]);

    const printBridge = await readFile(path.join(outDir, "print-workshop/bridge/bridge-actions.js"), "utf8");
    assert.match(printBridge, /"https:\/\/studio\.example\.net"/);
    assert.doesNotMatch(printBridge, /127\.0\.0\.1:8080/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("Phase 4 addendum: config/deployment.production.json validates and builds dist/ bundles for Cloudflare Pages origins", async () => {
  const prodConfigPath = path.join(ROOT, "config/deployment.production.json");
  const rawCfg = JSON.parse(await readFile(prodConfigPath, "utf8"));
  const validated = validateDeploymentConfig(rawCfg);

  assert.equal(validated.environment, "production");
  assert.equal(validated.sites.designStudioUrl.origin, "https://dfam-design-studio.pages.dev");
  assert.equal(validated.sites.printWorkshopUrl.origin, "https://dfam-print-workshop.pages.dev");
  assert.equal(validated.sites.precisionWorkshopUrl.origin, "https://dfam-precision-workshop.pages.dev");

  const tmpRoot = await mkdtemp(path.join(ROOT, "tests", ".tmp-deploy-pages-"));
  const outDir = path.join(tmpRoot, "dist");

  try {
    const summary = await buildDeployDist({ configPath: prodConfigPath, outDir });
    assert.equal(summary.environment, "production");
    assert.equal(summary.checks.length, 3);
    for (const check of summary.checks) {
      assert.equal(check.status, 0, `build_network --check failed for ${check.site}`);
      assert.match(check.stdout, /OK: these files are up to date/i);
    }

    const studioManifest = JSON.parse(await readFile(path.join(outDir, "design-studio/agent-manifest.json"), "utf8"));
    assert.deepEqual(studioManifest.allowed_peers, [
      "https://dfam-print-workshop.pages.dev",
      "https://dfam-precision-workshop.pages.dev",
    ]);

    const studioNet = JSON.parse(
      await readFile(path.join(outDir, "design-studio/design_studio_assistant.network.json"), "utf8"),
    );
    assert.deepEqual(studioNet.link_labels, {
      "https://dfam-print-workshop.pages.dev/print_workshop_assistant": "Synthetic Additive Workshop",
      "https://dfam-precision-workshop.pages.dev/precision_workshop_assistant": "Synthetic Precision Workshop",
    });
    const frontTools = studioNet.tools.find((t) => t.name === "design_studio_assistant")?.tools;
    assert.deepEqual(frontTools, [
      "https://dfam-print-workshop.pages.dev/print_workshop_assistant",
      "https://dfam-precision-workshop.pages.dev/precision_workshop_assistant",
    ]);

    assert.deepEqual(
      JSON.parse(await readFile(path.join(outDir, "design-studio/links.json"), "utf8")),
      { version: 1, networks: { design_studio_assistant: {} } },
    );
    assert.deepEqual(
      JSON.parse(await readFile(path.join(outDir, "print-workshop/links.json"), "utf8")),
      { version: 1, networks: { print_workshop_assistant: {} } },
    );
    assert.deepEqual(
      JSON.parse(await readFile(path.join(outDir, "precision-workshop/links.json"), "utf8")),
      { version: 1, networks: { precision_workshop_assistant: {} } },
    );

    for (const ws of ["print-workshop", "precision-workshop"]) {
      const bridgeSrc = await readFile(path.join(outDir, ws, "bridge/bridge-actions.js"), "utf8");
      assert.match(bridgeSrc, /static CALLERS = \[\s*"https:\/\/dfam-design-studio\.pages\.dev"\s*\];/);
    }

    const printCfg = JSON.parse(await readFile(path.join(outDir, "print-workshop/workshop-config.json"), "utf8"));
    const precisionCfg = JSON.parse(await readFile(path.join(outDir, "precision-workshop/workshop-config.json"), "utf8"));
    assert.equal(printCfg.workshopUrl, "https://dfam-print-workshop.pages.dev/");
    assert.equal(precisionCfg.workshopUrl, "https://dfam-precision-workshop.pages.dev/");

    const partnersJson = JSON.parse(await readFile(path.join(outDir, "design-studio/partner-workshops.json"), "utf8"));
    assert.deepEqual(
      partnersJson.workshops.map((w) => [w.id, w.siteUrl, w.networkUrl]),
      [
        [
          "print-workshop",
          "https://dfam-print-workshop.pages.dev/",
          "https://dfam-print-workshop.pages.dev/print_workshop_assistant",
        ],
        [
          "precision-workshop",
          "https://dfam-precision-workshop.pages.dev/",
          "https://dfam-precision-workshop.pages.dev/precision_workshop_assistant",
        ],
      ],
    );

    const studioHtml = await readFile(path.join(outDir, "design-studio/index.html"), "utf8");
    assert.match(studioHtml, /id="workshop-link" href="https:\/\/dfam-print-workshop\.pages\.dev\/"/);
    assert.match(studioHtml, /id="precision-workshop-link" href="https:\/\/dfam-precision-workshop\.pages\.dev\/"/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
