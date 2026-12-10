import { WorkshopRules } from "./js/workshop-rules.js";

/**
 * Interactive controller for Synthetic Additive Workshop.
 *
 * Works standalone without any AI provider key, and exports App.page so site-actions.js
 * wraps the exact same deterministic operations as the manual form.
 */
class WorkshopPage {
  constructor() {
    this.version = 0;
    this.currentInputs = {
      sizeXmm: 20,
      sizeYmm: 20,
      sizeZmm: 20,
      volumeCm3: 8,
      volumeReliable: true,
      orientationId: "+Z_UP",
      overhangAreaMm2: 0,
      supportVolumeCm3: 0,
      materialId: "synthetic_polymer_standard",
      quantity: 1,
    };
    this.latestEvaluation = WorkshopRules.evaluatePrintabilityAndQuote(this.currentInputs);
    this.init();
  }

  /**
   * Populate static synthetic materials, orientation choices, sourced DfAM rules, bind form handler, and render initial state.
   */
  init() {
    const materialsBody = document.getElementById("materials-list");
    const materialSelect = document.getElementById("material-select");
    const orientationSelect = document.getElementById("orientation-select");

    const rows = [];
    const materialOptions = [];
    for (const item of WorkshopRules.listMaterials()) {
      const tr = document.createElement("tr");
      const tdName = document.createElement("td");
      tdName.textContent = item.name;
      const tdSetup = document.createElement("td");
      tdSetup.className = "num-cell";
      tdSetup.textContent = `$${(item.setupCents / 100).toFixed(2)}`;
      const tdVol = document.createElement("td");
      tdVol.className = "num-cell";
      tdVol.textContent = `$${(item.rateCentsPerCm3 / 100).toFixed(2)}/cm3`;
      const tdHeight = document.createElement("td");
      tdHeight.className = "num-cell";
      tdHeight.textContent = `$${(item.heightRateCentsPerMm / 100).toFixed(2)}/mm`;
      const tdOverhang = document.createElement("td");
      tdOverhang.className = "num-cell";
      tdOverhang.textContent = `$${(item.overhangRateCentsPerCm2 / 100).toFixed(2)}/cm2`;
      const tdLead = document.createElement("td");
      tdLead.className = "num-cell";
      tdLead.textContent = `${item.baseLeadDays}+ d`;
      tr.append(tdName, tdSetup, tdVol, tdHeight, tdOverhang, tdLead);
      rows.push(tr);

      materialOptions.push(new Option(item.name, item.id));
    }
    materialsBody.replaceChildren(...rows);
    materialSelect.replaceChildren(...materialOptions);

    const orientOptions = WorkshopRules.orientationIds().map((id) => new Option(id, id));
    orientationSelect.replaceChildren(...orientOptions);

    this.syncInputsToDom();
    this.renderDesignRules();
    this.renderEvaluation();

    const form = document.getElementById("quote-form");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      this.handleFormSubmit();
    });

    const runEvalAndScroll = () => {
      this.handleFormSubmit();
      if (typeof document !== "undefined") {
        const ws = document.getElementById("workspace");
        ws?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }
    };

    const heroEvalBtn = document.getElementById("hero-evaluate-btn");
    heroEvalBtn?.addEventListener("click", runEvalAndScroll);

    const navEvalBtn = document.getElementById("nav-evaluate-btn");
    navEvalBtn?.addEventListener("click", runEvalAndScroll);
  }

  /**
   * List supported synthetic material IDs for action schemas.
   *
   * @returns {string[]}
   */
  materialIds() {
    return WorkshopRules.materialIds();
  }

  /**
   * List supported orientation IDs for action schemas.
   *
   * @returns {string[]}
   */
  orientationIds() {
    return WorkshopRules.orientationIds();
  }

  /**
   * Return a plain JSON snapshot of the workshop catalog, inputs, latest evaluation, and version.
   *
   * @returns {object}
   */
  getState() {
    const disclaimerEl = document.getElementById("synthetic-disclaimer");
    const envelopeEl = document.getElementById("envelope-summary");
    return structuredClone({
      isSynthetic: true,
      workshopId: WorkshopRules.WORKSHOP_CONFIG.workshopId,
      siteTitle: WorkshopRules.PAGE_FACTS.siteTitle,
      syntheticProfileId: WorkshopRules.SYNTHETIC_PROFILE_ID,
      syntheticDisclaimer: disclaimerEl.textContent.trim() || WorkshopRules.PAGE_FACTS.syntheticDisclaimer,
      envelopeSummary: envelopeEl.textContent.trim(),
      envelopeLimitMm: WorkshopRules.ENVELOPE_LIMIT_MM,
      minAxisMm: WorkshopRules.MIN_AXIS_MM,
      maxQuantity: WorkshopRules.MAX_QUANTITY,
      orientations: WorkshopRules.orientationIds(),
      materials: WorkshopRules.listMaterials(),
      minWallRuleId: WorkshopRules.MIN_WALL_RULE_ID,
      overhangRuleId: WorkshopRules.OVERHANG_RULE_ID,
      designRules: WorkshopRules.listDesignRulesCompact(),
      currentInputs: this.currentInputs,
      latestEvaluation: this.latestEvaluation,
      notMeasured: WorkshopRules.NOT_MEASURED_NOTES,
      version: this.version,
    });
  }

  /**
   * Pure read-only evaluation without changing any page state or form inputs.
   *
   * @param {object} args
   * @returns {object}
   */
  evaluateQuote(args) {
    return WorkshopRules.evaluatePrintabilityAndQuote(args);
  }

  /**
   * Validate, apply inputs to the calculator, increment version, and render results.
   * Never moves focus so typing in chat is undisturbed.
   *
   * @param {object} args
   * @returns {object}
   */
  applyCalculatorEvaluation(args) {
    const evaluation = WorkshopRules.evaluatePrintabilityAndQuote(args);
    if (!evaluation.ok) {
      return {
        ok: false,
        reason: evaluation.reason,
        field: evaluation.field,
      };
    }
    this.currentInputs = {
      sizeXmm: evaluation.dimensionsMm.x,
      sizeYmm: evaluation.dimensionsMm.y,
      sizeZmm: evaluation.dimensionsMm.z,
      volumeCm3: evaluation.volumeReliable ? evaluation.trueVolumeCm3 : Number(args.volumeCm3 || 0),
      volumeReliable: evaluation.volumeReliable,
      orientationId: evaluation.orientationId,
      overhangAreaMm2: evaluation.overhangAreaMm2,
      supportVolumeCm3: evaluation.supportVolumeCm3 || 0,
      materialId: args.materialId || this.currentInputs.materialId,
      quantity: args.quantity !== undefined ? Number(args.quantity) : 1,
    };
    this.latestEvaluation = evaluation;
    this.version += 1;
    this.clearError();
    this.syncInputsToDom();
    this.renderEvaluation();
    return {
      ok: true,
      version: this.version,
      currentInputs: structuredClone(this.currentInputs),
      evaluation: structuredClone(evaluation),
    };
  }

  /**
   * Handle manual form submission using the shared operation.
   */
  handleFormSubmit() {
    this.clearFieldValidity();
    const args = {
      sizeXmm: document.getElementById("dim-x").value,
      sizeYmm: document.getElementById("dim-y").value,
      sizeZmm: document.getElementById("dim-z").value,
      volumeCm3: document.getElementById("volume-cm3").value,
      volumeReliable: Boolean(document.getElementById("volume-reliable").checked),
      orientationId: document.getElementById("orientation-select").value,
      overhangAreaMm2: document.getElementById("overhang-mm2").value,
      materialId: document.getElementById("material-select").value,
      quantity: document.getElementById("quantity-input").value,
    };
    const result = this.applyCalculatorEvaluation(args);
    if (!result.ok) {
      this.showError(result.reason, result.field);
    }
  }

  /**
   * Sync stored currentInputs to the form elements.
   */
  syncInputsToDom() {
    document.getElementById("dim-x").value = String(this.currentInputs.sizeXmm);
    document.getElementById("dim-y").value = String(this.currentInputs.sizeYmm);
    document.getElementById("dim-z").value = String(this.currentInputs.sizeZmm);
    document.getElementById("volume-cm3").value = String(this.currentInputs.volumeCm3);
    document.getElementById("volume-reliable").checked = Boolean(this.currentInputs.volumeReliable);
    document.getElementById("orientation-select").value = this.currentInputs.orientationId;
    document.getElementById("overhang-mm2").value = String(this.currentInputs.overhangAreaMm2);
    document.getElementById("material-select").value = this.currentInputs.materialId;
    document.getElementById("quantity-input").value = String(this.currentInputs.quantity);
  }

  /**
   * Render sourced open-access DfAM rules as a 4-column expandable table (Rule / Limit / Evidence / Source).
   */
  renderDesignRules() {
    const tbody = document.getElementById("design-rules-body");
    if (!tbody) return;
    const rows = WorkshopRules.listDesignRules(true).map((rule) => {
      const tr = document.createElement("tr");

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
      matchLine.textContent = `Source match: ${rule.sourceMatchLabel || (rule.sourceMatchStatus === "found_in_source" ? "Found in source" : "Not retrieved")}`;
      meta.append(procLine, condLine, matchLine);
      det.append(sum, meta);
      tdRule.append(det);

      const tdLimit = document.createElement("td");
      tdLimit.setAttribute("data-label", "Limit");
      tdLimit.textContent = rule.sourceMatchStatus === "found_in_source" && rule.value !== null
        ? `${rule.operator} ${rule.value} ${rule.unit}`
        : "Not retrieved (no number)";

      const tdEvidence = document.createElement("td");
      tdEvidence.setAttribute("data-label", "Evidence");
      tdEvidence.textContent = rule.sourceMatchStatus === "found_in_source"
        ? `${rule.evidenceTypeLabel || rule.evidenceType} · ${rule.scopeLabel || rule.scope}`
        : "Not retrieved";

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
   * Render latestEvaluation and per-field single-line notMeasured notes into the result panel.
   */
  renderEvaluation() {
    const ev = this.latestEvaluation;
    document.getElementById("result-status").textContent = ev.printable
      ? "PRINTABLE (within synthetic envelope, watertight volume reliable)"
      : "NOT PRINTABLE (synthetic envelope, wall-rule, or mesh reliability check failed)";
    document.getElementById("result-dimensions").textContent =
      `Oriented X x Y x Z: ${ev.dimensionsMm.x} x ${ev.dimensionsMm.y} x ${ev.dimensionsMm.z} mm (build height ${ev.buildHeightMm} mm)`;
    document.getElementById("result-clearance").textContent =
      `Clearance — X: ${ev.clearanceMm.x} mm, Y: ${ev.clearanceMm.y} mm, Z: ${ev.clearanceMm.z} mm`;
    document.getElementById("note-envelope").textContent = ev.notMeasured.envelopeFit;

    document.getElementById("result-orientation").textContent =
      `Orientation: ${ev.orientationId}`;
    document.getElementById("result-true-volume").textContent = ev.volumeReliable
      ? `True volume: ${ev.trueVolumeCm3} cm3 (bbox ${ev.boundingBoxVolumeCm3} cm3, volumeReliable=true)`
      : `True volume: unavailable (volumeReliable=false; bbox ${ev.boundingBoxVolumeCm3} cm3)`;
    document.getElementById("result-overhang").textContent =
      `Overhang excl. base: ${ev.overhangAreaMm2} mm2 (${ev.overhangAreaCm2} cm2) · Support est: ${ev.supportVolumeCm3} cm3`;
    document.getElementById("note-volume-orient").textContent = ev.notMeasured.volumeAndOrientation;

    if (ev.syntheticQuote) {
      const b = ev.syntheticQuote.breakdownCents;
      document.getElementById("result-quote").textContent =
        `${ev.syntheticQuote.totalPriceFormatted} (${ev.syntheticQuote.unitPriceFormatted} x ${ev.syntheticQuote.quantity}, ~${ev.syntheticQuote.estimatedLeadDays} days)`;
      document.getElementById("result-breakdown").textContent =
        `Unit breakdown: setup $${(b.setupCents / 100).toFixed(2)} + volume $${(b.volumeCostCents / 100).toFixed(2)} + Z-height $${(b.heightCostCents / 100).toFixed(2)} + overhang $${(b.overhangCostCents / 100).toFixed(2)} + support $${((b.supportCostCents || 0) / 100).toFixed(2)}`;
      document.getElementById("result-label").textContent = ev.syntheticQuote.quoteLabel;
    } else {
      document.getElementById("result-quote").textContent = "Not available — check failed";
      document.getElementById("result-breakdown").textContent = "—";
      document.getElementById("result-label").textContent = "NO QUOTE ISSUED";
    }
    const ruleCheckEl = document.getElementById("result-rule-check");
    if (ruleCheckEl && ev.designRuleChecks?.minWallRule) {
      ruleCheckEl.textContent = ev.designRuleChecks.minWallRule.note;
    }
    document.getElementById("note-quote").textContent = ev.notMeasured.quote;

    const issueItems = ev.issues.map((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    });
    document.getElementById("result-issues").replaceChildren(...issueItems);
  }

  /**
   * Clear inline error banner without moving focus.
   */
  clearError() {
    const errEl = document.getElementById("quote-error");
    errEl.textContent = "";
    errEl.hidden = true;
    this.clearFieldValidity();
  }

  /**
   * Clear custom validity markers on calculator fields.
   */
  clearFieldValidity() {
    for (const id of ["dim-x", "dim-y", "dim-z", "volume-cm3", "overhang-mm2", "orientation-select", "material-select", "quantity-input"]) {
      document.getElementById(id).setCustomValidity("");
    }
  }

  /**
   * Display inline refusal message without modifying calculator state.
   */
  showError(reason, field) {
    const errEl = document.getElementById("quote-error");
    errEl.textContent = reason;
    errEl.hidden = false;
    const fieldMap = {
      sizeXmm: "dim-x",
      sizeYmm: "dim-y",
      sizeZmm: "dim-z",
      volumeCm3: "volume-cm3",
      overhangAreaMm2: "overhang-mm2",
      orientationId: "orientation-select",
      materialId: "material-select",
      quantity: "quantity-input",
    };
    const input = document.getElementById(fieldMap[field]);
    if (input) {
      input.setCustomValidity(reason);
    }
  }
}

export const App = {
  page: new WorkshopPage(),
};
