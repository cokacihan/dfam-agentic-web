import { App } from "./script.js";

/**
 * Registers Synthetic Additive Workshop operations for the local assistant.
 */
class SiteActions {
  static registerActions(actions) {
    actions.register(SiteActions.readStateAction());
    actions.register(SiteActions.evaluateQuoteAction());
    actions.register(SiteActions.setCalculatorAction());
  }

  static readStateAction() {
    return {
      name: "get_workshop_state",
      description:
        "Read synthetic envelope limits, synthetic materials, current calculator inputs, latest evaluation, and version. Call before answering about workshop limits or current calculator state.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: SiteActions.readState,
    };
  }

  static readState() {
    return App.page.getState();
  }

  static evaluateQuoteAction() {
    return {
      name: "evaluate_printability_quote",
      description:
        "Deterministically check whether bounding-box dimensions (mm) fit the synthetic envelope and compute an explicitly labeled synthetic demo quote without changing page state.",
      effect: "read",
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
            enum: App.page.materialIds(),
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
      execute: SiteActions.evaluateQuote,
    };
  }

  static evaluateQuote(args) {
    return App.page.evaluateQuote(args);
  }

  static setCalculatorAction() {
    return {
      name: "set_calculator_dimensions",
      description:
        "Call it only when the visitor asks to update the calculator on the page with bounding-box dimensions, synthetic material, and quantity. Returns the updated evaluation or ok false.",
      effect: "write",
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
            enum: App.page.materialIds(),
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
      execute: SiteActions.setCalculator,
    };
  }

  static setCalculator(args) {
    return App.page.applyCalculatorEvaluation(args);
  }
}

export const registerActions = SiteActions.registerActions;
