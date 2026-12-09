import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { applyDeploymentConfig, validateDeploymentConfig } from "../scripts/configure_deployment.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

test("Stage 7: configure_deployment fails closed on placeholder example, non-HTTPS prod, loopback prod, and duplicate origins", async () => {
  const exampleCfg = JSON.parse(await readFile(path.join(ROOT, "config/deployment.production.example.json"), "utf8"));
  assert.throws(() => validateDeploymentConfig(exampleCfg), /placeholder/);

  assert.throws(
    () => validateDeploymentConfig({
      environment: "production",
      designStudioUrl: "http://studio-preview.netlify.app",
      printWorkshopUrl: "https://ws1-preview.netlify.app",
      precisionWorkshopUrl: "https://ws2-preview.netlify.app",
    }),
    /requires https/,
  );

  assert.throws(
    () => validateDeploymentConfig({
      environment: "production",
      designStudioUrl: "https://127.0.0.1:8080",
      printWorkshopUrl: "https://ws1-preview.netlify.app",
      precisionWorkshopUrl: "https://ws2-preview.netlify.app",
    }),
    /loopback/,
  );

  assert.throws(
    () => validateDeploymentConfig({
      environment: "production",
      designStudioUrl: "https://shared-origin.netlify.app/studio",
      printWorkshopUrl: "https://shared-origin.netlify.app/ws1",
      precisionWorkshopUrl: "https://ws2-preview.netlify.app",
    }),
    /duplicate origin/,
  );

  // Local dev config validates cleanly
  const localCfg = JSON.parse(await readFile(path.join(ROOT, "config/deployment.local.json"), "utf8"));
  const parsedLocal = validateDeploymentConfig(localCfg);
  assert.equal(parsedLocal.environment, "local");
  assert.equal(parsedLocal.sites.precisionWorkshopUrl.origin, "http://[::1]:8083");
});

test("Stage 7: configure_deployment rewrites temp production HTTPS bundle across all 3 sites and passes build_network --check", async () => {
  const tmpDir = await mkdtemp(path.join(ROOT, "tests", ".tmp-deploy-"));
  try {
    const tmpSites = path.join(tmpDir, "sites");
    await cp(path.join(ROOT, "sites"), tmpSites, { recursive: true });
    const prodCfgPath = path.join(tmpDir, "deployment.prod.json");
    await writeFile(prodCfgPath, JSON.stringify({
      schemaVersion: 1,
      environment: "production",
      designStudioUrl: "https://studio-preview.netlify.app",
      printWorkshopUrl: "https://workshop-a-preview.netlify.app",
      precisionWorkshopUrl: "https://workshop-b-preview.netlify.app",
    }, null, 2), "utf8");

    const res = await applyDeploymentConfig({ configPath: prodCfgPath, sitesDir: tmpSites });
    assert.equal(res.environment, "production");

    const studioManifest = JSON.parse(await readFile(path.join(tmpSites, "design-studio/agent-manifest.json"), "utf8"));
    assert.deepEqual(studioManifest.allowed_peers, [
      "https://workshop-a-preview.netlify.app",
      "https://workshop-b-preview.netlify.app",
    ]);

    const studioNet = JSON.parse(await readFile(path.join(tmpSites, "design-studio/design_studio_assistant.network.json"), "utf8"));
    const frontTools = studioNet.tools.find((t) => t.name === "design_studio_assistant").tools;
    assert.deepEqual(frontTools, [
      "https://workshop-a-preview.netlify.app/print_workshop_assistant",
      "https://workshop-b-preview.netlify.app/precision_workshop_assistant",
    ]);

    const wsBridge = await readFile(path.join(tmpSites, "precision-workshop/bridge/bridge-actions.js"), "utf8");
    assert.ok(wsBridge.includes('"https://studio-preview.netlify.app"'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
