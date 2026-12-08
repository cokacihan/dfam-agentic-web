/**
 * Pure deterministic synthetic printability and quote rules for the workshop.
 *
 * Uses strictly synthetic bounding-box envelope limits and synthetic demo pricing.
 * Contains no real machine, laser, or manufacturing process parameters.
 */
export class WorkshopRules {
  static SYNTHETIC_PROFILE_ID = "SYNTHETIC_ENVELOPE_250";

  static ENVELOPE_LIMIT_MM = Object.freeze({ x: 250, y: 250, z: 250 });

  static MIN_AXIS_MM = 2;

  static MAX_INPUT_MM = 5000;

  static MAX_QUANTITY = 100;

  static SYNTHETIC_MATERIALS = Object.freeze({
    synthetic_polymer_standard: Object.freeze({
      id: "synthetic_polymer_standard",
      name: "Synthetic Standard Polymer (Demo)",
      setupCents: 600,
      rateCentsPerCm3: 18,
      baseLeadDays: 2,
    }),
    synthetic_resin_detail: Object.freeze({
      id: "synthetic_resin_detail",
      name: "Synthetic Detail Resin (Demo)",
      setupCents: 950,
      rateCentsPerCm3: 32,
      baseLeadDays: 3,
    }),
  });

  static PAGE_FACTS = Object.freeze({
    siteTitle: "Synthetic Additive Workshop",
    syntheticDisclaimer:
      "All envelope limits and quotes on this site are deterministic synthetic demo calculations. No real machine, laser, or manufacturing process parameters are used.",
    workshopUrl: "http://localhost:8081/",
  });

  /**
   * Round a millimeter value deterministically to three decimal places.
   *
   * @param {number} value
   * @returns {number}
   */
  static roundMm(value) {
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
      baseLeadDays: item.baseLeadDays,
      isSynthetic: true,
    }));
  }

  /**
   * Evaluate deterministic synthetic printability and quote from bounding-box dimensions.
   *
   * @param {object} input
   * @returns {object}
   */
  static evaluatePrintabilityAndQuote(input) {
    if (!input || typeof input !== "object") {
      return { ok: false, reason: "Provide bounding-box dimensions and material options.", field: "sizeXmm" };
    }

    const axes = [
      ["sizeXmm", "X dimension (mm)", input.sizeXmm],
      ["sizeYmm", "Y dimension (mm)", input.sizeYmm],
      ["sizeZmm", "Z dimension (mm)", input.sizeZmm],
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
      parsedDims[field] = WorkshopRules.roundMm(num);
    }

    const materialId = typeof input.materialId === "string" && input.materialId
      ? input.materialId
      : "synthetic_polymer_standard";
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

    const x = parsedDims.sizeXmm;
    const y = parsedDims.sizeYmm;
    const z = parsedDims.sizeZmm;
    const limit = WorkshopRules.ENVELOPE_LIMIT_MM;
    const minAxis = WorkshopRules.MIN_AXIS_MM;

    const issues = [];
    for (const [axisName, value, maxVal] of [
      ["X", x, limit.x],
      ["Y", y, limit.y],
      ["Z", z, limit.z],
    ]) {
      if (value < minAxis) {
        issues.push(`${axisName} axis (${value} mm) is below the synthetic minimum of ${minAxis} mm.`);
      }
      if (value > maxVal) {
        issues.push(`${axisName} axis (${value} mm) exceeds the synthetic envelope limit of ${maxVal} mm.`);
      }
    }

    const printable = issues.length === 0;
    const clearanceMm = {
      x: WorkshopRules.roundMm(limit.x - x),
      y: WorkshopRules.roundMm(limit.y - y),
      z: WorkshopRules.roundMm(limit.z - z),
    };
    const boundingBoxVolumeCm3 = Number(((x * y * z) / 1000).toFixed(3));

    let syntheticQuote = null;
    if (printable) {
      const unitPriceCents = material.setupCents + Math.ceil(boundingBoxVolumeCm3 * material.rateCentsPerCm3);
      const totalPriceCents = unitPriceCents * quantity;
      const estimatedLeadDays = material.baseLeadDays + (quantity > 10 ? 2 : quantity > 3 ? 1 : 0);
      syntheticQuote = {
        isSynthetic: true,
        quoteLabel: "SYNTHETIC DEMO QUOTE — NOT A COMMERCIAL OFFER",
        formulaNote: "Deterministic synthetic envelope formula: setupCents + ceil(boundingBoxVolumeCm3 * rateCentsPerCm3)",
        currency: "USD",
        materialId: material.id,
        materialName: material.name,
        quantity,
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
      syntheticProfileId: WorkshopRules.SYNTHETIC_PROFILE_ID,
      syntheticNotice: WorkshopRules.PAGE_FACTS.syntheticDisclaimer,
      printable,
      issues,
      dimensionsMm: { x, y, z },
      envelopeLimitMm: { ...limit },
      minAxisMm: minAxis,
      clearanceMm,
      boundingBoxVolumeCm3,
      syntheticQuote,
    };
  }
}
