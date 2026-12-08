import { WorkshopRules } from "../js/workshop-rules.js";

/**
 * Shares Synthetic Additive Workshop read actions with authorized partner callers
 * through the cross-origin action bridge.
 *
 * Runs inside a hidden iframe on the workshop origin and never touches page state.
 */
class BridgeActions {
  static CALLERS = [
    "http://127.0.0.1:8080",
  ];

  static registerActions(actions) {
    actions.register(BridgeActions.readStateAction());
    actions.register(BridgeActions.evaluateQuoteAction());
  }

  static readStateAction() {
    return {
      name: "get_workshop_state",
      description:
        "Read synthetic envelope limits, synthetic materials, and synthetic disclaimer for the workshop. Changes nothing.",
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
      syntheticProfileId: WorkshopRules.SYNTHETIC_PROFILE_ID,
      syntheticDisclaimer: WorkshopRules.PAGE_FACTS.syntheticDisclaimer,
      workshopUrl: WorkshopRules.PAGE_FACTS.workshopUrl,
      envelopeLimitMm: { ...WorkshopRules.ENVELOPE_LIMIT_MM },
      minAxisMm: WorkshopRules.MIN_AXIS_MM,
      maxQuantity: WorkshopRules.MAX_QUANTITY,
      materials: WorkshopRules.listMaterials(),
    };
  }

  static evaluateQuoteAction() {
    return {
      name: "evaluate_printability_quote",
      description:
        "Deterministically check whether bounding-box dimensions (mm) fit the synthetic envelope and compute an explicitly labeled synthetic demo quote without changing page state.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.CALLERS,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["sizeXmm", "sizeYmm", "sizeZmm"],
        properties: {
          sizeXmm: {
            type: "number",
            minimum: 0.001,
            maximum: 5000,
            description: "Bounding-box X size in millimeters.",
          },
          sizeYmm: {
            type: "number",
            minimum: 0.001,
            maximum: 5000,
            description: "Bounding-box Y size in millimeters.",
          },
          sizeZmm: {
            type: "number",
            minimum: 0.001,
            maximum: 5000,
            description: "Bounding-box Z size in millimeters.",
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
