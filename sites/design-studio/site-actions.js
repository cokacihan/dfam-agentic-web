import { App } from "./script.js";

/**
 * Registers Synthetic STL Design Studio operations for the local assistant.
 */
class SiteActions {
  static registerActions(actions) {
    actions.register(SiteActions.readStateAction());
    actions.register(SiteActions.readDesignRulesAction());
    actions.register(SiteActions.selectSampleAction());
    actions.register(SiteActions.setInspectionOptionsAction());
  }

  static readDesignRulesAction() {
    return {
      name: "get_design_rules",
      description:
        "Read sourced DfAM design rules with ruleId, numeric limit, evidenceType, scope, material, condition, sources[] DOIs, and sourceMatchStatus (found_in_source or not_retrieved).",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: SiteActions.readDesignRules,
    };
  }

  static readDesignRules() {
    return App.page.getDesignRules();
  }

  static readStateAction() {
    return {
      name: "get_design_state",
      description:
        "Read synthetic STL catalog, selected unit and orientation, full mesh analysis (bounds, watertightness, signed volume with volumeReliable, 6-orientation overhang comparison, notMeasured notes), version, and partner workshop link.",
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

  static selectSampleAction() {
    return {
      name: "select_sample_stl",
      description:
        "Call it only when the visitor asks to load or switch to a built-in synthetic STL sample on the page. Runs full deterministic mesh analysis and returns the updated state.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["sampleId"],
        properties: {
          sampleId: {
            type: "string",
            enum: App.page.catalogIds(),
            description: "Synthetic STL sample ID from website_get_design_state.",
          },
          unit: {
            type: "string",
            enum: App.page.unitIds(),
            description: "Optional STL coordinate unit (mm, cm, or in).",
          },
          orientationId: {
            type: "string",
            enum: App.page.orientationIds(),
            description: "Optional canonical build orientation.",
          },
          nominalSliceStepMm: {
            type: "number",
            enum: App.page.sliceStepOptions(),
            description: "Optional synthetic nominal slice step in mm (0.1, 0.2, or 0.3).",
          },
        },
      },
      execute: SiteActions.selectSample,
    };
  }

  static selectSample(args) {
    return App.page.selectSampleAsync(args.sampleId, {
      unit: args.unit,
      orientationId: args.orientationId,
      nominalSliceStepMm: args.nominalSliceStepMm,
    });
  }

  static setInspectionOptionsAction() {
    return {
      name: "set_inspection_options",
      description:
        "Call it only when the visitor asks to change the coordinate unit (mm, cm, in) or build orientation on the currently loaded STL mesh without changing the part.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          unit: {
            type: "string",
            enum: App.page.unitIds(),
            description: "STL coordinate unit (mm, cm, or in).",
          },
          orientationId: {
            type: "string",
            enum: App.page.orientationIds(),
            description: "Canonical build orientation.",
          },
          nominalSliceStepMm: {
            type: "number",
            enum: App.page.sliceStepOptions(),
            description: "Synthetic nominal slice step in mm (0.1, 0.2, or 0.3).",
          },
        },
      },
      execute: SiteActions.setInspectionOptions,
    };
  }

  static setInspectionOptions(args) {
    return App.page.setInspectionOptionsAsync(args);
  }
}

export const registerActions = SiteActions.registerActions;
