import { WorkshopRules } from "./js/workshop-rules.js";

/**
 * Interactive controller for the Synthetic Additive Workshop page.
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
      materialId: "synthetic_polymer_standard",
      quantity: 1,
    };
    this.latestEvaluation = WorkshopRules.evaluatePrintabilityAndQuote(this.currentInputs);
    this.init();
  }

  /**
   * Populate static synthetic materials, bind form handler, and render initial state.
   */
  init() {
    const materialsBody = document.getElementById("materials-list");
    const materialSelect = document.getElementById("material-select");

    const rows = [];
    const options = [];
    for (const item of WorkshopRules.listMaterials()) {
      const tr = document.createElement("tr");
      const tdName = document.createElement("td");
      tdName.textContent = item.name;
      const tdSetup = document.createElement("td");
      tdSetup.textContent = `$${(item.setupCents / 100).toFixed(2)} (synthetic)`;
      const tdRate = document.createElement("td");
      tdRate.textContent = `$${(item.rateCentsPerCm3 / 100).toFixed(2)} / cm3`;
      const tdLead = document.createElement("td");
      tdLead.textContent = `${item.baseLeadDays}+ days (demo)`;
      tr.append(tdName, tdSetup, tdRate, tdLead);
      rows.push(tr);

      const opt = new Option(item.name, item.id);
      options.push(opt);
    }
    materialsBody.replaceChildren(...rows);
    materialSelect.replaceChildren(...options);
    materialSelect.value = this.currentInputs.materialId;

    this.syncInputsToDom();
    this.renderEvaluation();

    const form = document.getElementById("quote-form");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      this.handleFormSubmit();
    });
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
   * Return a plain JSON snapshot of the workshop catalog, inputs, latest evaluation, and version.
   *
   * @returns {object}
   */
  getState() {
    const disclaimerEl = document.getElementById("synthetic-disclaimer");
    const envelopeEl = document.getElementById("envelope-summary");
    return structuredClone({
      isSynthetic: true,
      syntheticProfileId: WorkshopRules.SYNTHETIC_PROFILE_ID,
      syntheticDisclaimer: disclaimerEl.textContent.trim() || WorkshopRules.PAGE_FACTS.syntheticDisclaimer,
      envelopeSummary: envelopeEl.textContent.trim(),
      envelopeLimitMm: WorkshopRules.ENVELOPE_LIMIT_MM,
      minAxisMm: WorkshopRules.MIN_AXIS_MM,
      maxQuantity: WorkshopRules.MAX_QUANTITY,
      materials: WorkshopRules.listMaterials(),
      currentInputs: this.currentInputs,
      latestEvaluation: this.latestEvaluation,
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
    document.getElementById("material-select").value = this.currentInputs.materialId;
    document.getElementById("quantity-input").value = String(this.currentInputs.quantity);
  }

  /**
   * Render latestEvaluation into the result panel.
   */
  renderEvaluation() {
    const ev = this.latestEvaluation;
    document.getElementById("result-status").textContent = ev.printable
      ? "PRINTABLE (within synthetic envelope)"
      : "NOT PRINTABLE (exceeds synthetic envelope limits)";
    document.getElementById("result-dimensions").textContent =
      `${ev.dimensionsMm.x} x ${ev.dimensionsMm.y} x ${ev.dimensionsMm.z} mm`;
    document.getElementById("result-volume").textContent = `${ev.boundingBoxVolumeCm3} cm3`;
    document.getElementById("result-clearance").textContent =
      `X: ${ev.clearanceMm.x} mm, Y: ${ev.clearanceMm.y} mm, Z: ${ev.clearanceMm.z} mm`;

    if (ev.syntheticQuote) {
      document.getElementById("result-quote").textContent =
        `${ev.syntheticQuote.totalPriceFormatted} (${ev.syntheticQuote.unitPriceFormatted} x ${ev.syntheticQuote.quantity}, ~${ev.syntheticQuote.estimatedLeadDays} days)`;
      document.getElementById("result-label").textContent = ev.syntheticQuote.quoteLabel;
    } else {
      document.getElementById("result-quote").textContent = "Not available — outside synthetic envelope";
      document.getElementById("result-label").textContent = "NO QUOTE ISSUED";
    }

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
    const errorEl = document.getElementById("quote-error");
    errorEl.textContent = "";
    errorEl.hidden = true;
    this.clearFieldValidity();
  }

  /**
   * Clear custom validity messages on form inputs.
   */
  clearFieldValidity() {
    for (const id of ["dim-x", "dim-y", "dim-z", "material-select", "quantity-input"]) {
      document.getElementById(id).setCustomValidity("");
    }
  }

  /**
   * Show inline refusal message and focus the offending form field when triggered manually.
   *
   * @param {string} reason
   * @param {string} field
   */
  showError(reason, field) {
    const errorEl = document.getElementById("quote-error");
    errorEl.textContent = reason;
    errorEl.hidden = false;
    const fieldMap = {
      sizeXmm: "dim-x",
      sizeYmm: "dim-y",
      sizeZmm: "dim-z",
      materialId: "material-select",
      quantity: "quantity-input",
    };
    const targetId = fieldMap[field];
    if (targetId) {
      const target = document.getElementById(targetId);
      target.setCustomValidity(reason);
      target.focus();
    }
  }
}

export const App = {
  page: new WorkshopPage(),
};
