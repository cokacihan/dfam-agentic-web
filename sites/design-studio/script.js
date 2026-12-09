import {
  analyzeStlGeometry,
  CANONICAL_ORIENTATIONS,
  STL_THRESHOLDS,
  SUPPORTED_UNITS,
  SYNTHETIC_STL_SAMPLES,
} from "./js/stl-bounding-box.js";
import { StlViewer } from "./js/stl-viewer.js";

/**
 * Interactive controller for the Synthetic STL Design Studio page.
 *
 * Performs deterministic STL mesh analysis without any AI provider key, and exports
 * App.page so site-actions.js wraps the exact same page functions.
 */
class DesignStudioPage {
  constructor() {
    this.version = 0;
    this.selectedUnit = "mm";
    this.selectedOrientationId = null;
    this.activePayload = null;
    this.activePart = null;
    this.viewer = typeof window !== "undefined"
      ? new StlViewer({
        containerEl: document.getElementById("viewer-canvas-wrap"),
        statusEl: document.getElementById("viewer-status"),
        resetBtn: document.getElementById("reset-view-btn"),
      })
      : null;
    this.init();
    if (this.viewer) {
      void this.viewer.mount();
    }
  }

  /**
   * Populate sample, unit, and orientation selectors; bind UI handlers; analyze initial sample.
   */
  init() {
    const sampleSelect = document.getElementById("sample-select");
    sampleSelect.replaceChildren(
      ...Object.values(SYNTHETIC_STL_SAMPLES).map((s) => new Option(s.name, s.id)),
    );

    const unitSelect = document.getElementById("unit-select");
    unitSelect.replaceChildren(
      ...Object.values(SUPPORTED_UNITS).map((u) => new Option(u.label, u.id)),
    );
    unitSelect.value = this.selectedUnit;

    const orientSelect = document.getElementById("orientation-select");
    orientSelect.replaceChildren(
      ...CANONICAL_ORIENTATIONS.map((o) => new Option(o.label, o.id)),
    );

    const initialId = "calibration_cube_20mm";
    sampleSelect.value = initialId;
    this.selectSample(initialId, { unit: "mm" });
    this.version = 0;

    document.getElementById("load-sample-btn").addEventListener("click", () => {
      const sampleId = document.getElementById("sample-select").value;
      const unit = document.getElementById("unit-select").value || this.selectedUnit;
      const result = this.selectSample(sampleId, { unit });
      if (!result.ok) {
        this.showError(result.reason);
      }
    });

    unitSelect.addEventListener("change", () => {
      const result = this.setInspectionOptions({ unit: unitSelect.value });
      if (!result.ok) {
        this.showError(result.reason);
      }
    });

    orientSelect.addEventListener("change", () => {
      const result = this.setInspectionOptions({ orientationId: orientSelect.value });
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
      const result = this.inspectCustomStl(buffer, file.name, {
        unit: document.getElementById("unit-select").value || this.selectedUnit,
      });
      if (!result.ok) {
        this.showError(result.reason);
      }
    });

    document.getElementById("ascii-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const label = document.getElementById("ascii-name-input").value.trim() || "Custom ASCII STL";
      const text = document.getElementById("ascii-stl-input").value;
      const result = this.inspectCustomStl(text, label, {
        unit: document.getElementById("unit-select").value || this.selectedUnit,
      });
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
   * List supported coordinate unit IDs.
   *
   * @returns {string[]}
   */
  unitIds() {
    return Object.keys(SUPPORTED_UNITS);
  }

  /**
   * List supported canonical orientation IDs.
   *
   * @returns {string[]}
   */
  orientationIds() {
    return CANONICAL_ORIENTATIONS.map((o) => o.id);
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
   * Return plain JSON copy of the active part analysis, selected unit/orientation,
   * synthetic catalog, and partner link.
   *
   * @returns {object}
   */
  getState() {
    const linkEl = document.getElementById("workshop-link");
    const href = linkEl.getAttribute("href") || "http://localhost:8081/";
    return structuredClone({
      isSyntheticCatalog: true,
      selectedUnit: this.selectedUnit,
      selectedOrientationId: this.selectedOrientationId,
      maxTriangles: STL_THRESHOLDS.MAX_TRIANGLES,
      units: Object.values(SUPPORTED_UNITS),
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
   * Select a built-in synthetic STL sample and run deterministic Phase 2 geometry analysis.
   * Never moves focus.
   *
   * @param {string} sampleId
   * @param {object} [options]
   * @returns {object}
   */
  selectSample(sampleId, options = {}) {
    const sample = SYNTHETIC_STL_SAMPLES[sampleId];
    if (!sample) {
      return {
        ok: false,
        reason: `Unknown synthetic STL sample "${sampleId}".`,
        field: "sampleId",
      };
    }
    const unit = options.unit ?? this.selectedUnit;
    const orientationId = options.orientationId ?? null;
    const analysis = analyzeStlGeometry(sample.payload, { unit, orientationId });
    if (!analysis.ok) {
      return analysis;
    }

    this.activePayload = sample.payload;
    this.selectedUnit = analysis.boundsInSelectedUnit.unit;
    this.selectedOrientationId = analysis.selectedOrientationId;
    this.activePart = {
      id: sample.id,
      name: sample.name,
      sourceLabel: "Built-in synthetic test solid",
      isSynthetic: true,
      boundingBox: analysis,
      analysis,
    };
    this.version += 1;
    document.getElementById("sample-select").value = sample.id;
    document.getElementById("unit-select").value = this.selectedUnit;
    document.getElementById("orientation-select").value = this.selectedOrientationId;
    this.clearError();
    this.renderMeasurement();
    return {
      ok: true,
      version: this.version,
      selectedUnit: this.selectedUnit,
      selectedOrientationId: this.selectedOrientationId,
      activePart: structuredClone(this.activePart),
    };
  }

  /**
   * Update coordinate unit and/or build orientation on the currently loaded STL payload.
   * Never moves focus or mutates state on refusal.
   *
   * @param {object} [options]
   * @returns {object}
   */
  setInspectionOptions(options = {}) {
    if (!this.activePayload || !this.activePart) {
      return { ok: false, reason: "No active STL mesh is loaded.", field: "stl" };
    }
    const unit = options.unit ?? this.selectedUnit;
    const orientationId = options.orientationId ?? this.selectedOrientationId;
    const analysis = analyzeStlGeometry(this.activePayload, { unit, orientationId });
    if (!analysis.ok) {
      return analysis;
    }

    this.selectedUnit = analysis.boundsInSelectedUnit.unit;
    this.selectedOrientationId = analysis.selectedOrientationId;
    this.activePart = {
      ...this.activePart,
      boundingBox: analysis,
      analysis,
    };
    this.version += 1;
    document.getElementById("unit-select").value = this.selectedUnit;
    document.getElementById("orientation-select").value = this.selectedOrientationId;
    this.clearError();
    this.renderMeasurement();
    return {
      ok: true,
      version: this.version,
      selectedUnit: this.selectedUnit,
      selectedOrientationId: this.selectedOrientationId,
      activePart: structuredClone(this.activePart),
    };
  }

  /**
   * Measure a user-supplied ASCII or Binary STL payload without modifying state on failure.
   *
   * @param {ArrayBuffer|Uint8Array|string} payload
   * @param {string} partLabel
   * @param {object} [options]
   * @returns {object}
   */
  inspectCustomStl(payload, partLabel = "Custom STL", options = {}) {
    const unit = options.unit ?? this.selectedUnit;
    const orientationId = options.orientationId ?? null;
    const analysis = analyzeStlGeometry(payload, { unit, orientationId });
    if (!analysis.ok) {
      return analysis;
    }
    const cleanName = String(partLabel || "Custom STL").trim().slice(0, 80) || "Custom STL";
    this.activePayload = payload;
    this.selectedUnit = analysis.boundsInSelectedUnit.unit;
    this.selectedOrientationId = analysis.selectedOrientationId;
    this.activePart = {
      id: "custom_stl",
      name: cleanName,
      sourceLabel: "Local browser STL inspection",
      isSynthetic: false,
      boundingBox: analysis,
      analysis,
    };
    this.version += 1;
    document.getElementById("unit-select").value = this.selectedUnit;
    document.getElementById("orientation-select").value = this.selectedOrientationId;
    this.clearError();
    this.renderMeasurement();
    return {
      ok: true,
      version: this.version,
      selectedUnit: this.selectedUnit,
      selectedOrientationId: this.selectedOrientationId,
      activePart: structuredClone(this.activePart),
    };
  }

  /**
   * Render Phase 2 analysis results and single-line "notMeasured" notes to the DOM.
   */
  renderMeasurement() {
    const part = this.activePart;
    const a = part.analysis;
    const u = a.boundsInSelectedUnit;
    const wt = a.watertightness;
    const vol = a.volume;
    const sel = a.selectedOrientation;

    document.getElementById("part-name").textContent = part.name;
    document.getElementById("part-source").textContent = part.sourceLabel;
    document.getElementById("stl-format").textContent = a.format.toUpperCase();
    document.getElementById("triangle-count").textContent = String(a.triangleCount);
    document.getElementById("note-mesh").textContent = a.notMeasured.mesh;

    document.getElementById("selected-unit-label").textContent = `Selected unit: ${u.unitLabel}`;
    document.getElementById("unit-bounds-size").textContent =
      `Size in ${u.unit}: ${u.size.x} x ${u.size.y} x ${u.size.z} ${u.unit} (Min: (${u.min.x}, ${u.min.y}, ${u.min.z}), Max: (${u.max.x}, ${u.max.y}, ${u.max.z}))`;
    document.getElementById("bbox-min").textContent = `(${a.minMm.x}, ${a.minMm.y}, ${a.minMm.z})`;
    document.getElementById("bbox-max").textContent = `(${a.maxMm.x}, ${a.maxMm.y}, ${a.maxMm.z})`;
    document.getElementById("bbox-size").textContent = `${a.sizeMm.x} x ${a.sizeMm.y} x ${a.sizeMm.z} mm`;
    document.getElementById("note-bounds").textContent = a.notMeasured.unitsAndBounds;

    document.getElementById("watertight-status").textContent = wt.isWatertight
      ? "WATERTIGHT (closed 2-manifold mesh)"
      : "NOT WATERTIGHT (open or non-manifold edges found)";
    document.getElementById("watertight-edges").textContent =
      `Matched pairs: ${wt.matchedEdgePairs} · Open edges: ${wt.openBoundaryEdges} · Non-manifold: ${wt.nonManifoldEdges} · Conflicting winding: ${wt.conflictingWindingEdges} · Degenerate tris: ${wt.degenerateTriangleCount}`;
    document.getElementById("note-watertight").textContent = a.notMeasured.watertightness;

    document.getElementById("volume-status").textContent = vol.volumeReliable
      ? `RELIABLE TRUE VOLUME: ${vol.volumeCm3} cm3 (${vol.volumeMm3} mm3)`
      : "UNRELIABLE VOLUME (volumeReliable = false; true volume null)";
    document.getElementById("volume-signed").textContent =
      `Raw signed volume: ${vol.signedVolumeCm3} cm3 (${vol.signedVolumeMm3} mm3) · BBox volume: ${vol.boundingBoxVolumeCm3} cm3`;
    document.getElementById("volume-reason").textContent = vol.volumeReliabilityReason;
    document.getElementById("note-volume").textContent = a.notMeasured.volume;

    document.getElementById("selected-orientation-summary").textContent =
      `Selected: ${sel.id} — ${sel.label} (Oriented X x Y x Z: ${sel.orientedSizeMm.x} x ${sel.orientedSizeMm.y} x ${sel.orientedSizeMm.z} mm)`;
    document.getElementById("overhang-area").textContent =
      `Unsupported overhang excl. base (>45 deg): ${sel.overhangAreaMm2} mm2 (${sel.overhangAreaCm2} cm2, ${sel.overhangTriangleCount} tris)`;
    document.getElementById("base-contact-area").textContent =
      `Build-plate contact area (excluded): ${sel.baseContactAreaMm2} mm2 (${sel.baseContactAreaCm2} cm2)`;
    document.getElementById("note-overhang").textContent = a.notMeasured.overhang;

    const tbody = document.getElementById("orientation-table-body");
    const rows = a.orientations.map((orient) => {
      const tr = document.createElement("tr");
      const tdId = document.createElement("td");
      tdId.textContent = orient.label;
      const tdSize = document.createElement("td");
      tdSize.textContent = `${orient.orientedSizeMm.x} x ${orient.orientedSizeMm.y} x ${orient.orientedSizeMm.z}`;
      const tdHeight = document.createElement("td");
      tdHeight.textContent = String(orient.buildHeightMm);
      const tdBase = document.createElement("td");
      tdBase.textContent = String(orient.baseContactAreaMm2);
      const tdOverhang = document.createElement("td");
      tdOverhang.textContent = String(orient.overhangAreaMm2);
      const tdStatus = document.createElement("td");
      const badges = [];
      if (orient.isRecommended) badges.push("Recommended");
      if (orient.isSelected) badges.push("Selected");
      tdStatus.textContent = badges.join(", ") || "—";
      tr.append(tdId, tdSize, tdHeight, tdBase, tdOverhang, tdStatus);
      return tr;
    });
    tbody.replaceChildren(...rows);
    document.getElementById("note-orientations").textContent = a.notMeasured.orientations;
    this.viewer?.update(this.activePayload, this.selectedUnit, this.selectedOrientationId);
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
