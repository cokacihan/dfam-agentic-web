/**
 * Pure deterministic synthetic printability and quote rules for the workshop.
 *
 * Phase 2 scope:
 * - Evaluates oriented bounding-box fit against a synthetic 250 x 250 x 250 mm envelope
 * - Requires a reliable watertight mesh volume (volumeReliable === true) to issue a quote
 * - Computes explicitly labeled synthetic demo quotes from TRUE MESH VOLUME and ORIENTATION
 *   (build height + non-build-plate overhang area), NOT bounding-box volume
 * - Emits single-line "notMeasured" disclosures for every output group
 *
 * Contains no real machine, laser, or manufacturing process parameters.
 */
export class WorkshopRules {
  static SYNTHETIC_PROFILE_ID = "SYNTHETIC_VOLUME_ORIENTATION_250";

  static ENVELOPE_LIMIT_MM = Object.freeze({ x: 250, y: 250, z: 250 });

  static MIN_AXIS_MM = 2;

  static MAX_INPUT_MM = 5000;

  static MAX_OVERHANG_MM2 = 50_000_000;

  static MAX_QUANTITY = 100;

  // Small rounding headroom (cm^3) when validating that true mesh volume <= oriented bounding-box volume.
  static VOLUME_BOUND_TOLERANCE_CM3 = 0.05;

  static SUPPORTED_ORIENTATIONS = Object.freeze([
    "+Z_UP",
    "-Z_UP",
    "+Y_UP",
    "-Y_UP",
    "+X_UP",
    "-X_UP",
  ]);

  static SYNTHETIC_MATERIALS = Object.freeze({
    synthetic_polymer_standard: Object.freeze({
      id: "synthetic_polymer_standard",
      name: "Synthetic Standard Polymer (Demo)",
      setupCents: 600,
      rateCentsPerCm3: 22,
      heightRateCentsPerMm: 4,
      overhangRateCentsPerCm2: 6,
      baseLeadDays: 2,
    }),
    synthetic_resin_detail: Object.freeze({
      id: "synthetic_resin_detail",
      name: "Synthetic Detail Resin (Demo)",
      setupCents: 950,
      rateCentsPerCm3: 38,
      heightRateCentsPerMm: 7,
      overhangRateCentsPerCm2: 10,
      baseLeadDays: 3,
    }),
  });

  static PAGE_FACTS = Object.freeze({
    siteTitle: "Synthetic Additive Workshop",
    syntheticDisclaimer:
      "All envelope limits and quotes on this site are deterministic synthetic demo calculations based on true mesh volume and orientation. No real machine, laser, or manufacturing process parameters are used.",
    workshopUrl: "http://localhost:8081/",
  });

  static NOT_MEASURED_NOTES = Object.freeze({
    envelopeFit:
      "Not measured: Minimum wall thickness, trapped internal volumes, warping risk, and machine keep-out zones are not checked.",
    volumeAndOrientation:
      "Not measured: Support structure material volume, slicer infill density, and multi-part tray nesting are not computed.",
    quote:
      "Not measured: Real machine or laser parameters, post-processing labor, live queue load, taxes, and shipping are not included.",
  });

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
      baseLeadDays: item.baseLeadDays,
      isSynthetic: true,
    }));
  }

  /**
   * Evaluate deterministic synthetic printability and quote from oriented dimensions,
   * true mesh volume (with volumeReliable check), and orientation overhang area.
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
      const unitPriceCents = setupCents + volumeCostCents + heightCostCents + overhangCostCents;
      const totalPriceCents = unitPriceCents * quantity;
      const estimatedLeadDays = material.baseLeadDays
        + (z > 120 ? 1 : 0)
        + (quantity > 10 ? 2 : quantity > 3 ? 1 : 0);

      syntheticQuote = {
        isSynthetic: true,
        pricingBasis: "true_mesh_volume_and_orientation",
        quoteLabel: "SYNTHETIC DEMO QUOTE — NOT A COMMERCIAL OFFER",
        formulaNote:
          "Deterministic synthetic true-volume & orientation formula: setup + ceil(volumeCm3 * ratePerCm3) + ceil(buildHeightMm * heightRatePerMm) + ceil(overhangAreaCm2 * overhangRatePerCm2)",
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
      syntheticQuote,
      notMeasured: { ...WorkshopRules.NOT_MEASURED_NOTES },
    };
  }
}
