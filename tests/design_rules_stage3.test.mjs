import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { StubDocument } from "../sites/design-studio/tests/stub_document.mjs";
import { StubOption } from "../sites/design-studio/tests/stub_option.mjs";
import { ActionRegistry } from "../sites/design-studio/runtime/actions.js";

const ROOT = path.resolve(import.meta.dirname, "..");

test("Stage 3: data/dfam-design-rules.json has >=12 verified open-access rules, zero real machine params, and byte-identical site copies", async () => {
  const rootRaw = await readFile(path.join(ROOT, "data/dfam-design-rules.json"), "utf8");
  const studioRaw = await readFile(path.join(ROOT, "sites/design-studio/data/dfam-design-rules.json"), "utf8");
  const workshopRaw = await readFile(path.join(ROOT, "sites/print-workshop/data/dfam-design-rules.json"), "utf8");

  assert.equal(studioRaw, rootRaw);
  assert.equal(workshopRaw, rootRaw);

  const doc = JSON.parse(rootRaw);
  assert.ok(Array.isArray(doc.rules));
  const verified = doc.rules.filter((r) => r.verificationStatus === "verified");
  const unverified = doc.rules.filter((r) => r.verificationStatus === "unverified");

  assert.ok(verified.length >= 12, `Expected >=12 verified rules, got ${verified.length}`);
  assert.ok(unverified.length >= 1, "Expected at least one explicit unverified rule entry");

  const seenIds = new Set();
  for (const r of doc.rules) {
    assert.ok(r.id && !seenIds.has(r.id));
    seenIds.add(r.id);
    assert.ok(["verified", "unverified"].includes(r.verificationStatus));
    assert.ok(r.condition && typeof r.condition === "string");
    if (r.verificationStatus === "verified") {
      assert.equal(typeof r.value, "number", `${r.id} value must be numeric`);
      assert.ok(typeof r.unit === "string" && r.unit.length > 0);
      assert.ok(typeof r.doiOrUrl === "string" && /^https:\/\/doi\.org\/10\.\d{4,9}\//.test(r.doiOrUrl));
      assert.ok(typeof r.sourceExcerptNote === "string" && r.sourceExcerptNote.length > 10);
    } else {
      assert.equal(r.value, null, `Unverified rule ${r.id} must have null numeric value`);
    }
  }

  // Ensure no real laser/speed/temperature machine recipes appear in rules JSON
  assert.doesNotMatch(rootRaw, /\b(laser power|scan speed|hatch distance|nozzle temperature|bed temperature)\b/i);
});

test("Stage 3: WorkshopRules loads dynamically from workshop-config.json and checks sourced wall rule", async () => {
  const cfg = JSON.parse(await readFile(path.join(ROOT, "sites/print-workshop/workshop-config.json"), "utf8"));
  const { WorkshopRules } = await import("../sites/print-workshop/js/workshop-rules.js");

  assert.deepEqual(WorkshopRules.ENVELOPE_LIMIT_MM, cfg.envelopeLimitMm);
  assert.equal(WorkshopRules.MIN_WALL_RULE_ID, cfg.minWallRuleId);
  const rules = WorkshopRules.listDesignRules();
  assert.equal(rules.length, cfg.referencedRuleIds.length);

  // Passing wall thickness (1.2 mm >= 1.0 mm DFAM-FFF-WALL-MIN) + supportVolumeCm3=0 matches exact Phase 2 cents
  const okEval = WorkshopRules.evaluatePrintabilityAndQuote({
    sizeXmm: 90,
    sizeYmm: 45,
    sizeZmm: 30,
    volumeCm3: 58.5,
    volumeReliable: true,
    orientationId: "-Z_UP",
    overhangAreaMm2: 3150,
    supportVolumeCm3: 0,
    minWallThicknessMm: 10,
    materialId: "synthetic_polymer_standard",
    quantity: 1,
  });
  assert.equal(okEval.ok, true);
  assert.equal(okEval.printable, true);
  assert.equal(okEval.designRuleChecks.minWallRule.ruleId, "DFAM-FFF-WALL-MIN");
  assert.equal(okEval.designRuleChecks.minWallRule.passed, true);
  assert.ok(okEval.designRuleChecks.minWallRule.doiOrUrl.includes("10.3390/polym13040635"));
  assert.equal(okEval.syntheticQuote.unitPriceCents, 2196);

  // Sub-1.0 mm thin wall fails DFAM-FFF-WALL-MIN cleanly without inventing thresholds
  const thinEval = WorkshopRules.evaluatePrintabilityAndQuote({
    sizeXmm: 20,
    sizeYmm: 20,
    sizeZmm: 20,
    volumeCm3: 4,
    volumeReliable: true,
    minWallThicknessMm: 0.75,
    materialId: "synthetic_polymer_standard",
    quantity: 1,
  });
  assert.equal(thinEval.ok, true);
  assert.equal(thinEval.printable, false);
  assert.equal(thinEval.designRuleChecks.minWallRule.passed, false);
  assert.ok(thinEval.issues.some((msg) => msg.includes("DFAM-FFF-WALL-MIN")));
  assert.equal(thinEval.syntheticQuote, null);
});

test("Stage 3: Design Studio get_design_rules action exposes verified & unverified rules cleanly", async () => {
  const base = "http://127.0.0.1:8080";
  globalThis.document = StubDocument.fromHtml(
    await readFile(path.join(ROOT, "sites/design-studio/index.html"), "utf8"),
    `${base}/`,
  );
  globalThis.Option = StubOption;

  await import(`../sites/design-studio/script.js?stage3=${Date.now()}`);
  const { registerActions } = await import(`../sites/design-studio/site-actions.js?stage3=${Date.now()}`);
  const registry = new ActionRegistry();
  const scope = { base, network: "design_studio_assistant" };
  await registerActions({ register: registry.register.bind(registry, scope) });

  const plan = registry.prepare({
    kind: "action",
    action: `${base}/design_studio_assistant#get_design_rules`,
    arguments: {},
  });
  const receipts = await registry.execute(plan, async () => true, "rules-read");
  assert.equal(receipts[0].status, "succeeded");
  assert.ok(receipts[0].result.rules.length >= 13);
  const unv = receipts[0].result.rules.find((r) => r.id === "DFAM-SLA-ESCAPE-HOLE-UNVERIFIED");
  assert.equal(unv.verificationStatus, "unverified");
  assert.equal(unv.value, null);
});
