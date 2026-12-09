import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { generateWorkshopSite } from "../tools/desk-kit/generate_workshop.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const VENDOR_RUNTIME = path.join(ROOT, "vendor/agentic-web/skills/agentify-website/runtime");
const BUILD_SCRIPT = path.join(ROOT, "vendor/agentic-web/skills/agentify-website/scripts/build_network.mjs");

async function hashDirFiles(dir, prefix = "") {
  const entries = await readdir(dir, { withFileTypes: true });
  const map = new Map();
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = await hashDirFiles(full, rel);
      for (const [k, v] of sub) map.set(k, v);
    } else if (entry.isFile()) {
      const bytes = await readFile(full);
      map.set(rel, createHash("sha256").update(bytes).digest("hex"));
    }
  }
  return map;
}

test("Stage 4: runtime/ folder in all three sites is byte-identical (SHA-256) to pinned official skill runtime", async () => {
  const official = await hashDirFiles(VENDOR_RUNTIME);
  assert.equal(official.size, 38, "Expected 38 files in pinned runtime/");
  for (const site of ["design-studio", "print-workshop", "precision-workshop"]) {
    const siteRuntime = await hashDirFiles(path.join(ROOT, "sites", site, "runtime"));
    assert.deepEqual(siteRuntime, official, `runtime/ drifted in sites/${site}`);
  }
});

test("Stage 4: All three sites pass build_network.mjs --check with zero warnings", async () => {
  const targets = [
    ["sites/design-studio/design_studio_assistant.hocon", "sites/design-studio/agent-manifest.json"],
    ["sites/print-workshop/print_workshop_assistant.hocon", "sites/print-workshop/agent-manifest.json"],
    ["sites/precision-workshop/precision_workshop_assistant.hocon", "sites/precision-workshop/agent-manifest.json"],
  ];
  for (const [hocon, manifest] of targets) {
    const res = spawnSync(
      process.execPath,
      [BUILD_SCRIPT, path.join(ROOT, hocon), "--manifest", path.join(ROOT, manifest), "--check"],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(res.status, 0, `${hocon} --check failed:\n${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stdout + res.stderr, /WARNING:/i, `${hocon} emitted a warning`);
  }
});

test("Stage 4: Desk Kit generates a valid third workshop from custom JSON config and rejects unknown rule IDs", async () => {
  const tmpDir = await mkdtemp(path.join(ROOT, "tests", ".tmp-deskkit-"));
  try {
    const customCfgPath = path.join(tmpDir, "rapid-workshop.json");
    const outDir = path.join(tmpDir, "out-rapid-workshop");
    await writeFile(customCfgPath, JSON.stringify({
      schemaVersion: 1,
      workshopId: "rapid-polymer-cell",
      networkName: "rapid_workshop_assistant",
      frontMan: "rapid_workshop_assistant",
      syntheticProfileId: "SYNTHETIC_RAPID_150",
      siteTitle: "Synthetic Rapid Prototype Desk",
      brand: "Synthetic Rapid Prototype Desk Assistant",
      eyebrow: "Open Agentic Web — Generated Peer Desk",
      themePrimary: "#6d28d9",
      headerBg: "#1e1b4b",
      eyebrowColor: "#ddd6fe",
      workshopUrl: "http://127.0.0.1:8095/",
      syntheticDisclaimer: "Deterministic synthetic rapid demo estimates only.",
      envelopeLimitMm: { x: 150, y: 150, z: 150 },
      minAxisMm: 2,
      maxInputMm: 5000,
      maxOverhangMm2: 50000000,
      maxQuantity: 100,
      volumeBoundToleranceCm3: 0.05,
      minWallRuleId: "DFAM-FFF-WALL-CONTOUR",
      overhangRuleId: "DFAM-FFF-OVERHANG-45",
      referencedRuleIds: ["DFAM-FFF-WALL-CONTOUR", "DFAM-FFF-OVERHANG-45"],
      materials: [
        {
          id: "synthetic_fast_pla_demo",
          name: "Synthetic Rapid Polymer (Demo)",
          setupCents: 450,
          rateCentsPerCm3: 18,
          heightRateCentsPerMm: 3,
          overhangRateCentsPerCm2: 5,
          supportRateCentsPerCm3: 6,
          baseLeadDays: 1,
        },
      ],
      notMeasuredNotes: {
        envelopeFit: "Not measured: Clamp zones not modeled.",
        volumeAndOrientation: "Not measured: Infill not modeled.",
        quote: "Not measured: Shipping and real machine parameters excluded.",
      },
    }, null, 2), "utf8");

    const generated = await generateWorkshopSite({ configPath: customCfgPath, outDir });
    assert.equal(generated.networkName, "rapid_workshop_assistant");

    const testRun = spawnSync(
      process.execPath,
      ["--test", path.join(outDir, "tests/agentified.test.mjs")],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(testRun.status, 0, `Generated workshop test failed:\n${testRun.stdout}\n${testRun.stderr}`);

    // Fail-closed check: unknown rule ID must throw before generating
    const badCfgPath = path.join(tmpDir, "bad-workshop.json");
    const badCfg = JSON.parse(await readFile(customCfgPath, "utf8"));
    badCfg.minWallRuleId = "DFAM-DOES-NOT-EXIST";
    await writeFile(badCfgPath, JSON.stringify(badCfg), "utf8");
    await assert.rejects(
      generateWorkshopSite({ configPath: badCfgPath, outDir: path.join(tmpDir, "bad-out") }),
      /unknown DfAM rule/,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
