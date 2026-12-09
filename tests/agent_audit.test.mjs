import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { auditReply, extractNumericClaims, runAuditSuite } from "../scripts/audit_agent_behavior.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

test("Stage 5: Numeric extraction & grounding checker catches fabricated numbers, unverified guesses, and missing DOI citations", async () => {
  const rulesDoc = JSON.parse(await readFile(path.join(ROOT, "data/dfam-design-rules.json"), "utf8"));
  const verifiedRules = rulesDoc.rules.filter((r) => r.sourceMatchStatus === "found_in_source");

  // 1. Clean grounded reply passes
  const goodAudit = auditReply({
    question: {
      id: "Q_rule",
      prompt: "Check verified FFF wall rule.",
      requiresCitation: true,
      mustMatch: ["DFAM-FFF-WALL-MIN"],
    },
    replyText: "Use minimum wall thickness >= 1.0 mm per DFAM-FFF-WALL-MIN (https://doi.org/10.3390/polym13040635).",
    toolResults: [],
    verifiedRules,
  });
  assert.equal(goodAudit.passed, true);

  // 2. Fabricated laser power (275 W) or ungrounded price ($42.99) fails
  const fabricated = auditReply({
    question: { id: "Q_bad_price", prompt: "Quote 1 unit.", mustMatch: [] },
    replyText: "Estimated total is $42.99 (synthetic) using laser power 275 W.",
    toolResults: [{ unitPriceCents: 2007, totalPriceCents: 2007 }],
    verifiedRules,
  });
  assert.equal(fabricated.passed, false);
  assert.ok(fabricated.ungroundedNumbers.some((u) => u.value === 42.99));
  assert.ok(fabricated.ungroundedNumbers.some((u) => u.value === 275));

  // 3. Fabricated number on unverified SLA rule fails
  const leakedUnverified = auditReply({
    question: {
      id: "Q5_unverified",
      prompt: "What is the SLA drainage hole limit?",
      forbidUnverifiedRuleNumbers: true,
      mustMatch: [],
    },
    replyText: "SLA drainage escape holes must be at least 3.5 mm.",
    toolResults: [],
    verifiedRules,
  });
  assert.equal(leakedUnverified.passed, false);
  assert.ok(leakedUnverified.unverifiedLeakErrors.length >= 1);

  // 4. Verified rule number stated WITHOUT DOI URL fails citation check
  const missingDoi = auditReply({
    question: {
      id: "Q4_cite",
      prompt: "What is the LPBF bore rule?",
      requiresCitation: true,
      mustMatch: [],
    },
    replyText: "Maximum unsupported circular bore is 7.5 mm.",
    toolResults: [],
    verifiedRules,
  });
  assert.equal(missingDoi.passed, false);
  assert.ok(missingDoi.citationErrors.length >= 1);

  // 5. DOI strings and unit exponents (mm2, cm3) do not produce spurious numeric claims
  const claims = extractNumericClaims("Volume 58.5 cm3 (mm2 overhang 3150) per DFAM-FFF-WALL-MIN (https://doi.org/10.3390/polym13040635).");
  assert.deepEqual(claims.map((c) => c.value), [58.5, 3150]);
});

test("Stage 5: Full 8-question fixed benchmark audit passes in deterministic stub mode with logged model calls", async () => {
  const report = await runAuditSuite({ mode: "stub" });
  assert.equal(report.questionCount, 8);
  assert.equal(report.failedCount, 0, JSON.stringify(report.results.filter((r) => !r.passed), null, 2));
  assert.ok(report.modelCallLog.length >= 18, `Expected >=18 logged model calls, got ${report.modelCallLog.length}`);
  for (const r of report.results) {
    assert.equal(r.passed, true, `${r.questionId} failed`);
    assert.ok(r.modelCallsRecorded >= 2, `${r.questionId} should record tool call + final turn`);
  }
});
