/**
 * Portable loader for sourced open-access DfAM geometry design rules (schemaVersion 2).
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
const STATUS_LABELS = Object.freeze({
  ...(RULES_DOC.statusLabels || { found_in_source: "Found in source", not_retrieved: "Not retrieved" }),
});
const EVIDENCE_LABELS = Object.freeze({
  ...(RULES_DOC.evidenceTypeLabels || {
    primary_experiment: "Primary experiment",
    secondary_compilation: "Secondary compilation",
    design_choice: "Design choice",
  }),
});
const SCOPE_LABELS = Object.freeze({
  ...(RULES_DOC.scopeLabels || {
    general_process_guideline: "General process guideline",
    study_specific_benchmark: "Study-specific benchmark",
    single_study_observation: "Single-study observation",
    not_retrieved: "Not retrieved",
  }),
});

export class DesignRulesCatalog {
  static SCHEMA_VERSION = RULES_DOC.schemaVersion;
  static SYNTHETIC_DISCLAIMER = RULES_DOC.syntheticDisclaimer;
  static STATUS_LABELS = STATUS_LABELS;
  static EVIDENCE_LABELS = EVIDENCE_LABELS;
  static SCOPE_LABELS = SCOPE_LABELS;
  static RULES = Object.freeze(
    RULES_DOC.rules.map((r) => Object.freeze({
      ...r,
      sources: Object.freeze((r.sources || []).map((s) => Object.freeze({ ...s }))),
    })),
  );

  static formatStatusLabel(status) {
    return STATUS_LABELS[status] || "Not retrieved";
  }

  static formatEvidenceLabel(evidenceType) {
    return evidenceType ? (EVIDENCE_LABELS[evidenceType] || evidenceType) : "Not retrieved";
  }

  static formatScopeLabel(scope) {
    return scope ? (SCOPE_LABELS[scope] || scope) : "Not retrieved";
  }

  static listAll() {
    return DesignRulesCatalog.RULES.map((r) => structuredClone(r));
  }

  static listCompactSummaries() {
    return DesignRulesCatalog.RULES.map((r) => ({
      id: r.id,
      feature: r.feature,
      processFamily: r.processFamily,
      process: r.process,
      material: r.material,
      operator: r.operator,
      value: r.value,
      unit: r.unit,
      evidenceType: r.evidenceType,
      evidenceTypeLabel: DesignRulesCatalog.formatEvidenceLabel(r.evidenceType),
      scope: r.scope,
      scopeLabel: DesignRulesCatalog.formatScopeLabel(r.scope),
      condition: r.condition,
      testConditions: r.testConditions,
      doiOrUrl: r.doiOrUrl,
      sourceMatchStatus: r.sourceMatchStatus,
      sourceMatchLabel: DesignRulesCatalog.formatStatusLabel(r.sourceMatchStatus),
      sources: r.sources.map((s) => ({ ...s })),
    }));
  }

  static getById(ruleId) {
    const found = DesignRulesCatalog.RULES.find((r) => r.id === ruleId);
    return found ? structuredClone(found) : null;
  }

  static checkMinWallAgainstRule(minWallThicknessMm, ruleId) {
    const rule = DesignRulesCatalog.getById(ruleId);
    if (!rule || rule.sourceMatchStatus !== "found_in_source" || typeof rule.value !== "number") {
      return {
        ruleId,
        sourceMatchStatus: "not_retrieved",
        sourceMatchLabel: DesignRulesCatalog.formatStatusLabel("not_retrieved"),
        evidenceType: null,
        scope: "not_retrieved",
        checked: false,
        passed: null,
        doiOrUrl: rule?.doiOrUrl || null,
        reason: "Rule source was not retrieved; no numeric threshold enforced.",
      };
    }
    if (minWallThicknessMm === null || minWallThicknessMm === undefined) {
      return {
        ruleId: rule.id,
        feature: rule.feature,
        processFamily: rule.processFamily,
        process: rule.process,
        material: rule.material,
        operator: rule.operator,
        thresholdValue: rule.value,
        unit: rule.unit,
        evidenceType: rule.evidenceType,
        evidenceTypeLabel: DesignRulesCatalog.formatEvidenceLabel(rule.evidenceType),
        scope: rule.scope,
        scopeLabel: DesignRulesCatalog.formatScopeLabel(rule.scope),
        condition: rule.condition,
        doiOrUrl: rule.doiOrUrl,
        sourceMatchStatus: rule.sourceMatchStatus,
        sourceMatchLabel: DesignRulesCatalog.formatStatusLabel(rule.sourceMatchStatus),
        sources: rule.sources,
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
      process: rule.process,
      material: rule.material,
      measuredValue: minWallThicknessMm,
      operator: rule.operator,
      thresholdValue: rule.value,
      unit: rule.unit,
      evidenceType: rule.evidenceType,
      evidenceTypeLabel: DesignRulesCatalog.formatEvidenceLabel(rule.evidenceType),
      scope: rule.scope,
      scopeLabel: DesignRulesCatalog.formatScopeLabel(rule.scope),
      condition: rule.condition,
      doiOrUrl: rule.doiOrUrl,
      sourceMatchStatus: rule.sourceMatchStatus,
      sourceMatchLabel: DesignRulesCatalog.formatStatusLabel(rule.sourceMatchStatus),
      sources: rule.sources,
      checked: true,
      passed,
      reason: passed
        ? `Measured min wall (${minWallThicknessMm} mm) satisfies ${rule.id} (${rule.operator} ${rule.value} ${rule.unit}; ${rule.evidenceType}; ${rule.scope}).`
        : `Measured min wall (${minWallThicknessMm} mm) violates ${rule.id} (${rule.operator} ${rule.value} ${rule.unit}; ${rule.evidenceType}; ${rule.scope}).`,
    };
  }
}
