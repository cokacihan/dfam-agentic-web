import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { StubDocument } from "../sites/design-studio/tests/stub_document.mjs";
import { StubOption } from "../sites/design-studio/tests/stub_option.mjs";
import { ActionRegistry } from "../sites/design-studio/runtime/actions.js";

const ROOT = path.resolve(import.meta.dirname, "..");

test("Stage 3: data/dfam-design-rules.json (schema v2) has sources[], evidenceType, scope, material, conditions, zero real machine params, and byte-identical site copies", async () => {
  const rootRaw = await readFile(path.join(ROOT, "data/dfam-design-rules.json"), "utf8");
  const studioRaw = await readFile(path.join(ROOT, "sites/design-studio/data/dfam-design-rules.json"), "utf8");
  const workshopRaw = await readFile(path.join(ROOT, "sites/print-workshop/data/dfam-design-rules.json"), "utf8");
  const precisionRaw = await readFile(path.join(ROOT, "sites/precision-workshop/data/dfam-design-rules.json"), "utf8");

  assert.equal(studioRaw, rootRaw);
  assert.equal(workshopRaw, rootRaw);
  assert.equal(precisionRaw, rootRaw);

  const doc = JSON.parse(rootRaw);
  assert.equal(doc.schemaVersion, 2);
  assert.ok(Array.isArray(doc.rules));
  const foundInSource = doc.rules.filter((r) => r.sourceMatchStatus === "found_in_source");
  const notRetrieved = doc.rules.filter((r) => r.sourceMatchStatus === "not_retrieved");

  assert.ok(foundInSource.length >= 12, `Expected >=12 found_in_source rules, got ${foundInSource.length}`);
  assert.ok(notRetrieved.length >= 1, "Expected at least one explicit not_retrieved rule entry");

  const validEvidence = new Set(["primary_experiment", "secondary_compilation", "design_choice"]);
  const validScopes = new Set([
    "general_process_guideline",
    "study_specific_benchmark",
    "single_study_observation",
  ]);

  const seenIds = new Set();
  for (const r of doc.rules) {
    assert.ok(r.id && !seenIds.has(r.id));
    seenIds.add(r.id);
    assert.equal(Object.hasOwn(r, "verificationStatus"), false, `${r.id} must use sourceMatchStatus instead of verificationStatus`);
    assert.ok(["found_in_source", "not_retrieved"].includes(r.sourceMatchStatus));
    assert.ok(r.condition && typeof r.condition === "string");
    assert.ok(r.process && typeof r.process === "string");
    assert.ok(r.material && typeof r.material === "string");
    assert.ok(r.testConditions && typeof r.testConditions === "string");
    assert.ok(Array.isArray(r.sources));

    if (r.sourceMatchStatus === "found_in_source") {
      assert.equal(typeof r.value, "number", `${r.id} value must be numeric`);
      assert.ok(typeof r.unit === "string" && r.unit.length > 0);
      assert.ok(validEvidence.has(r.evidenceType), `${r.id} invalid evidenceType: ${r.evidenceType}`);
      assert.ok(validScopes.has(r.scope), `${r.id} invalid scope: ${r.scope}`);
      assert.ok(["verbatim", "paraphrase"].includes(r.excerptType), `${r.id} invalid excerptType`);
      assert.ok(typeof r.doiOrUrl === "string" && /^https:\/\/doi\.org\/10\.\d{4,9}\//.test(r.doiOrUrl));
      assert.ok(typeof r.sourceExcerptNote === "string" && r.sourceExcerptNote.length > 10);
      assert.ok(r.sources.length >= 1, `${r.id} must have >=1 entry in sources[]`);
      for (const s of r.sources) {
        assert.match(s.pmcid, /^PMC\d+$/);
        assert.match(s.doiOrUrl, /^https:\/\/doi\.org\/10\.\d{4,9}\//);
        assert.ok(validEvidence.has(s.evidenceType));
        assert.ok(["verbatim", "paraphrase"].includes(s.excerptType));
        assert.ok(typeof s.excerpt === "string" && s.excerpt.length > 10);
      }
      if (r.excerptType === "verbatim") {
        assert.equal(r.sourceExcerptNote, r.sources[0].excerpt);
      }
    } else {
      assert.equal(r.value, null, `not_retrieved rule ${r.id} must have null numeric value`);
      assert.equal(r.scope, "not_retrieved");
      assert.equal(r.sources.length, 0);
    }
  }

  // Specific audit requirements
  const moving = doc.rules.find((r) => r.id === "DFAM-LPBF-MOVING-CLEARANCE");
  assert.equal(moving.evidenceType, "design_choice");
  assert.equal(moving.scope, "single_study_observation");

  const gap = doc.rules.find((r) => r.id === "DFAM-LPBF-GAP-MIN");
  assert.deepEqual(gap.sources.map((s) => s.pmcid).sort(), ["PMC10404880", "PMC8510185"]);
  assert.match(gap.condition, /3 mm/i);
  assert.match(gap.testConditions, /3 mm/i);

  const wallContour = doc.rules.find((r) => r.id === "DFAM-FFF-WALL-CONTOUR");
  const wallMin = doc.rules.find((r) => r.id === "DFAM-FFF-WALL-MIN");
  assert.equal(wallContour.value, 1.5);
  assert.equal(wallMin.value, 1.0);
  assert.match(wallContour.condition, /DFAM-FFF-WALL-MIN/);
  assert.match(wallMin.condition, /DFAM-FFF-WALL-CONTOUR/);
  assert.match(wallMin.condition, /print-workshop/);

  // Ensure no real laser/speed/temperature machine recipes appear in rules JSON
  assert.doesNotMatch(rootRaw, /\b(laser power|scan speed|hatch distance|nozzle temperature|bed temperature)\b/i);
});

test("Stage 3: WorkshopRules loads dynamically from workshop-config.json and checks sourced wall rule with evidence metadata", async () => {
  const cfg = JSON.parse(await readFile(path.join(ROOT, "sites/print-workshop/workshop-config.json"), "utf8"));
  const { WorkshopRules } = await import("../sites/print-workshop/js/workshop-rules.js");

  assert.deepEqual(WorkshopRules.ENVELOPE_LIMIT_MM, cfg.envelopeLimitMm);
  assert.equal(WorkshopRules.MIN_WALL_RULE_ID, cfg.minWallRuleId);
  const rules = WorkshopRules.listDesignRules();
  assert.equal(rules.length, cfg.referencedRuleIds.length);

  // Passing wall thickness (10 mm >= 1.0 mm DFAM-FFF-WALL-MIN) + supportVolumeCm3=0 matches exact Phase 2 cents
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
  assert.equal(okEval.designRuleChecks.minWallRule.sourceMatchStatus, "found_in_source");
  assert.equal(okEval.designRuleChecks.minWallRule.evidenceType, "primary_experiment");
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

test("Stage 3: Design Studio get_design_rules action stays under 64KB cloneData cap and exposes found_in_source & not_retrieved rules cleanly", async () => {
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
  const serializedSize = Buffer.byteLength(JSON.stringify(receipts[0].result), "utf8");
  assert.ok(serializedSize < 65536, `get_design_rules payload exceeded runtime cloneData 64KB limit: ${serializedSize}`);
  assert.ok(receipts[0].result.rules.length >= 13);
  const unv = receipts[0].result.rules.find((r) => r.id === "DFAM-SLA-ESCAPE-HOLE-UNVERIFIED");
  assert.equal(unv.sourceMatchStatus, "not_retrieved");
  assert.equal(unv.value, null);
});
