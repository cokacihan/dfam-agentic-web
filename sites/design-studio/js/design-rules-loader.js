/**
 * Portable loader for sourced open-access DfAM geometry design rules.
 * Works identically over http(s):// in browsers and file:// in Node ESM tests.
 */

async function loadJsonRelative(relativePath) {
  const url = new URL(relativePath, import.meta.url);
  if (url.protocol === "file:") {
    const { readFile } = await import("node:fs/promises");
    return JSON.parse(await readFile(url, "utf8"));
  }
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to load ${url.href}: HTTP ${res.status}`);
  }
  return res.json();
}

const RULES_DOC = await loadJsonRelative("../data/dfam-design-rules.json");

export class DesignRulesCatalog {
  static SCHEMA_VERSION = RULES_DOC.schemaVersion;
  static SYNTHETIC_DISCLAIMER = RULES_DOC.syntheticDisclaimer;
  static RULES = Object.freeze(
    RULES_DOC.rules.map((r) => Object.freeze({ ...r })),
  );

  static listAll() {
    return DesignRulesCatalog.RULES.map((r) => ({ ...r }));
  }

  static listCompactSummaries() {
    return DesignRulesCatalog.RULES.map((r) => ({
      id: r.id,
      feature: r.feature,
      processFamily: r.processFamily,
      operator: r.operator,
      value: r.value,
      unit: r.unit,
      doiOrUrl: r.doiOrUrl,
      verificationStatus: r.verificationStatus,
    }));
  }

  static getById(ruleId) {
    return DesignRulesCatalog.RULES.find((r) => r.id === ruleId) || null;
  }

  static checkMinWallAgainstRule(minWallThicknessMm, ruleId) {
    const rule = DesignRulesCatalog.getById(ruleId);
    if (!rule || rule.verificationStatus !== "verified" || typeof rule.value !== "number") {
      return {
        ruleId,
        verificationStatus: "unverified",
        checked: false,
        passed: null,
        doiOrUrl: rule?.doiOrUrl || null,
        reason: "Rule is unverified; no numeric threshold enforced.",
      };
    }
    if (minWallThicknessMm === null || minWallThicknessMm === undefined) {
      return {
        ruleId: rule.id,
        feature: rule.feature,
        processFamily: rule.processFamily,
        operator: rule.operator,
        thresholdValue: rule.value,
        unit: rule.unit,
        doiOrUrl: rule.doiOrUrl,
        verificationStatus: rule.verificationStatus,
        checked: false,
        passed: null,
        reason: "Measured minimum wall thickness was not supplied.",
      };
    }
    const passed = rule.operator === ">"
      ? minWallThicknessMm > rule.value
      : minWallThicknessMm >= rule.value;
    return {
      ruleId: rule.id,
      feature: rule.feature,
      processFamily: rule.processFamily,
      measuredValue: minWallThicknessMm,
      operator: rule.operator,
      thresholdValue: rule.value,
      unit: rule.unit,
      doiOrUrl: rule.doiOrUrl,
      verificationStatus: rule.verificationStatus,
      checked: true,
      passed,
      reason: passed
        ? `Measured min wall (${minWallThicknessMm} mm) satisfies ${rule.id} (${rule.operator} ${rule.value} ${rule.unit}).`
        : `Measured min wall (${minWallThicknessMm} mm) violates ${rule.id} (${rule.operator} ${rule.value} ${rule.unit}).`,
    };
  }
}
