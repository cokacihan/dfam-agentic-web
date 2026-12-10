import { WorkshopRules } from "../js/workshop-rules.js";

/**
 * Shares Synthetic Precision Workshop read actions with authorized partner callers
 * through the cross-origin action bridge.
 *
 * Runs inside a hidden iframe on the workshop origin and never touches page state.
 */
class BridgeActions {
  static CALLERS = [
  "http://127.0.0.1:8080"
];

  static registerActions(actions) {
    actions.register(BridgeActions.readStateAction());
    actions.register(BridgeActions.evaluateQuoteAction());
  }

  static readStateAction() {
    return {
      name: "get_workshop_state",
      description:
        "Read synthetic envelope limits, synthetic materials with true-volume and orientation rates, sourced DfAM rules, notMeasured notes, and synthetic disclaimer. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.CALLERS,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: BridgeActions.readState,
    };
  }

  static readState() {
    return {
      isSynthetic: true,
      workshopId: WorkshopRules.WORKSHOP_CONFIG.workshopId,
      siteTitle: WorkshopRules.PAGE_FACTS.siteTitle,
      syntheticProfileId: WorkshopRules.SYNTHETIC_PROFILE_ID,
      syntheticDisclaimer: WorkshopRules.PAGE_FACTS.syntheticDisclaimer,
      workshopUrl: WorkshopRules.PAGE_FACTS.workshopUrl,
      envelopeLimitMm: { ...WorkshopRules.ENVELOPE_LIMIT_MM },
      minAxisMm: WorkshopRules.MIN_AXIS_MM,
      maxQuantity: WorkshopRules.MAX_QUANTITY,
      orientations: WorkshopRules.orientationIds(),
      materials: WorkshopRules.listMaterials(),
      minWallRuleId: WorkshopRules.MIN_WALL_RULE_ID,
      overhangRuleId: WorkshopRules.OVERHANG_RULE_ID,
      designRules: WorkshopRules.listDesignRulesCompact(),
      notMeasured: { ...WorkshopRules.NOT_MEASURED_NOTES },
    };
  }

  static evaluateQuoteAction() {
    return {
      name: "evaluate_printability_quote",
      description:
        "Deterministically check envelope fit, mesh volume reliability, and sourced wall rule, and compute a synthetic demo quote without changing page state. Required numeric fields MUST be explicitly supplied; never guess or substitute defaults.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.CALLERS,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["sizeXmm", "sizeYmm", "sizeZmm", "volumeCm3", "volumeReliable"],
        properties: {
          sizeXmm: {
            type: "number",
            minimum: 0.001,
            maximum: 5000,
            description: "Oriented X size in millimeters (REQUIRED; never guess or assume defaults).",
          },
          sizeYmm: {
            type: "number",
            minimum: 0.001,
            maximum: 5000,
            description: "Oriented Y size in millimeters (REQUIRED; never guess or assume defaults).",
          },
          sizeZmm: {
            type: "number",
            minimum: 0.001,
            maximum: 5000,
            description: "Oriented Z build height in millimeters (REQUIRED; never guess or assume defaults).",
          },
          volumeCm3: {
            type: "number",
            minimum: 0,
            maximum: 100000,
            description: "True signed mesh volume in cm3 (REQUIRED; pass 0 when volumeReliable is false; never guess).",
          },
          volumeReliable: {
            type: "boolean",
            description: "True only when the STL is a closed outward-oriented watertight mesh (REQUIRED; never guess).",
          },
          orientationId: {
            type: "string",
            enum: WorkshopRules.orientationIds(),
            description: "Selected canonical build orientation.",
          },
          overhangAreaMm2: {
            type: "number",
            minimum: 0,
            maximum: 50000000,
            description: "Unsupported overhang area excluding the build plate in mm2.",
          },
          supportVolumeCm3: {
            type: "number",
            minimum: 0,
            maximum: 100000,
            description: "Optional estimated projected column support volume in cm3.",
          },
          minWallThicknessMm: {
            type: "number",
            minimum: 0.001,
            maximum: 5000,
            description: "Optional measured BVH minimum wall thickness in mm for sourced DfAM rule checks.",
          },
          layerCount: {
            type: "integer",
            minimum: 1,
            maximum: 1000000,
            description: "Optional synthetic nominal layer count.",
          },
          materialId: {
            type: "string",
            enum: WorkshopRules.materialIds(),
            description: "Synthetic material ID from website_get_workshop_state.",
          },
          quantity: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Quantity of parts (1 to 100).",
          },
        },
      },
      execute: BridgeActions.evaluateQuote,
    };
  }

  static evaluateQuote(args) {
    return WorkshopRules.evaluatePrintabilityAndQuote(args);
  }
}

export const registerActions = BridgeActions.registerActions;
