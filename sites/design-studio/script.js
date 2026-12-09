import {
  ADVANCED_ANALYSIS_THRESHOLDS,
  analyzeStlGeometry,
  CANONICAL_ORIENTATIONS,
  STL_THRESHOLDS,
  SUPPORTED_UNITS,
  SYNTHETIC_STL_SAMPLES,
} from "./js/stl-bounding-box.js";
import { DesignRulesCatalog } from "./js/design-rules-loader.js";
import { StlViewer } from "./js/stl-viewer.js";

/**
 * Interactive controller for the Synthetic STL Design Studio page.
 *
 * Performs deterministic STL mesh analysis without any AI provider key (offloading
 * computation to a Web Worker when available in browsers), and exports App.page so
 * site-actions.js wraps the exact same page functions.
 */
class DesignStudioPage {
  constructor() {
    this.version = 0;
    this.selectedUnit = "mm";
    this.selectedOrientationId = null;
    this.selectedSliceStepMm = ADVANCED_ANALYSIS_THRESHOLDS.DEFAULT_NOMINAL_SLICE_STEP_MM;
    this.activePayload = null;
    this.activePart = null;
    this.worker = null;
    this.workerReqSeq = 0;
    this.pendingWorkerJobs = new Map();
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
   * Populate sample, unit, orientation, and synthetic slice-step selectors; bind UI handlers; analyze initial sample.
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

    const sliceSelect = document.getElementById("slice-step-select");
    if (sliceSelect) {
      sliceSelect.replaceChildren(
        ...ADVANCED_ANALYSIS_THRESHOLDS.SUPPORTED_SLICE_STEPS_MM.map((step) =>
          new Option(
            step === ADVANCED_ANALYSIS_THRESHOLDS.DEFAULT_NOMINAL_SLICE_STEP_MM
              ? `${step.toFixed(2)} mm (default, synthetic nominal)`
              : `${step.toFixed(2)} mm (synthetic nominal)`,
            String(step),
          )),
      );
      sliceSelect.value = String(this.selectedSliceStepMm);
    }

    const initialId = "calibration_cube_20mm";
    sampleSelect.value = initialId;
    this.selectSample(initialId, { unit: "mm", nominalSliceStepMm: this.selectedSliceStepMm });
    this.version = 0;
    this.renderDesignRules();

    document.getElementById("load-sample-btn").addEventListener("click", async () => {
      const sampleId = document.getElementById("sample-select").value;
      const unit = document.getElementById("unit-select").value || this.selectedUnit;
      const sliceVal = document.getElementById("slice-step-select")?.value;
      const result = await this.selectSampleAsync(sampleId, {
        unit,
        nominalSliceStepMm: sliceVal ? Number(sliceVal) : this.selectedSliceStepMm,
      });
      if (!result.ok) {
        this.showError(result.reason);
      }
    });

    const runAnalyzeAndScroll = async () => {
      const sampleId = document.getElementById("sample-select").value;
      const unit = document.getElementById("unit-select").value || this.selectedUnit;
      const sliceVal = document.getElementById("slice-step-select")?.value;
      const result = await this.selectSampleAsync(sampleId, {
        unit,
        nominalSliceStepMm: sliceVal ? Number(sliceVal) : this.selectedSliceStepMm,
      });
      if (!result.ok) {
        this.showError(result.reason);
      }
      if (typeof document !== "undefined") {
        const ws = document.getElementById("workspace");
        ws?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }
    };

    const heroAnalyzeBtn = document.getElementById("hero-analyze-btn");
    heroAnalyzeBtn?.addEventListener("click", runAnalyzeAndScroll);

    const navAnalyzeBtn = document.getElementById("nav-analyze-btn");
    navAnalyzeBtn?.addEventListener("click", runAnalyzeAndScroll);

    unitSelect.addEventListener("change", async () => {
      const result = await this.setInspectionOptionsAsync({ unit: unitSelect.value });
      if (!result.ok) {
        this.showError(result.reason);
      }
    });

    orientSelect.addEventListener("change", async () => {
      const result = await this.setInspectionOptionsAsync({ orientationId: orientSelect.value });
      if (!result.ok) {
        this.showError(result.reason);
      }
    });

    sliceSelect?.addEventListener("change", async () => {
      const result = await this.setInspectionOptionsAsync({
        nominalSliceStepMm: Number(sliceSelect.value),
      });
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
      const result = await this.inspectCustomStlAsync(buffer, file.name, {
        unit: document.getElementById("unit-select").value || this.selectedUnit,
        nominalSliceStepMm: this.selectedSliceStepMm,
      });
      if (!result.ok) {
        this.showError(result.reason);
      }
    });

    document.getElementById("ascii-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const label = document.getElementById("ascii-name-input").value.trim() || "Custom ASCII STL";
      const text = document.getElementById("ascii-stl-input").value;
      const result = await this.inspectCustomStlAsync(text, label, {
        unit: document.getElementById("unit-select").value || this.selectedUnit,
        nominalSliceStepMm: this.selectedSliceStepMm,
      });
      if (!result.ok) {
        this.showError(result.reason);
      }
    });
  }

  /**
   * Initialize or return the dedicated module Web Worker when running in a browser.
   *
   * @returns {Worker|null}
   */
  ensureWorker() {
    if (typeof Worker === "undefined") {
      return null;
    }
    if (!this.worker) {
      this.worker = new Worker(new URL("./js/stl-worker.js", import.meta.url), { type: "module" });
      this.worker.addEventListener("message", (event) => {
        const msg = event.data;
        const pending = this.pendingWorkerJobs.get(msg?.requestId);
        if (!pending) return;
        this.pendingWorkerJobs.delete(msg.requestId);
        pending.resolve(msg);
      });
      this.worker.addEventListener("error", (event) => {
        for (const [reqId, pending] of this.pendingWorkerJobs.entries()) {
          this.pendingWorkerJobs.delete(reqId);
          pending.reject(new Error(event?.message || "Web Worker STL error."));
        }
        this.worker = null;
      });
    }
    return this.worker;
  }

  setWorkerStatus(text) {
    const el = document.getElementById("worker-status");
    if (el) el.textContent = text;
  }

  /**
   * Analyze STL geometry inside the dedicated Web Worker when available, falling back
   * to synchronous in-process execution in non-Worker environments (Node tests).
   *
   * @param {ArrayBuffer|Uint8Array|string} payload
   * @param {object} options
   * @returns {Promise<{result: object, requestId: number, durationMs: number|null, mode: string}>}
   */
  async analyzeWithWorker(payload, options) {
    this.workerReqSeq += 1;
    const requestId = this.workerReqSeq;
    const worker = this.ensureWorker();
    if (!worker) {
      const result = analyzeStlGeometry(payload, options);
      return { result, requestId, durationMs: null, mode: "synchronous-fallback" };
    }
    this.setWorkerStatus("Analyzing mesh (BVH wall thickness, support volume, layers) in Web Worker…");
    const response = await new Promise((resolve, reject) => {
      this.pendingWorkerJobs.set(requestId, { resolve, reject });
      worker.postMessage({ requestId, payload, options });
    });
    if (requestId === this.workerReqSeq) {
      this.setWorkerStatus(`Web Worker analysis complete (${response.durationMs} ms).`);
    }
    return {
      result: response.result,
      requestId,
      durationMs: response.durationMs ?? null,
      mode: "web-worker",
    };
  }

  /**
   * Supported synthetic nominal slice steps (mm).
   *
   * @returns {number[]}
   */
  sliceStepOptions() {
    return [...ADVANCED_ANALYSIS_THRESHOLDS.SUPPORTED_SLICE_STEPS_MM];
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
   * Return sourced open-access DfAM design rules table with verification status and DOIs.
   *
   * @returns {object}
   */
  getDesignRules() {
    return structuredClone({
      schemaVersion: DesignRulesCatalog.SCHEMA_VERSION,
      syntheticDisclaimer: DesignRulesCatalog.SYNTHETIC_DISCLAIMER,
      rules: DesignRulesCatalog.listAll(),
    });
  }

  /**
   * Render sourced open-access DfAM rules as a 4-column expandable table (Rule / Limit / Evidence / Source).
   */
  renderDesignRules() {
    const tbody = document.getElementById("design-rules-body");
    if (!tbody) return;
    const rows = DesignRulesCatalog.listAll().map((rule) => {
      const tr = document.createElement("tr");

      // Col 1: Rule (expandable native <details> with process/material, condition, source match)
      const tdRule = document.createElement("td");
      tdRule.setAttribute("data-label", "Rule");
      const det = document.createElement("details");
      det.className = "rule-row-expand";
      const sum = document.createElement("summary");
      const idSpan = document.createElement("span");
      idSpan.className = "rule-id-code";
      idSpan.textContent = rule.id;
      const featSpan = document.createElement("span");
      featSpan.className = "rule-feature-name";
      featSpan.textContent = rule.feature;
      const hintSpan = document.createElement("span");
      hintSpan.className = "rule-expand-hint";
      hintSpan.textContent = "Show condition ›";
      sum.append(idSpan, featSpan, hintSpan);

      const meta = document.createElement("div");
      meta.className = "rule-row-meta";
      const procLine = document.createElement("div");
      procLine.textContent = `Process & material: ${rule.process || rule.processFamily} — ${rule.material || "Not specified"}`;
      const condLine = document.createElement("div");
      condLine.textContent = `Condition: ${rule.condition}`;
      const matchLine = document.createElement("div");
      matchLine.textContent = `Source match: ${DesignRulesCatalog.formatStatusLabel(rule.sourceMatchStatus)}`;
      meta.append(procLine, condLine, matchLine);
      det.append(sum, meta);
      tdRule.append(det);

      // Col 2: Limit
      const tdLimit = document.createElement("td");
      tdLimit.setAttribute("data-label", "Limit");
      tdLimit.textContent = rule.sourceMatchStatus === "found_in_source" && rule.value !== null
        ? `${rule.operator} ${rule.value} ${rule.unit}`
        : "Not retrieved (no number)";

      // Col 3: Evidence
      const tdEvidence = document.createElement("td");
      tdEvidence.setAttribute("data-label", "Evidence");
      const evLabel = DesignRulesCatalog.formatEvidenceLabel(rule.evidenceType);
      const scLabel = DesignRulesCatalog.formatScopeLabel(rule.scope);
      tdEvidence.textContent = rule.sourceMatchStatus === "found_in_source"
        ? `${evLabel} · ${scLabel}`
        : "Not retrieved";

      // Col 4: Source (DOI)
      const tdSource = document.createElement("td");
      tdSource.setAttribute("data-label", "Source");
      const uniqueDois = [...new Set((rule.sources || []).map((s) => s.doiOrUrl).filter(Boolean))];
      if (uniqueDois.length > 0) {
        uniqueDois.forEach((doiUrl, idx) => {
          if (idx > 0) tdSource.append(", ");
          const a = document.createElement("a");
          a.href = doiUrl;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.textContent = doiUrl.replace(/^https?:\/\/doi\.org\//, "doi:");
          tdSource.append(a);
        });
      } else if (rule.doiOrUrl) {
        const a = document.createElement("a");
        a.href = rule.doiOrUrl;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = rule.doiOrUrl.replace(/^https?:\/\/doi\.org\//, "doi:");
        tdSource.append(a);
      } else {
        tdSource.textContent = "Not retrieved";
      }

      tr.append(tdRule, tdLimit, tdEvidence, tdSource);
      return tr;
    });
    tbody.replaceChildren(...rows);
  }

  /**
   * Return plain JSON copy of the active part analysis, selected unit/orientation,
   * synthetic catalog, and partner link.
   *
   * @returns {object}
   */
  getState() {
    const linkEl = document.getElementById("workshop-link");
    const precisionLinkEl = document.getElementById("precision-workshop-link");
    const primaryHref = linkEl?.getAttribute("href") || "";
    const precisionHref = precisionLinkEl?.getAttribute("href") || "";
    const partnerWorkshops = [
      {
        id: "print-workshop",
        name: linkEl?.textContent.trim() || "Synthetic Additive Workshop",
        url: linkEl?.href || primaryHref,
      },
      {
        id: "precision-workshop",
        name: precisionLinkEl?.textContent.trim() || "Synthetic Precision Workshop",
        url: precisionLinkEl?.href || precisionHref,
      },
    ];
    return structuredClone({
      isSyntheticCatalog: true,
      selectedUnit: this.selectedUnit,
      selectedOrientationId: this.selectedOrientationId,
      selectedSliceStepMm: this.selectedSliceStepMm,
      maxTriangles: STL_THRESHOLDS.MAX_TRIANGLES,
      units: Object.values(SUPPORTED_UNITS),
      sliceStepOptionsMm: this.sliceStepOptions(),
      catalog: this.getCatalog(),
      activePart: this.activePart,
      partnerWorkshop: partnerWorkshops[0],
      partnerWorkshops,
      version: this.version,
    });
  }

  _applySampleAnalysis(sample, analysis) {
    this.activePayload = sample.payload;
    this.selectedUnit = analysis.boundsInSelectedUnit.unit;
    this.selectedOrientationId = analysis.selectedOrientationId;
    this.selectedSliceStepMm = analysis.nominalSliceStepMm;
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
    const sliceEl = document.getElementById("slice-step-select");
    if (sliceEl) sliceEl.value = String(this.selectedSliceStepMm);
    this.clearError();
    this.renderMeasurement();
    return {
      ok: true,
      version: this.version,
      selectedUnit: this.selectedUnit,
      selectedOrientationId: this.selectedOrientationId,
      selectedSliceStepMm: this.selectedSliceStepMm,
      activePart: structuredClone(this.activePart),
    };
  }

  /**
   * Select a built-in synthetic STL sample synchronously (for initial load & Node tests).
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
    const nominalSliceStepMm = options.nominalSliceStepMm ?? this.selectedSliceStepMm;
    const analysis = analyzeStlGeometry(sample.payload, { unit, orientationId, nominalSliceStepMm });
    if (!analysis.ok) {
      return analysis;
    }
    return this._applySampleAnalysis(sample, analysis);
  }

  /**
   * Asynchronous Worker-backed sample selection for browser UI and async site actions.
   */
  async selectSampleAsync(sampleId, options = {}) {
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
    const nominalSliceStepMm = options.nominalSliceStepMm ?? this.selectedSliceStepMm;
    const { result: analysis, requestId } = await this.analyzeWithWorker(sample.payload, {
      unit,
      orientationId,
      nominalSliceStepMm,
    });
    if (requestId !== this.workerReqSeq) {
      return { ok: false, reason: "Superseded by a newer analysis request.", field: "stl" };
    }
    if (!analysis.ok) {
      return analysis;
    }
    return this._applySampleAnalysis(sample, analysis);
  }

  _applyOptionsAnalysis(analysis) {
    this.selectedUnit = analysis.boundsInSelectedUnit.unit;
    this.selectedOrientationId = analysis.selectedOrientationId;
    this.selectedSliceStepMm = analysis.nominalSliceStepMm;
    this.activePart = {
      ...this.activePart,
      boundingBox: analysis,
      analysis,
    };
    this.version += 1;
    document.getElementById("unit-select").value = this.selectedUnit;
    document.getElementById("orientation-select").value = this.selectedOrientationId;
    const sliceEl = document.getElementById("slice-step-select");
    if (sliceEl) sliceEl.value = String(this.selectedSliceStepMm);
    this.clearError();
    this.renderMeasurement();
    return {
      ok: true,
      version: this.version,
      selectedUnit: this.selectedUnit,
      selectedOrientationId: this.selectedOrientationId,
      selectedSliceStepMm: this.selectedSliceStepMm,
      activePart: structuredClone(this.activePart),
    };
  }

  /**
   * Update coordinate unit, build orientation, or synthetic slice step synchronously.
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
    const nominalSliceStepMm = options.nominalSliceStepMm ?? this.selectedSliceStepMm;
    const analysis = analyzeStlGeometry(this.activePayload, { unit, orientationId, nominalSliceStepMm });
    if (!analysis.ok) {
      return analysis;
    }
    return this._applyOptionsAnalysis(analysis);
  }

  /**
   * Asynchronous Worker-backed inspection option update.
   */
  async setInspectionOptionsAsync(options = {}) {
    if (!this.activePayload || !this.activePart) {
      return { ok: false, reason: "No active STL mesh is loaded.", field: "stl" };
    }
    const unit = options.unit ?? this.selectedUnit;
    const orientationId = options.orientationId ?? this.selectedOrientationId;
    const nominalSliceStepMm = options.nominalSliceStepMm ?? this.selectedSliceStepMm;
    const { result: analysis, requestId } = await this.analyzeWithWorker(this.activePayload, {
      unit,
      orientationId,
      nominalSliceStepMm,
    });
    if (requestId !== this.workerReqSeq) {
      return { ok: false, reason: "Superseded by a newer analysis request.", field: "stl" };
    }
    if (!analysis.ok) {
      return analysis;
    }
    return this._applyOptionsAnalysis(analysis);
  }

  _applyCustomAnalysis(payload, partLabel, analysis) {
    const cleanName = String(partLabel || "Custom STL").trim().slice(0, 80) || "Custom STL";
    this.activePayload = payload;
    this.selectedUnit = analysis.boundsInSelectedUnit.unit;
    this.selectedOrientationId = analysis.selectedOrientationId;
    this.selectedSliceStepMm = analysis.nominalSliceStepMm;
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
    const sliceEl = document.getElementById("slice-step-select");
    if (sliceEl) sliceEl.value = String(this.selectedSliceStepMm);
    this.clearError();
    this.renderMeasurement();
    return {
      ok: true,
      version: this.version,
      selectedUnit: this.selectedUnit,
      selectedOrientationId: this.selectedOrientationId,
      selectedSliceStepMm: this.selectedSliceStepMm,
      activePart: structuredClone(this.activePart),
    };
  }

  /**
   * Measure a user-supplied ASCII or Binary STL payload synchronously without modifying state on failure.
   */
  inspectCustomStl(payload, partLabel = "Custom STL", options = {}) {
    const unit = options.unit ?? this.selectedUnit;
    const orientationId = options.orientationId ?? null;
    const nominalSliceStepMm = options.nominalSliceStepMm ?? this.selectedSliceStepMm;
    const analysis = analyzeStlGeometry(payload, { unit, orientationId, nominalSliceStepMm });
    if (!analysis.ok) {
      return analysis;
    }
    return this._applyCustomAnalysis(payload, partLabel, analysis);
  }

  /**
   * Asynchronous Worker-backed custom STL inspection.
   */
  async inspectCustomStlAsync(payload, partLabel = "Custom STL", options = {}) {
    const unit = options.unit ?? this.selectedUnit;
    const orientationId = options.orientationId ?? null;
    const nominalSliceStepMm = options.nominalSliceStepMm ?? this.selectedSliceStepMm;
    const { result: analysis, requestId } = await this.analyzeWithWorker(payload, {
      unit,
      orientationId,
      nominalSliceStepMm,
    });
    if (requestId !== this.workerReqSeq) {
      return { ok: false, reason: "Superseded by a newer analysis request.", field: "stl" };
    }
    if (!analysis.ok) {
      return analysis;
    }
    return this._applyCustomAnalysis(payload, partLabel, analysis);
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

    const wtEl = document.getElementById("wall-thickness-status");
    const wall = a.wallThickness;
    if (wtEl) {
      wtEl.textContent = wall.available
        ? `Min: ${wall.minWallThicknessMm} mm · P05: ${wall.p05WallThicknessMm} mm (${wall.hitRays}/${wall.sampledRays} rays hit)`
        : `Unavailable: ${wall.reason}`;
      document.getElementById("wall-thickness-meta").textContent =
        `Method: ${wall.method} · Tolerance: +/-${wall.resolution.oppositeNormalAngleToleranceDeg} deg, eps=${wall.resolution.rayOriginEpsilonMm} mm`;
      document.getElementById("wall-thickness-error-bound").textContent = `Error bound: ${wall.errorBoundNote}`;
      document.getElementById("note-wall-thickness").textContent = a.notMeasured.wallThickness;
    }

    document.getElementById("selected-orientation-summary").textContent =
      `Selected: ${sel.id} — ${sel.label} (Oriented X x Y x Z: ${sel.orientedSizeMm.x} x ${sel.orientedSizeMm.y} x ${sel.orientedSizeMm.z} mm)`;
    document.getElementById("overhang-area").textContent =
      `Unsupported overhang excl. base (>45 deg): ${sel.overhangAreaMm2} mm2 (${sel.overhangAreaCm2} cm2, ${sel.overhangTriangleCount} tris)`;
    document.getElementById("base-contact-area").textContent =
      `Build-plate contact area (excluded): ${sel.baseContactAreaMm2} mm2 (${sel.baseContactAreaCm2} cm2)`;
    const supEl = document.getElementById("support-volume");
    if (supEl) {
      supEl.textContent =
        `Estimated support volume (projected column): ${sel.supportVolumeCm3} cm3 (${sel.supportVolumeMm3} mm3; plate ${sel.plateSupportVolumeCm3} cm3, part-to-part ${sel.partToPartSupportVolumeCm3} cm3)`;
    }
    const layerEl = document.getElementById("layer-count-summary");
    if (layerEl) {
      layerEl.textContent =
        `Synthetic nominal layer count: ${sel.layerCount} layers at ${a.nominalSliceStepMm} mm synthetic step`;
    }
    document.getElementById("note-overhang").textContent = a.notMeasured.overhang;
    const noteSup = document.getElementById("note-support-volume");
    if (noteSup) noteSup.textContent = a.notMeasured.supportVolume;
    const noteLayer = document.getElementById("note-layer-count");
    if (noteLayer) noteLayer.textContent = a.notMeasured.layerCount;

    const tbody = document.getElementById("orientation-table-body");
    const rows = a.orientations.map((orient) => {
      const tr = document.createElement("tr");
      const tdId = document.createElement("td");
      tdId.textContent = orient.label;
      const tdSize = document.createElement("td");
      tdSize.textContent = `${orient.orientedSizeMm.x} x ${orient.orientedSizeMm.y} x ${orient.orientedSizeMm.z}`;
      const tdHeight = document.createElement("td");
      tdHeight.className = "num-cell";
      tdHeight.textContent = String(orient.buildHeightMm);
      const tdLayers = document.createElement("td");
      tdLayers.className = "num-cell";
      tdLayers.textContent = String(orient.layerCount);
      const tdBase = document.createElement("td");
      tdBase.className = "num-cell";
      tdBase.textContent = String(orient.baseContactAreaMm2);
      const tdOverhang = document.createElement("td");
      tdOverhang.className = "num-cell";
      tdOverhang.textContent = String(orient.overhangAreaMm2);
      const tdSupport = document.createElement("td");
      tdSupport.className = "num-cell";
      tdSupport.textContent = String(orient.supportVolumeCm3);
      const tdStatus = document.createElement("td");
      const badges = [];
      if (orient.isRecommended) badges.push("Recommended");
      if (orient.isSelected) badges.push("Selected");
      tdStatus.textContent = badges.join(", ") || "—";
      tr.append(tdId, tdSize, tdHeight, tdLayers, tdBase, tdOverhang, tdSupport, tdStatus);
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
