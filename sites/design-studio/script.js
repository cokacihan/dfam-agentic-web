import { computeStlBoundingBox, SYNTHETIC_STL_SAMPLES } from "./js/stl-bounding-box.js";

/**
 * Interactive controller for the Synthetic STL Design Studio page.
 *
 * Measures STL bounding boxes deterministically without any AI provider key, and
 * exports App.page so site-actions.js wraps the exact same page functions.
 */
class DesignStudioPage {
  constructor() {
    this.version = 0;
    this.activePart = null;
    this.init();
  }

  /**
   * Populate synthetic sample options, bind UI handlers, and measure the initial sample.
   */
  init() {
    const select = document.getElementById("sample-select");
    const options = [];
    for (const sample of Object.values(SYNTHETIC_STL_SAMPLES)) {
      options.push(new Option(sample.name, sample.id));
    }
    select.replaceChildren(...options);

    const initialId = "calibration_cube_20mm";
    select.value = initialId;
    this.selectSample(initialId);
    this.version = 0;

    document.getElementById("load-sample-btn").addEventListener("click", () => {
      const sampleId = document.getElementById("sample-select").value;
      const result = this.selectSample(sampleId);
      if (!result.ok) {
        this.showError(result.reason);
      }
    });

    document.getElementById("stl-file-input").addEventListener("change", async (event) => {
      const file = event.target?.files?.[0];
      if (!file) {
        return;
      }
      const buffer = await file.arrayBuffer();
      const result = this.inspectCustomStl(buffer, file.name);
      if (!result.ok) {
        this.showError(result.reason);
      }
    });

    document.getElementById("ascii-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const label = document.getElementById("ascii-name-input").value.trim() || "Custom ASCII STL";
      const text = document.getElementById("ascii-stl-input").value;
      const result = this.inspectCustomStl(text, label);
      if (!result.ok) {
        this.showError(result.reason);
      }
    });
  }

  /**
   * List built-in synthetic STL sample IDs.
   *
   * @returns {string[]}
   */
  catalogIds() {
    return Object.keys(SYNTHETIC_STL_SAMPLES);
  }

  /**
   * Return metadata for all built-in synthetic STL samples.
   *
   * @returns {object[]}
   */
  getCatalog() {
    return Object.values(SYNTHETIC_STL_SAMPLES).map((sample) => ({
      id: sample.id,
      name: sample.name,
      description: sample.description,
      isSynthetic: sample.isSynthetic,
    }));
  }

  /**
   * Return plain JSON copy of the active part measurement, synthetic catalog, and partner link.
   *
   * @returns {object}
   */
  getState() {
    const linkEl = document.getElementById("workshop-link");
    const href = linkEl.getAttribute("href") || "http://localhost:8081/";
    return structuredClone({
      isSyntheticCatalog: true,
      catalog: this.getCatalog(),
      activePart: this.activePart,
      partnerWorkshop: {
        name: linkEl.textContent.trim() || "Synthetic Additive Workshop",
        url: linkEl.href || href,
      },
      version: this.version,
    });
  }

  /**
   * Select a built-in synthetic STL sample and compute its bounding box deterministically.
   * Never moves focus.
   *
   * @param {string} sampleId
   * @returns {object}
   */
  selectSample(sampleId) {
    const sample = SYNTHETIC_STL_SAMPLES[sampleId];
    if (!sample) {
      return {
        ok: false,
        reason: `Unknown synthetic STL sample "${sampleId}".`,
        field: "sampleId",
      };
    }
    const bbox = computeStlBoundingBox(sample.payload);
    if (!bbox.ok) {
      return bbox;
    }
    this.activePart = {
      id: sample.id,
      name: sample.name,
      sourceLabel: "Built-in synthetic test solid",
      isSynthetic: true,
      boundingBox: bbox,
    };
    this.version += 1;
    document.getElementById("sample-select").value = sample.id;
    this.clearError();
    this.renderMeasurement();
    return {
      ok: true,
      version: this.version,
      activePart: structuredClone(this.activePart),
    };
  }

  /**
   * Measure a user-supplied ASCII or Binary STL payload without modifying state on failure.
   *
   * @param {ArrayBuffer|Uint8Array|string} payload
   * @param {string} partLabel
   * @returns {object}
   */
  inspectCustomStl(payload, partLabel = "Custom STL") {
    const bbox = computeStlBoundingBox(payload);
    if (!bbox.ok) {
      return bbox;
    }
    const cleanName = String(partLabel || "Custom STL").trim().slice(0, 80) || "Custom STL";
    this.activePart = {
      id: "custom_stl",
      name: cleanName,
      sourceLabel: "Local browser STL inspection",
      isSynthetic: false,
      boundingBox: bbox,
    };
    this.version += 1;
    this.clearError();
    this.renderMeasurement();
    return {
      ok: true,
      version: this.version,
      activePart: structuredClone(this.activePart),
    };
  }

  /**
   * Render activePart bounding-box measurements to the DOM.
   */
  renderMeasurement() {
    const part = this.activePart;
    const bbox = part.boundingBox;
    document.getElementById("part-name").textContent = part.name;
    document.getElementById("part-source").textContent = part.sourceLabel;
    document.getElementById("stl-format").textContent = bbox.format.toUpperCase();
    document.getElementById("triangle-count").textContent = String(bbox.triangleCount);
    document.getElementById("bbox-min").textContent =
      `(${bbox.minMm.x}, ${bbox.minMm.y}, ${bbox.minMm.z})`;
    document.getElementById("bbox-max").textContent =
      `(${bbox.maxMm.x}, ${bbox.maxMm.y}, ${bbox.maxMm.z})`;
    document.getElementById("bbox-size").textContent =
      `${bbox.sizeMm.x} x ${bbox.sizeMm.y} x ${bbox.sizeMm.z} mm`;
  }

  /**
   * Clear inline error banner without moving focus.
   */
  clearError() {
    const errEl = document.getElementById("stl-error");
    errEl.textContent = "";
    errEl.hidden = true;
  }

  /**
   * Display an inline error banner for invalid manual STL inputs.
   *
   * @param {string} reason
   */
  showError(reason) {
    const errEl = document.getElementById("stl-error");
    errEl.textContent = reason;
    errEl.hidden = false;
  }
}

export const App = {
  page: new DesignStudioPage(),
};
