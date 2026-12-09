/**
 * Partner File SHA-256 Fingerprint Guard (Caller-Origin Layer).
 *
 * Wraps Engine.resolveRemote WITHOUT modifying any file inside runtime/.
 * When a partner origin is contacted (strictly AFTER policy checks, cycle checks,
 * and the runtime consent gate), this guard fetches the partner's CORS-public
 * files with { cache: "no-store" }, hashes their raw bytes via Web Crypto SHA-256,
 * and stores the approved fingerprint per `${origin}::${networkName}`.
 *
 * If any hashed partner file changes on a subsequent call:
 *   1. "Always allow" consent for that host and any cached Session are revoked.
 *   2. The visitor must explicitly re-approve the diff (showing changed filenames
 *      and old/new SHA-256 digests) before the modified bundle can run.
 */

function resolvePartnerUrl(base, relOrUrl) {
  if (/^https?:\/\//i.test(relOrUrl)) return relOrUrl;
  const cleaned = String(relOrUrl || "").replace(/^(\.\/)+/, "").replace(/^\/+/, "");
  return `${base.replace(/\/$/, "")}/${cleaned}`;
}

function relativeLabel(base, targetUrl) {
  const prefix = `${base.replace(/\/$/, "")}/`;
  return targetUrl.startsWith(prefix) ? targetUrl.slice(prefix.length) : targetUrl;
}

async function sha256Hex(bufferOrString) {
  const bytes = typeof bufferOrString === "string"
    ? new TextEncoder().encode(bufferOrString)
    : new Uint8Array(bufferOrString);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
  };
}

function resolveStorage(explicitStorage) {
  if (explicitStorage) return explicitStorage;
  try {
    if (typeof localStorage !== "undefined" && localStorage) return localStorage;
  } catch {
    // Restricted storage environment falls back to session-local memory map
  }
  return createMemoryStorage();
}

export class PartnerFingerprintGuard {
  static STORAGE_KEY = "design-studio-partner-fingerprints-v1";

  static loadStore(storage) {
    try {
      const raw = storage.getItem(PartnerFingerprintGuard.STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  static saveStore(storage, data) {
    try {
      storage.setItem(PartnerFingerprintGuard.STORAGE_KEY, JSON.stringify(data));
    } catch {
      // Ignore quota/storage errors safely
    }
  }

  /**
   * Fetch CORS-public partner files and compute deterministic per-file and aggregate SHA-256 hashes.
   */
  static async computeBundleFingerprint(origin, networkName, fetchImpl = fetch) {
    const base = origin.replace(/\/$/, "");
    const files = {};

    const manifestUrl = `${base}/agent-manifest.json`;
    const manifestResp = await fetchImpl(manifestUrl, { cache: "no-store" });
    if (!manifestResp.ok) {
      throw new Error(`Partner manifest fetch HTTP ${manifestResp.status} for ${manifestUrl}`);
    }
    const manifestBytes = await manifestResp.arrayBuffer();
    files["agent-manifest.json"] = await sha256Hex(manifestBytes);
    const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));

    const entry = (manifest.networks || []).find((n) => n.name === networkName);
    if (!entry) {
      throw new Error(`No published network named '${networkName}' at ${new URL(base).host}; refusing to run a different network.`);
    }

    const networkUrl = resolvePartnerUrl(base, entry.hocon);
    const netResp = await fetchImpl(networkUrl, { cache: "no-store" });
    if (!netResp.ok) {
      throw new Error(`Partner network fetch HTTP ${netResp.status} for ${networkUrl}`);
    }
    files[relativeLabel(base, networkUrl)] = await sha256Hex(await netResp.arrayBuffer());

    const linksUrl = `${base}/links.json`;
    const linksResp = await fetchImpl(linksUrl, { cache: "no-store" });
    files["links.json"] = linksResp.ok
      ? await sha256Hex(await linksResp.arrayBuffer())
      : "absent";

    if (manifest.coded_tools?.bundle) {
      const toolUrl = resolvePartnerUrl(base, manifest.coded_tools.bundle);
      const toolResp = await fetchImpl(toolUrl, { cache: "no-store" });
      if (!toolResp.ok) {
        throw new Error(`Partner tool bundle fetch HTTP ${toolResp.status} for ${toolUrl}`);
      }
      files[relativeLabel(base, toolUrl)] = await sha256Hex(await toolResp.arrayBuffer());
    }

    const sortedEntries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
    const bundleSha256 = await sha256Hex(JSON.stringify(sortedEntries));

    return {
      origin: base,
      peerOrigin: new URL(base).host,
      networkName,
      bundleSha256,
      files: Object.fromEntries(sortedEntries),
    };
  }

  /**
   * Return sorted list of filenames whose SHA-256 changed, appeared, or disappeared.
   */
  static diffFingerprints(previousFiles = {}, currentFiles = {}) {
    const allNames = new Set([...Object.keys(previousFiles), ...Object.keys(currentFiles)]);
    const changed = [];
    for (const name of allNames) {
      if (previousFiles[name] !== currentFiles[name]) {
        changed.push(name);
      }
    }
    return changed.sort();
  }

  /**
   * Wrap engine.resolveRemote without modifying any file inside runtime/.
   */
  static install(engine, { storage, fetchImpl = fetch, onFingerprintChanged } = {}) {
    if (!engine || typeof engine.resolveRemote !== "function") {
      throw new Error("PartnerFingerprintGuard.install requires an Engine instance.");
    }
    if (engine.__partnerFingerprintGuardInstalled) {
      return engine;
    }

    const activeStorage = resolveStorage(storage);
    const origResolveRemote = engine.resolveRemote.bind(engine);

    engine.resolveRemote = async (ref, chain, parentSpan, sourceManifest) => {
      const topBase = engine.top?.base || engine.originUrl || "";
      const target = new URL(ref, `${topBase}/`);
      const origin = new URL("./", target).href.replace(/\/$/, "");
      const lastSeg = target.pathname.split("/").filter(Boolean).pop();

      // Preserve exact runtime fail-closed order BEFORE any HTTP contact
      engine._assertAllowedPeer(origin, sourceManifest);
      engine.registry.checkCycle(chain, origin, lastSeg);

      const current = await PartnerFingerprintGuard.computeBundleFingerprint(origin, lastSeg, fetchImpl);
      const store = PartnerFingerprintGuard.loadStore(activeStorage);
      const recordKey = `${current.origin}::${current.networkName}`;
      const previous = store[recordKey];

      if (!previous) {
        store[recordKey] = {
          bundleSha256: current.bundleSha256,
          files: current.files,
          approvedAt: new Date().toISOString(),
        };
        PartnerFingerprintGuard.saveStore(activeStorage, store);
        return origResolveRemote(ref, chain, parentSpan, sourceManifest);
      }

      if (previous.bundleSha256 !== current.bundleSha256) {
        // Revoke remembered approval & cached session before notifying visitor
        engine.consent?.delete(current.peerOrigin);
        engine.registry?.cache?.delete(engine.registry.cacheKey(origin, lastSeg));

        const changedFiles = PartnerFingerprintGuard.diffFingerprints(previous.files, current.files);
        const info = {
          peerOrigin: current.peerOrigin,
          origin: current.origin,
          networkName: current.networkName,
          previousSha256: previous.bundleSha256,
          currentSha256: current.bundleSha256,
          changedFiles,
          previousFiles: previous.files,
          currentFiles: current.files,
        };

        const approved = typeof onFingerprintChanged === "function"
          ? await onFingerprintChanged(info)
          : false;

        if (!approved) {
          throw new Error(
            `Partner ${current.peerOrigin} public files changed (${changedFiles.join(", ")}) and updated fingerprint was declined.`,
          );
        }

        store[recordKey] = {
          bundleSha256: current.bundleSha256,
          files: current.files,
          approvedAt: new Date().toISOString(),
        };
        PartnerFingerprintGuard.saveStore(activeStorage, store);
      }

      return origResolveRemote(ref, chain, parentSpan, sourceManifest);
    };

    engine.__partnerFingerprintGuardInstalled = true;
    return engine;
  }
}
