import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { buildDeployDist } from "../scripts/build_deploy.mjs";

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
