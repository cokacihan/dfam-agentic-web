/**
 * Pure deterministic synthetic printability and quote rules for a workshop,
 * dynamically loaded from JSON (../workshop-config.json and ../data/dfam-design-rules.json).
 *
 * Works identically in browser windows, hidden cross-origin action-bridge iframes (HTTP),
 * and Node ESM tests (file://) via loadJsonRelative().
 *
 * Contains no real machine, laser, or manufacturing process parameters.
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

const CONFIG = await loadJsonRelative("../workshop-config.json");
const RULES_DOC = await loadJsonRelative("../data/dfam-design-rules.json");
const STATUS_LABELS = RULES_DOC.statusLabels || {
  found_in_source: "Found in source",
  not_retrieved: "Not retrieved",
};
const EVIDENCE_LABELS = RULES_DOC.evidenceTypeLabels || {
  primary_experiment: "Primary experiment",
  secondary_compilation: "Secondary compilation",
  design_choice: "Design choice",
};
const SCOPE_LABELS = RULES_DOC.scopeLabels || {
  general_process_guideline: "General process guideline",
  study_specific_benchmark: "Study-specific benchmark",
  single_study_observation: "Single-study observation",
  not_retrieved: "Not retrieved",
};

const RULES_BY_ID = new Map(
  (RULES_DOC.rules || []).map((rule) => [rule.id, Object.freeze(structuredClone(rule))]),
);

const MATERIALS_MAP = {};
for (const mat of CONFIG.materials || []) {
  MATERIALS_MAP[mat.id] = Object.freeze({ ...mat });
}

export class WorkshopRules {
  static WORKSHOP_CONFIG = Object.freeze(structuredClone(CONFIG));

  static SYNTHETIC_PROFILE_ID = CONFIG.syntheticProfileId;

  static ENVELOPE_LIMIT_MM = Object.freeze({ ...CONFIG.envelopeLimitMm });

  static MIN_AXIS_MM = CONFIG.minAxisMm;

  static MAX_INPUT_MM = CONFIG.maxInputMm;

  static MAX_OVERHANG_MM2 = CONFIG.maxOverhangMm2;

  static MAX_SUPPORT_CM3 = 100_000;

  static MAX_QUANTITY = CONFIG.maxQuantity;

  static VOLUME_BOUND_TOLERANCE_CM3 = CONFIG.volumeBoundToleranceCm3;

  static MIN_WALL_RULE_ID = CONFIG.minWallRuleId;

  static OVERHANG_RULE_ID = CONFIG.overhangRuleId;

  static REFERENCED_RULE_IDS = Object.freeze([...(CONFIG.referencedRuleIds || [])]);

  static SUPPORTED_ORIENTATIONS = Object.freeze([
    "+Z_UP",
    "-Z_UP",
    "+Y_UP",
    "-Y_UP",
    "+X_UP",
    "-X_UP",
  ]);

  static SYNTHETIC_MATERIALS = Object.freeze(MATERIALS_MAP);

  static PAGE_FACTS = Object.freeze({
    siteTitle: CONFIG.siteTitle,
    syntheticDisclaimer: CONFIG.syntheticDisclaimer,
    workshopUrl: CONFIG.workshopUrl,
  });

  static NOT_MEASURED_NOTES = Object.freeze({ ...CONFIG.notMeasuredNotes });

  /**
   * Round a numeric value deterministically to three decimal places.
   *
   * @param {number} value
   * @returns {number}
   */
  static round3(value) {
    return Number(value.toFixed(3));
  }

  /**
   * List supported synthetic material IDs.
   *
   * @returns {string[]}
   */
  static materialIds() {
    return Object.keys(WorkshopRules.SYNTHETIC_MATERIALS);
  }

  /**
   * List supported canonical orientation IDs.
   *
   * @returns {string[]}
   */
  static orientationIds() {
    return [...WorkshopRules.SUPPORTED_ORIENTATIONS];
  }

  /**
   * List sourced open-access DfAM design rules referenced by this workshop configuration.
   *
   * @param {boolean} [includeAll=false]
   * @returns {object[]}
   */
  static listDesignRules(includeAll = false) {
    const list = includeAll
      ? RULES_DOC.rules
      : WorkshopRules.REFERENCED_RULE_IDS.map((id) => RULES_BY_ID.get(id)).filter(Boolean);
    return list.map((rule) => ({
      ...structuredClone(rule),
      sourceMatchLabel: STATUS_LABELS[rule.sourceMatchStatus] || "Not retrieved",
      evidenceTypeLabel: rule.evidenceType ? (EVIDENCE_LABELS[rule.evidenceType] || rule.evidenceType) : "Not retrieved",
      scopeLabel: rule.scope ? (SCOPE_LABELS[rule.scope] || rule.scope) : "Not retrieved",
    }));
  }

  /**
   * Compact, high-signal DfAM rule list for agent tool payloads (omits long verbatim
   * excerpts and nested sources[] arrays so sourceMatchStatus and DOI remain immediately
   * visible without inflating prompt tokens).
   *
   * @param {boolean} [includeAll=false]
   * @returns {object[]}
   */
  static listDesignRulesCompact(includeAll = false) {
    return WorkshopRules.listDesignRules(includeAll).map((r) => ({
      id: r.id,
      feature: r.feature,
      processFamily: r.processFamily,
      process: r.process,
      material: r.material,
      operator: r.operator,
      value: r.value,
      unit: r.unit,
      evidenceType: r.evidenceType,
      evidenceTypeLabel: r.evidenceTypeLabel,
      scope: r.scope,
      scopeLabel: r.scopeLabel,
      condition: r.condition,
      doiOrUrl: r.doiOrUrl,
      sourceMatchStatus: r.sourceMatchStatus,
      sourceMatchLabel: r.sourceMatchLabel,
    }));
  }

  /**
   * Look up a sourced DfAM rule by ID.
   *
   * @param {string} ruleId
   * @returns {object|null}
   */
  static getDesignRule(ruleId) {
    const rule = RULES_BY_ID.get(ruleId);
    if (!rule) return null;
    return {
      ...structuredClone(rule),
      sourceMatchLabel: STATUS_LABELS[rule.sourceMatchStatus] || "Not retrieved",
      evidenceTypeLabel: rule.evidenceType ? (EVIDENCE_LABELS[rule.evidenceType] || rule.evidenceType) : "Not retrieved",
      scopeLabel: rule.scope ? (SCOPE_LABELS[rule.scope] || rule.scope) : "Not retrieved",
    };
  }

  /**
   * Check an optional measured minimum wall thickness against the workshop's configured sourced rule.
   *
   * @param {number|null|undefined} minWallThicknessMm
   * @returns {object}
   */
  static checkWallThicknessRule(minWallThicknessMm) {
    const rule = RULES_BY_ID.get(WorkshopRules.MIN_WALL_RULE_ID);
    if (!rule || rule.sourceMatchStatus !== "found_in_source" || typeof rule.value !== "number") {
      return {
        ruleId: WorkshopRules.MIN_WALL_RULE_ID,
        sourceMatchStatus: "not_retrieved",
        sourceMatchLabel: STATUS_LABELS.not_retrieved,
        evidenceType: null,
        scope: "not_retrieved",
        checked: false,
        passed: null,
        doiOrUrl: rule?.doiOrUrl || null,
        note: "Configured wall-thickness rule source was not retrieved; no numeric cutoff enforced.",
      };
    }
    const sourceMatchLabel = STATUS_LABELS[rule.sourceMatchStatus] || "Found in source";
    const evidenceTypeLabel = EVIDENCE_LABELS[rule.evidenceType] || rule.evidenceType;
    const scopeLabel = SCOPE_LABELS[rule.scope] || rule.scope;
    const metaSuffix = `status: ${sourceMatchLabel}; evidence: ${evidenceTypeLabel}; scope: ${scopeLabel}; ${rule.doiOrUrl}`;
    if (minWallThicknessMm === undefined || minWallThicknessMm === null) {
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
        evidenceTypeLabel,
        scope: rule.scope,
        scopeLabel,
        condition: rule.condition,
        doiOrUrl: rule.doiOrUrl,
        sourceMatchStatus: rule.sourceMatchStatus,
        sourceMatchLabel,
        sources: structuredClone(rule.sources || []),
        checked: false,
        passed: null,
        note: `Optional minWallThicknessMm not supplied; rule threshold is ${rule.operator} ${rule.value} ${rule.unit} (${metaSuffix}).`,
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
      measuredValue: WorkshopRules.round3(minWallThicknessMm),
      operator: rule.operator,
      thresholdValue: rule.value,
      unit: rule.unit,
      evidenceType: rule.evidenceType,
      evidenceTypeLabel,
      scope: rule.scope,
      scopeLabel,
      condition: rule.condition,
      doiOrUrl: rule.doiOrUrl,
      sourceMatchStatus: rule.sourceMatchStatus,
      sourceMatchLabel,
      sources: structuredClone(rule.sources || []),
      checked: true,
      passed,
      note: passed
        ? `Measured minimum wall thickness (${WorkshopRules.round3(minWallThicknessMm)} mm) meets ${rule.id} (${rule.operator} ${rule.value} ${rule.unit}; ${metaSuffix}).`
        : `Measured minimum wall thickness (${WorkshopRules.round3(minWallThicknessMm)} mm) is below ${rule.id} (${rule.operator} ${rule.value} ${rule.unit}; ${metaSuffix}).`,
    };
  }

  /**
   * Return plain JSON copies of the synthetic materials catalog.
   *
   * @returns {object[]}
   */
  static listMaterials() {
    return Object.values(WorkshopRules.SYNTHETIC_MATERIALS).map((item) => ({
      id: item.id,
      name: item.name,
      setupCents: item.setupCents,
      rateCentsPerCm3: item.rateCentsPerCm3,
      heightRateCentsPerMm: item.heightRateCentsPerMm,
      overhangRateCentsPerCm2: item.overhangRateCentsPerCm2,
      supportRateCentsPerCm3: item.supportRateCentsPerCm3 || 0,
      baseLeadDays: item.baseLeadDays,
      isSynthetic: true,
    }));
  }

  /**
   * Evaluate deterministic synthetic printability, sourced DfAM rule checks, and synthetic
   * quote from oriented dimensions, true mesh volume (with volumeReliable check), overhang area,
   * optional support volume, optional layer count, and optional minimum wall thickness.
   *
   * @param {object} input
   * @returns {object}
   */
  static evaluatePrintabilityAndQuote(input) {
    if (!input || typeof input !== "object") {
      return {
        ok: false,
        reason: "Provide oriented dimensions, true volume, volumeReliable flag, and material options.",
        field: "sizeXmm",
      };
    }

    const axes = [
      ["sizeXmm", "Oriented X dimension (mm)", input.sizeXmm],
      ["sizeYmm", "Oriented Y dimension (mm)", input.sizeYmm],
      ["sizeZmm", "Oriented Z build height (mm)", input.sizeZmm],
    ];

    const parsedDims = {};
    for (const [field, label, rawValue] of axes) {
      const num = typeof rawValue === "number" ? rawValue : Number(rawValue);
      if (!Number.isFinite(num) || num <= 0) {
        return { ok: false, reason: `${label} must be a positive finite number.`, field };
      }
      if (num > WorkshopRules.MAX_INPUT_MM) {
        return {
          ok: false,
          reason: `${label} must not exceed ${WorkshopRules.MAX_INPUT_MM} mm for evaluation.`,
          field,
        };
      }
      parsedDims[field] = WorkshopRules.round3(num);
    }

    const orientationId = typeof input.orientationId === "string" && input.orientationId
      ? input.orientationId
      : "+Z_UP";
    if (!WorkshopRules.SUPPORTED_ORIENTATIONS.includes(orientationId)) {
      return {
        ok: false,
        reason: `Unknown orientation "${orientationId}". Choose one of: ${WorkshopRules.SUPPORTED_ORIENTATIONS.join(", ")}.`,
        field: "orientationId",
      };
    }

    if (typeof input.volumeReliable !== "boolean") {
      return {
        ok: false,
        reason: "volumeReliable must be a boolean indicating whether the mesh is closed and outward-oriented.",
        field: "volumeReliable",
      };
    }
    const volumeReliable = input.volumeReliable;

    const rawVol = input.volumeCm3 === undefined || input.volumeCm3 === null ? 0 : input.volumeCm3;
    const volumeCm3Num = typeof rawVol === "number" ? rawVol : Number(rawVol);
    if (!Number.isFinite(volumeCm3Num) || volumeCm3Num < 0) {
      return {
        ok: false,
        reason: "True mesh volume (cm3) must be a non-negative finite number.",
        field: "volumeCm3",
      };
    }

    const x = parsedDims.sizeXmm;
    const y = parsedDims.sizeYmm;
    const z = parsedDims.sizeZmm;
    const boundingBoxVolumeCm3 = WorkshopRules.round3((x * y * z) / 1000);
    const volumeCm3 = WorkshopRules.round3(volumeCm3Num);

    if (volumeReliable) {
      if (volumeCm3 <= 0) {
        return {
          ok: false,
          reason: "True mesh volume (cm3) must be greater than 0 when volumeReliable is true.",
          field: "volumeCm3",
        };
      }
      if (volumeCm3 > boundingBoxVolumeCm3 + WorkshopRules.VOLUME_BOUND_TOLERANCE_CM3) {
        return {
          ok: false,
          reason: `Reported mesh volume (${volumeCm3} cm3) cannot exceed the oriented bounding-box volume (${boundingBoxVolumeCm3} cm3).`,
          field: "volumeCm3",
        };
      }
    }

    const rawOverhang = input.overhangAreaMm2 === undefined ? 0 : input.overhangAreaMm2;
    const overhangAreaMm2Num = typeof rawOverhang === "number" ? rawOverhang : Number(rawOverhang);
    if (!Number.isFinite(overhangAreaMm2Num) || overhangAreaMm2Num < 0 || overhangAreaMm2Num > WorkshopRules.MAX_OVERHANG_MM2) {
      return {
        ok: false,
        reason: `Overhang area (mm2) must be a finite number between 0 and ${WorkshopRules.MAX_OVERHANG_MM2}.`,
        field: "overhangAreaMm2",
      };
    }
    const overhangAreaMm2 = WorkshopRules.round3(overhangAreaMm2Num);
    const overhangAreaCm2 = WorkshopRules.round3(overhangAreaMm2 / 100);

    const rawSupport = input.supportVolumeCm3 === undefined || input.supportVolumeCm3 === null
      ? 0
      : input.supportVolumeCm3;
    const supportVolNum = typeof rawSupport === "number" ? rawSupport : Number(rawSupport);
    if (!Number.isFinite(supportVolNum) || supportVolNum < 0 || supportVolNum > WorkshopRules.MAX_SUPPORT_CM3) {
      return {
        ok: false,
        reason: `Estimated support volume (cm3) must be a finite number between 0 and ${WorkshopRules.MAX_SUPPORT_CM3}.`,
        field: "supportVolumeCm3",
      };
    }
    const supportVolumeCm3 = WorkshopRules.round3(supportVolNum);

    let minWallThicknessMm = null;
    if (input.minWallThicknessMm !== undefined && input.minWallThicknessMm !== null && input.minWallThicknessMm !== "") {
      const parsedWall = typeof input.minWallThicknessMm === "number"
        ? input.minWallThicknessMm
        : Number(input.minWallThicknessMm);
      if (!Number.isFinite(parsedWall) || parsedWall <= 0 || parsedWall > WorkshopRules.MAX_INPUT_MM) {
        return {
          ok: false,
          reason: `Minimum wall thickness (mm) must be a positive finite number up to ${WorkshopRules.MAX_INPUT_MM} mm.`,
          field: "minWallThicknessMm",
        };
      }
      minWallThicknessMm = WorkshopRules.round3(parsedWall);
    }

    let layerCount = null;
    if (input.layerCount !== undefined && input.layerCount !== null && input.layerCount !== "") {
      const parsedLayers = typeof input.layerCount === "number" ? input.layerCount : Number(input.layerCount);
      if (!Number.isInteger(parsedLayers) || parsedLayers < 1 || parsedLayers > 1_000_000) {
        return {
          ok: false,
          reason: "Layer count must be a positive integer.",
          field: "layerCount",
        };
      }
      layerCount = parsedLayers;
    }

    const defaultMaterialId = WorkshopRules.materialIds()[0];
    const materialId = typeof input.materialId === "string" && input.materialId
      ? input.materialId
      : defaultMaterialId;
    const material = WorkshopRules.SYNTHETIC_MATERIALS[materialId];
    if (!material) {
      return {
        ok: false,
        reason: `Unknown synthetic material "${materialId}". Choose one of: ${WorkshopRules.materialIds().join(", ")}.`,
        field: "materialId",
      };
    }

    const rawQty = input.quantity === undefined ? 1 : input.quantity;
    const quantity = typeof rawQty === "number" ? rawQty : Number(rawQty);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > WorkshopRules.MAX_QUANTITY) {
      return {
        ok: false,
        reason: `Quantity must be an integer between 1 and ${WorkshopRules.MAX_QUANTITY}.`,
        field: "quantity",
      };
    }

    const limit = WorkshopRules.ENVELOPE_LIMIT_MM;
    const minAxis = WorkshopRules.MIN_AXIS_MM;
    const issues = [];
    for (const [axisName, value, maxVal] of [
      ["Oriented X", x, limit.x],
      ["Oriented Y", y, limit.y],
      ["Oriented Z (build height)", z, limit.z],
    ]) {
      if (value < minAxis) {
        issues.push(`${axisName} (${value} mm) is below the synthetic minimum of ${minAxis} mm.`);
      }
      if (value > maxVal) {
        issues.push(`${axisName} (${value} mm) exceeds the synthetic envelope limit of ${maxVal} mm.`);
      }
    }

    if (!volumeReliable) {
      issues.push(
        "Mesh volume is unreliable (volumeReliable=false; non-watertight or inverted STL). A true-volume quote requires a closed outward-oriented mesh.",
      );
    }

    const wallRuleCheck = WorkshopRules.checkWallThicknessRule(minWallThicknessMm);
    if (wallRuleCheck.checked && wallRuleCheck.passed === false) {
      issues.push(wallRuleCheck.note);
    }
    const overhangRule = WorkshopRules.getDesignRule(WorkshopRules.OVERHANG_RULE_ID);

    const printable = issues.length === 0;
    const clearanceMm = {
      x: WorkshopRules.round3(limit.x - x),
      y: WorkshopRules.round3(limit.y - y),
      z: WorkshopRules.round3(limit.z - z),
    };

    let syntheticQuote = null;
    if (printable) {
      const setupCents = material.setupCents;
      const volumeCostCents = Math.ceil(volumeCm3 * material.rateCentsPerCm3);
      const heightCostCents = Math.ceil(z * material.heightRateCentsPerMm);
      const overhangCostCents = Math.ceil(overhangAreaCm2 * material.overhangRateCentsPerCm2);
      const supportCostCents = Math.ceil(supportVolumeCm3 * (material.supportRateCentsPerCm3 || 0));
      const unitPriceCents = setupCents + volumeCostCents + heightCostCents + overhangCostCents + supportCostCents;
      const totalPriceCents = unitPriceCents * quantity;
      const estimatedLeadDays = material.baseLeadDays
        + (z > 120 ? 1 : 0)
        + (quantity > 10 ? 2 : quantity > 3 ? 1 : 0);

      syntheticQuote = {
        isSynthetic: true,
        pricingBasis: "true_mesh_volume_and_orientation",
        quoteLabel: "SYNTHETIC DEMO QUOTE — NOT A COMMERCIAL OFFER",
        formulaNote:
          "Deterministic synthetic true-volume & orientation formula: setup + ceil(volumeCm3 * ratePerCm3) + ceil(buildHeightMm * heightRatePerMm) + ceil(overhangAreaCm2 * overhangRatePerCm2) + ceil(supportVolumeCm3 * supportRatePerCm3)",
        currency: "USD",
        materialId: material.id,
        materialName: material.name,
        orientationId,
        quantity,
        breakdownCents: {
          setupCents,
          volumeCostCents,
          heightCostCents,
          overhangCostCents,
          supportCostCents,
        },
        unitPriceCents,
        unitPriceFormatted: `$${(unitPriceCents / 100).toFixed(2)} (synthetic)`,
        totalPriceCents,
        totalPriceFormatted: `$${(totalPriceCents / 100).toFixed(2)} (synthetic)`,
        estimatedLeadDays,
      };
    }

    return {
      ok: true,
      isSynthetic: true,
      workshopId: CONFIG.workshopId,
      workshopName: CONFIG.siteTitle,
      syntheticProfileId: WorkshopRules.SYNTHETIC_PROFILE_ID,
      syntheticNotice: WorkshopRules.PAGE_FACTS.syntheticDisclaimer,
      printable,
      issues,
      orientationId,
      dimensionsMm: { x, y, z },
      buildHeightMm: z,
      envelopeLimitMm: { ...limit },
      minAxisMm: minAxis,
      clearanceMm,
      trueVolumeCm3: volumeReliable ? volumeCm3 : null,
      volumeReliable,
      boundingBoxVolumeCm3,
      overhangAreaMm2,
      overhangAreaCm2,
      supportVolumeCm3,
      layerCount,
      minWallThicknessMm,
      designRuleChecks: {
        minWallRule: wallRuleCheck,
        overhangRule: overhangRule
          ? {
            ruleId: overhangRule.id,
            feature: overhangRule.feature,
            process: overhangRule.process,
            operator: overhangRule.operator,
            thresholdValue: overhangRule.value,
            unit: overhangRule.unit,
            evidenceType: overhangRule.evidenceType,
            evidenceTypeLabel: overhangRule.evidenceTypeLabel,
            scope: overhangRule.scope,
            scopeLabel: overhangRule.scopeLabel,
            material: overhangRule.material,
            condition: overhangRule.condition,
            doiOrUrl: overhangRule.doiOrUrl,
            sourceMatchStatus: overhangRule.sourceMatchStatus,
            sourceMatchLabel: overhangRule.sourceMatchLabel,
          }
          : null,
      },
      syntheticQuote,
      notMeasured: { ...WorkshopRules.NOT_MEASURED_NOTES },
    };
  }
}
