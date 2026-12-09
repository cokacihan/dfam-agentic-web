// Mounts the assistant inside the Synthetic STL Design Studio page.
import { PartnerFingerprintGuard } from "./js/partner-fingerprint-guard.js";

export class AssistantMount {
  static GREETING =
    "I can read the active STL mesh analysis (bounds in mm/cm/in, watertightness, signed volume, and 6-orientation overhangs), switch synthetic samples or options, and ask Synthetic Additive Workshop for a true-volume and orientation synthetic quote.";

  static DIALOGS = {};

  static async start() {
    const status = document.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
    try {
      const { boot } = await import("./runtime/index.js");
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      AssistantMount.engine = booted.engine;
      AssistantMount.defaultReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = AssistantMount.review;
      AssistantMount.defaultConsent = booted.engine.onConsent;
      booted.engine.onConsent = AssistantMount.consent;
      PartnerFingerprintGuard.install(booted.engine, {
        onFingerprintChanged: AssistantMount.confirmPartnerChange,
      });
      const needsKey = !booted.engine.mockLLM
        && (!booted.engine.byokKey || booted.engine.byokKey === "demo");
      status.textContent = needsKey
        ? "Assistant needs your AI provider key. Add it in AI model settings below."
        : "Assistant connected to this page.";
      if (!needsKey) {
        AssistantMount.greet();
      }
      AssistantMount.wirePromptChips();
      AssistantMount.initScrollReveals();
      void AssistantMount.checkPeerStatus();
      return booted.engine;
    } catch (error) {
      status.textContent = "The assistant could not load. You can still use the page directly.";
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  static initScrollReveals() {
    if (typeof window === "undefined" || typeof IntersectionObserver !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
    const targets = document.querySelectorAll(".reveal");
    if (!targets.length) return;
    document.documentElement.classList.add("motion-enabled");
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        }
      }
    }, { threshold: 0.06, rootMargin: "0px 0px -24px 0px" });
    for (const el of targets) observer.observe(el);
  }

  static wirePromptChips() {
    if (typeof document === "undefined") return;
    const chips = document.querySelectorAll(".prompt-chip[data-prompt]");
    for (const chip of chips) {
      if (chip.dataset.bound === "true") continue;
      chip.dataset.bound = "true";
      chip.addEventListener("click", () => {
        const promptText = chip.dataset.prompt || chip.textContent.trim();
        const input = document.querySelector("#ns-input");
        const sendBtn = document.querySelector("#ns-send");
        if (!input) return;
        input.value = promptText;
        input.focus();
        const eng = AssistantMount.engine;
        const hasKey = Boolean(eng && (eng.mockLLM || (eng.byokKey && eng.byokKey !== "demo")));
        if (hasKey && sendBtn && !sendBtn.disabled) {
          sendBtn.click();
        } else {
          const settings = document.querySelector("#agent-app .ns-settings");
          if (settings && "open" in settings) settings.open = true;
        }
      });
    }
  }

  static async checkPeerStatus() {
    if (typeof document === "undefined" || typeof fetch !== "function") return;
    const peers = [
      { id: "print-workshop", linkId: "workshop-link", statusId: "peer-status-print-workshop" },
      { id: "precision-workshop", linkId: "precision-workshop-link", statusId: "peer-status-precision-workshop" },
    ];
    await Promise.all(peers.map(async (peer) => {
      const link = document.getElementById(peer.linkId);
      const href = link?.getAttribute("href");
      if (!href) return;
      const dots = document.querySelectorAll(`[data-peer-dot="${peer.id}"]`);
      const label = document.getElementById(peer.statusId);
      try {
        const manifestUrl = new URL("agent-manifest.json", href).href;
        const res = await fetch(manifestUrl, { mode: "cors", cache: "no-store" });
        const ok = res.ok;
        for (const d of dots) d.dataset.state = ok ? "online" : "offline";
        if (label) label.textContent = ok ? "Reachable" : "Unavailable";
      } catch {
        for (const d of dots) d.dataset.state = "offline";
        if (label) label.textContent = "Offline";
      }
    }));
  }

  static greet() {
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first) {
      first.textContent = AssistantMount.GREETING;
    }
  }

  static async confirmPartnerChange(info) {
    const content = {
      title: `Partner files changed on ${info.peerOrigin}`,
      sentence:
        `The SHA-256 fingerprint of ${info.peerOrigin}'s published agent bundle changed since your last approval. "Always allow" has been revoked; review the changed files and choose whether to trust the updated bundle.`,
      confirm: "Approve updated partner",
      decline: "Decline and block",
      details: {
        "Partner Origin": info.peerOrigin,
        "Network": info.networkName,
        "Changed Files": (info.changedFiles || []).join(", ") || "bundle",
        "Previous SHA-256": info.previousSha256,
        "Current SHA-256": info.currentSha256,
      },
      exact: JSON.stringify({
        previousFiles: info.previousFiles,
        currentFiles: info.currentFiles,
      }, null, 2),
    };
    const approved = await new Promise(AssistantMount.openDialog.bind(null, content));
    AssistantMount.keepFocusInChat();
    return approved;
  }

  static async review(items) {
    let confirmed = false;
    const pageOrigin = new URL(document.URL).origin;
    if (items.length > 1) {
      for (const item of items) {
        if (item.origin === pageOrigin && Object.hasOwn(AssistantMount.DIALOGS, item.action)) {
          throw new Error(`Nothing ran. "${AssistantMount.DIALOGS[item.action].confirm}" needs its own confirmation, so ask the assistant to do that on its own.`);
        }
      }
    }
    const own = items.length === 1 && items[0].origin === pageOrigin;
    if (own && Object.hasOwn(AssistantMount.DIALOGS, items[0].action)) {
      const content = AssistantMount.dialogContent(items[0]);
      if (content.refusal) {
        throw new Error(content.refusal);
      }
      confirmed = await new Promise(AssistantMount.openDialog.bind(null, content));
    } else {
      confirmed = await AssistantMount.defaultReview(items);
    }
    AssistantMount.keepFocusInChat();
    return confirmed;
  }

  static async consent(info) {
    const answer = AssistantMount.defaultConsent(info);
    AssistantMount.focusConsentCard();
    const decision = await answer;
    AssistantMount.keepFocusInChat();
    return decision;
  }

  static focusConsentCard() {
    const cards = document.querySelectorAll("#ns-msgs .ns-consent");
    const card = cards[cards.length - 1];
    const title = card ? card.querySelector(".ns-consent-title") : null;
    if (!title) {
      return;
    }
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", title.textContent);
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest("#agent-app")) {
      return;
    }
    title.tabIndex = -1;
    title.focus();
  }

  static dialogContent(item) {
    let details = {};
    try {
      details = AssistantMount.reviewDetails(item.action, item.arguments) || {};
    } catch (error) {
      console.error("Could not add details to the confirmation dialog", error);
    }
    return {
      ...AssistantMount.DIALOGS[item.action],
      details: details,
      refusal: details.refusal,
      exact: `${item.action} on ${item.origin} (${item.effect})\n${JSON.stringify(item.arguments, null, 2)}`,
    };
  }

  static reviewDetails() {
    return {};
  }

  static openDialog(content, resolve) {
    const dialog = document.createElement("dialog");
    dialog.className = "assistant-review";
    dialog.setAttribute("aria-labelledby", "assistant-review-title");
    const heading = document.createElement("h2");
    heading.id = "assistant-review-title";
    heading.textContent = content.title;
    heading.tabIndex = -1;
    heading.autofocus = true;
    const sentence = document.createElement("p");
    sentence.textContent = content.sentence;
    dialog.append(heading, sentence);
    const exact = document.createElement("details");
    const exactLabel = document.createElement("summary");
    exactLabel.textContent = "Technical details";
    const exactText = document.createElement("pre");
    exactText.textContent = content.exact;
    exact.append(exactLabel, exactText);
    const entries = Object.entries(content.details);
    if (entries.length) {
      const list = document.createElement("dl");
      for (const [label, value] of entries) {
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        description.textContent = String(value);
        list.append(term, description);
      }
      dialog.append(list);
    } else {
      exact.open = true;
    }
    const confirmButton = document.createElement("button");
    confirmButton.textContent = content.confirm;
    confirmButton.addEventListener("click", dialog.close.bind(dialog, "confirm"));
    const declineButton = document.createElement("button");
    declineButton.className = "assistant-decline";
    declineButton.textContent = content.decline;
    declineButton.addEventListener("click", dialog.close.bind(dialog, "decline"));
    dialog.addEventListener("close", AssistantMount.finishDialog.bind(null, dialog, resolve));
    dialog.append(exact, confirmButton, declineButton);
    document.body.append(dialog);
    dialog.showModal();
  }

  static finishDialog(dialog, resolve) {
    dialog.remove();
    resolve(dialog.returnValue === "confirm");
  }

  static keepFocusInChat() {
    if (document.activeElement === document.body || document.activeElement === null) {
      document.querySelector("#ns-input")?.focus();
    }
  }
}

if (typeof window !== "undefined") {
  await AssistantMount.start();
}
