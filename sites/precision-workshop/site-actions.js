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

  static quoteInputSchema() {
    return {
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
          enum: App.page.orientationIds(),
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
          description: "Optional estimated projected support volume in cm3.",
        },
        minWallThicknessMm: {
          type: "number",
          minimum: 0.001,
          maximum: 5000,
          description: "Optional measured BVH minimum wall thickness in mm.",
        },
        layerCount: {
          type: "integer",
          minimum: 1,
          maximum: 1000000,
          description: "Optional synthetic nominal layer count.",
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
    };
  }

  static readStateAction() {
    return {
      name: "get_workshop_state",
      description:
        "Read synthetic envelope limits, synthetic materials and volume/orientation rates, current calculator inputs, latest evaluation, notMeasured notes, and version.",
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
        "Deterministically check envelope fit and mesh volume reliability, and compute a synthetic demo quote without changing page state. All required numeric fields MUST come explicitly from the request; never guess or substitute defaults.",
      effect: "read",
      inputSchema: SiteActions.quoteInputSchema(),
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
        "Call it only when the visitor asks to update the calculator on the page with oriented dimensions, true mesh volume, volumeReliable, orientation, overhang area, material, and quantity.",
      effect: "write",
      inputSchema: SiteActions.quoteInputSchema(),
      execute: SiteActions.setCalculator,
    };
  }

  static setCalculator(args) {
    return App.page.applyCalculatorEvaluation(args);
  }
}

export const registerActions = SiteActions.registerActions;
