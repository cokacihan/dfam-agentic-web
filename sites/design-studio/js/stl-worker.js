import { analyzeStlGeometry } from "./stl-bounding-box.js";

/**
 * Pure message handler for Web Worker STL geometry + BVH advanced analysis requests.
 * Exported so Node tests can verify exact worker protocol behavior without a browser.
 *
 * @param {{requestId: number, payload: ArrayBuffer|Uint8Array|string, options?: object}} message
 * @returns {{requestId: number, ok: boolean, result?: object, error?: string, durationMs: number}}
 */
export function handleAnalyzeMessage(message) {
  const requestId = message?.requestId ?? 0;
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  try {
    const result = analyzeStlGeometry(message?.payload, message?.options || {});
    const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
    return {
      requestId,
      ok: Boolean(result?.ok),
      result,
      durationMs: Number((t1 - t0).toFixed(2)),
    };
  } catch (error) {
    const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
    return {
      requestId,
      ok: false,
      result: {
        ok: false,
        reason: error?.message || "Unexpected STL worker analysis error.",
        field: "stl",
      },
      error: error?.message || String(error),
      durationMs: Number((t1 - t0).toFixed(2)),
    };
  }
}

// Register browser DedicatedWorkerGlobalScope listener only inside a real Web Worker.
if (
  typeof self !== "undefined"
  && typeof self.postMessage === "function"
  && typeof window === "undefined"
) {
  self.onmessage = (event) => {
    const response = handleAnalyzeMessage(event.data);
    self.postMessage(response);
  };
}
