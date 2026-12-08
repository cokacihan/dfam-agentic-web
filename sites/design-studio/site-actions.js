import { App } from "./script.js";

/**
 * Registers Synthetic STL Design Studio operations for the local assistant.
 */
class SiteActions {
  static registerActions(actions) {
    actions.register(SiteActions.readStateAction());
    actions.register(SiteActions.selectSampleAction());
  }

  static readStateAction() {
    return {
      name: "get_design_state",
      description:
        "Read the synthetic STL catalog, the active STL part's measured bounding box (sizeMm, minMm, maxMm, triangleCount, format), version, and the partner workshop link. Call before answering about the active part or asking the partner workshop.",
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
        "Call it only when the visitor asks to load or switch to a built-in synthetic STL sample on the page. Computes and displays its deterministic bounding box. Returns the updated state.",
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
        },
      },
      execute: SiteActions.selectSample,
    };
  }

  static selectSample(args) {
    return App.page.selectSample(args.sampleId);
  }
}

export const registerActions = SiteActions.registerActions;
