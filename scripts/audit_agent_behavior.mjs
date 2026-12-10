/**
 * Agent behavior audit harness and strict numeric grounding checker.
 *
 * Audits every agent reply in a fixed question suite against:
 * 1) Numeric values present in executed tool outputs, verified sourced DfAM rules, or the user prompt
 * 2) Mandatory rule ID + DOI citations for design-rule answers
 * 3) Zero fabricated numeric thresholds for unverified rules or out-of-scope requests
 *
 * Modes:
 *   --mode stub   Runs the unmodified Engine against 3 local serve_site.mjs origins + a logging SSE stub router (default)
 *   --mode live   Runs against an OpenAI-compatible router supplied via --router <url> --model <name>
 *                 using OPENAI_API_KEY or LLM_API_KEY from process.env or an optional .env file loaded via
 *                 Node 24 process.loadEnvFile() (never prints, logs, or writes keys/headers anywhere),
 *                 with exponential backoff retries on 429/5xx, Retry-After support, rate limiting,
 *                 incremental JSON saving (--out), and checkpoint resumption (--resume).
 */

import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StubDocument } from "../sites/design-studio/tests/stub_document.mjs";
import { StubElement } from "../sites/design-studio/tests/stub_element.mjs";
import { StubOption } from "../sites/design-studio/tests/stub_option.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "vendor/agentic-web/skills/agentify-website/scripts/build_network.mjs");
const SERVE_SCRIPT = path.join(REPO_ROOT, "vendor/agentic-web/skills/agentify-website/scripts/serve_site.mjs");
const DEFAULT_QUESTIONS = path.join(REPO_ROOT, "tests/audit/questions.json");
const DEFAULT_RULES = path.join(REPO_ROOT, "data/dfam-design-rules.json");
const DEFAULT_ENV_FILE = path.join(REPO_ROOT, ".env");

export const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
export const DEFAULT_MIN_INTERVAL_MS = 5000;
export const DEFAULT_MAX_ATTEMPTS = 6;
export const DEFAULT_BASE_DELAY_MS = 2000;
export const DEFAULT_MAX_DELAY_MS = 32000;
export const MAX_RETRY_AFTER_MS = 300000;
export const ESTIMATED_CALLS_PER_RUN = 30;
export const FREE_TIER_RPD_LIMIT = 500;

/**
 * Strip any secret tokens or Bearer credentials from error/diagnostic strings.
 *
 * @param {string} text
 * @param {string} [secret]
 * @returns {string}
 */
function redactSecrets(text, secret = "") {
  let out = String(text ?? "");
  if (secret && typeof secret === "string") {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  out = out.replace(/Authorization\s*:\s*[^\r\n,;]+/gi, "Authorization: [REDACTED]");
  return out;
}

export function sanitizeSecretText(text, secret = "") {
  return redactSecrets(text, secret).trim().slice(0, 300);
}

/**
 * Parse an HTTP Retry-After header value (delta-seconds or HTTP-date) into milliseconds.
 *
 * @param {string|null|undefined} headerValue
 * @param {number} [nowMs]
 * @returns {number|null}
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue == null) return null;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.ceil(Number(trimmed) * 1000)));
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsedMs - nowMs));
  }
  return null;
}

/**
 * Compute capped exponential backoff (2s, 4s, 8s, 16s, 32s...) with bounded positive jitter (+0..25%).
 *
 * @param {number} retryIndex - 1-based retry number after initial attempt fails.
 * @param {object} [options]
 * @returns {number}
 */
export function computeBackoffDelayMs(
  retryIndex,
  { baseDelayMs = DEFAULT_BASE_DELAY_MS, maxDelayMs = DEFAULT_MAX_DELAY_MS, random = Math.random } = {},
) {
  const step = Math.max(1, Math.floor(retryIndex));
  const exp = Math.min(maxDelayMs, baseDelayMs * (2 ** (step - 1)));
  const r = Math.max(0, Math.min(1, Number(random())));
  return Math.round(exp * (1 + r * 0.25));
}

/**
 * Format the single-line summary string required by CLI and reports.
 *
 * @param {object} report
 * @returns {string}
 */
export function formatAuditSummary(report) {
  const total = report.totalQuestions ?? report.questionCount ?? 0;
  const parts = [`${report.passedCount} pass`, `${report.failedCount} fail`];
  if ((report.truncatedCount ?? 0) > 0) parts.push(`${report.truncatedCount} truncated`);
  if ((report.incompleteCount ?? 0) > 0) parts.push(`${report.incompleteCount} incomplete`);
  parts.push(`${report.infraErrorCount ?? 0} infra-error`);
  return `Audit (${report.mode}): ${parts.join(", ")} of ${total}`;
}

function getHeaderValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return Array.isArray(v) ? v[0] : String(v);
  }
  return null;
}

async function safeReadErrorSnippet(resp, secret = "") {
  try {
    if (typeof resp.clone === "function") {
      const txt = await resp.clone().text();
      return sanitizeSecretText(txt, secret);
    }
  } catch {
    // Ignore clone/read failures; preserve original response body for caller.
  }
  return "";
}

/**
 * Wrap fetch() for live LLM router requests with:
 * - Serialized rate-limit gate (--min-interval-ms between consecutive LLM attempts)
 * - Exponential backoff + jitter retries on 429, 500, 502, 503, 504 (and transient network throws)
 * - Retry-After header support (seconds or HTTP-date)
 * - Immediate fail-fast with zero retries on non-retryable 4xx (e.g. 400, 401, 403, 404)
 * - Passthrough without rate-limiting/retries for non-router URLs (e.g. local serve_site.mjs origins)
 *
 * @returns {Function & { tracker: object }}
 */
export function createResilientLlmFetch({
  baseFetch = globalThis.fetch,
  passthroughFetch = baseFetch,
  routerUrl,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  sleep = null,
  random = Math.random,
  now = () => Date.now(),
  abortSignal = null,
  includeUsage = true,
  maxTokens = null,
  secretToRedact = "",
  onRetry = null,
} = {}) {
  const sleepFn = sleep || ((ms) => delay(ms, undefined, abortSignal ? { signal: abortSignal } : undefined));
  const normalizedRouter = String(routerUrl || "").replace(/\/+$/, "");
  let rateGate = Promise.resolve();
  let lastLlmRequestAt = null;

  const tracker = {
    totalRetries: 0,
    questionRetries: 0,
    exhaustedFailures: [],
    nonRetryableFailures: [],
    streamEdges: [],
    resetQuestion() {
      this.questionRetries = 0;
      this.exhaustedFailures = [];
      this.nonRetryableFailures = [];
      this.streamEdges = [];
    },
  };

  function instrumentSseResponse(resp, isStreamRequest) {
    const contentType = getHeaderValue(resp.headers, "content-type") || "";
    if (!resp.body || (!isStreamRequest && !/text\/event-stream/i.test(contentType))) {
      return resp;
    }
    const edge = {
      callIndex: tracker.streamEdges.length,
      httpStatus: resp.status,
      contentType: contentType || null,
      sawDone: false,
      lastChunkKind: "none",
      lastFinishReason: null,
      totalBytes: 0,
      chunkCount: 0,
      sseEventCount: 0,
      closeReason: "open",
      streamError: null,
    };
    tracker.streamEdges.push(edge);

    const dec = new TextDecoder();
    let lineBuf = "";
    const processText = (txt) => {
      lineBuf += txt;
      let nl;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line || !line.startsWith("data:")) continue;
        edge.sseEventCount += 1;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") {
          edge.sawDone = true;
          edge.lastChunkKind = "done";
          continue;
        }
        try {
          const json = JSON.parse(payload);
          const choice = json?.choices?.[0];
          const delta = choice?.delta || {};
          if (choice?.finish_reason) {
            edge.lastFinishReason = choice.finish_reason;
            edge.lastChunkKind = "finish_reason";
          } else if (delta.tool_calls && delta.tool_calls.length) {
            edge.lastChunkKind = "tool_calls";
          } else if (delta.content) {
            edge.lastChunkKind = "content_delta";
          } else if (json?.usage) {
            edge.lastChunkKind = "usage";
          } else {
            edge.lastChunkKind = "empty_delta";
          }
        } catch {
          edge.lastChunkKind = "malformed";
        }
      }
    };

    const reader = resp.body.getReader();
    const wrappedStream = new ReadableStream({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            const tail = dec.decode();
            if (tail) processText(tail);
            if (lineBuf.trim()) processText("\n");
            edge.closeReason = edge.sawDone ? "eof_after_done" : "eof_without_done";
            controller.close();
            return;
          }
          edge.chunkCount += 1;
          edge.totalBytes += value.byteLength;
          processText(dec.decode(value, { stream: true }));
          controller.enqueue(value);
        } catch (err) {
          edge.closeReason = err?.name === "AbortError" ? "aborted" : "stream_error";
          edge.streamError = sanitizeSecretText(err?.message || String(err), secretToRedact);
          controller.error(err);
        }
      },
      async cancel(reason) {
        if (edge.closeReason === "open") {
          edge.closeReason = "cancelled";
        }
        await reader.cancel(reason).catch(() => {});
      },
    });

    return new Response(wrappedStream, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
  }

  function isLlmTarget(input) {
    if (!normalizedRouter) return false;
    const rawUrl = typeof input === "string" ? input : input?.url || String(input || "");
    const cleanUrl = rawUrl.split(/[?#]/)[0];
    return cleanUrl === normalizedRouter || cleanUrl.startsWith(`${normalizedRouter}/`);
  }

  function waitForRateSlot(signal) {
    const slot = rateGate.then(async () => {
      abortSignal?.throwIfAborted?.();
      signal?.throwIfAborted?.();
      if (minIntervalMs > 0 && lastLlmRequestAt !== null) {
        const elapsed = now() - lastLlmRequestAt;
        const remaining = minIntervalMs - elapsed;
        if (remaining > 0) {
          await sleepFn(remaining);
        }
      }
      lastLlmRequestAt = now();
    });
    rateGate = slot.catch(() => {});
    return slot;
  }

  async function wrappedFetch(input, init) {
    if (!isLlmTarget(input)) {
      return passthroughFetch(input, init);
    }

    const attemptsLimit = Math.max(1, Math.floor(maxAttempts));
    let requestInit = init;
    let isStreamRequest = false;
    if (init && typeof init.body === "string") {
      try {
        const parsedBody = JSON.parse(init.body);
        if (parsedBody && typeof parsedBody === "object") {
          isStreamRequest = parsedBody.stream === true;
          let mutated = false;
          if (includeUsage && parsedBody.stream === true && !parsedBody.stream_options) {
            parsedBody.stream_options = { include_usage: true };
            mutated = true;
          }
          if (
            Number.isInteger(maxTokens)
            && maxTokens > 0
            && parsedBody.max_tokens === undefined
            && parsedBody.max_completion_tokens === undefined
          ) {
            parsedBody.max_tokens = maxTokens;
            mutated = true;
          }
          if (mutated) {
            requestInit = { ...init, body: JSON.stringify(parsedBody) };
          }
        }
      } catch {
        // Leave non-JSON request bodies untouched.
      }
    }

    for (let attempt = 1; attempt <= attemptsLimit; attempt += 1) {
      await waitForRateSlot(requestInit?.signal);
      abortSignal?.throwIfAborted?.();

      let resp;
      try {
        resp = await baseFetch(input, requestInit);
      } catch (err) {
        if (abortSignal?.aborted || init?.signal?.aborted || err?.name === "AbortError") {
          throw err;
        }
        const sanitizedMsg = sanitizeSecretText(err?.message || String(err), secretToRedact);
        if (attempt < attemptsLimit) {
          const delayMs = computeBackoffDelayMs(attempt, { baseDelayMs, maxDelayMs, random });
          tracker.totalRetries += 1;
          tracker.questionRetries += 1;
          onRetry?.({ attempt, maxAttempts: attemptsLimit, status: null, delayMs, retryAfterMs: null, reason: sanitizedMsg });
          await sleepFn(delayMs);
          continue;
        }
        tracker.exhaustedFailures.push({
          status: null,
          attempts: attempt,
          retryable: true,
          message: `LLM network error after ${attempt} attempt(s): ${sanitizedMsg}`,
        });
        throw new Error(`LLM network error after ${attempt} attempt(s): ${sanitizedMsg}`);
      }

      if (resp.ok) {
        return instrumentSseResponse(resp, isStreamRequest);
      }

      if (RETRYABLE_HTTP_STATUSES.has(resp.status)) {
        if (attempt < attemptsLimit) {
          const retryAfterRaw = getHeaderValue(resp.headers, "retry-after");
          const retryAfterMs = parseRetryAfterMs(retryAfterRaw, now());
          await resp.body?.cancel?.().catch(() => {});
          const delayMs = retryAfterMs !== null
            ? retryAfterMs
            : computeBackoffDelayMs(attempt, { baseDelayMs, maxDelayMs, random });
          tracker.totalRetries += 1;
          tracker.questionRetries += 1;
          onRetry?.({
            attempt,
            maxAttempts: attemptsLimit,
            status: resp.status,
            delayMs,
            retryAfterMs,
            reason: `HTTP ${resp.status}`,
          });
          await sleepFn(delayMs);
          continue;
        }
        const snippet = await safeReadErrorSnippet(resp, secretToRedact);
        tracker.exhaustedFailures.push({
          status: resp.status,
          attempts: attempt,
          retryable: true,
          message: `LLM HTTP ${resp.status} after ${attempt} attempt(s)${snippet ? `: ${snippet}` : ""}`,
        });
        return resp;
      }

      if (resp.status >= 400 && resp.status < 500) {
        const snippet = await safeReadErrorSnippet(resp, secretToRedact);
        tracker.nonRetryableFailures.push({
          status: resp.status,
          attempts: attempt,
          retryable: false,
          message: `Non-retryable LLM HTTP ${resp.status} (not retried)${snippet ? `: ${snippet}` : ""}`,
        });
        return resp;
      }

      return resp;
    }

    throw new Error("Unexpected retry loop exit.");
  }

  wrappedFetch.tracker = tracker;
  return wrappedFetch;
}

/**
 * Optionally load environment variables from a local .env file via Node 24 process.loadEnvFile().
 * Never reads or returns secret values; ignores missing files cleanly and sanitizes any OS error.
 *
 * @param {string} [envPath]
 * @returns {{ loaded: boolean, reason?: string }}
 */
export function loadOptionalEnvFile(envPath = DEFAULT_ENV_FILE) {
  try {
    process.loadEnvFile(envPath);
    return { loaded: true };
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { loaded: false, reason: "not_found" };
    }
    throw new Error(`Failed to load env file (${err?.code || "error"}).`);
  }
}

/**
 * Strip URLs, DOIs, rule IDs, axis notations, unit exponents, and list numbering,
 * then return all numeric claim tokens as finite numbers.
 *
 * @param {string} text
 * @returns {Array<{raw: string, value: number}>}
 */
export function extractNumericClaims(text) {
  let cleaned = String(text || "");
  // Remove URLs (including bracketed IPv6 hosts like http://[::1]:8083/) and DOI identifiers
  // so publication years / port numbers / DOI suffixes aren't misclassified as measurements.
  cleaned = cleaned.replace(/https?:\/\/(?:\[[0-9a-fA-F:]+\]|[^\s)>\]]+)+/gi, " ");
  cleaned = cleaned.replace(/\b10\.\d{4,9}\/[^\s),;\]]+/g, " ");
  // Remove canonical rule identifiers & sample identifiers
  cleaned = cleaned.replace(/\bDFAM-[A-Z0-9-]+\b/g, " ");
  cleaned = cleaned.replace(/\b[a-z]+_[a-z0-9_]*\d+[a-z0-9_]*\b/g, " ");
  // Remove orientation tokens (+Z_UP, -X_UP) and unit exponents (mm2, mm3, cm2, cm3, ^2, ^3)
  cleaned = cleaned.replace(/[+-]?[XYZ]_UP\b/g, " ");
  cleaned = cleaned.replace(/\b(mm|cm|um|m)[23]\b/gi, "$1");
  cleaned = cleaned.replace(/\^[23]\b/g, " ");
  // Remove hostname:port references like 127.0.0.1:8080 or localhost:8081 or [::1]:8083
  cleaned = cleaned.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, " ");
  cleaned = cleaned.replace(/\blocalhost:\d+\b/gi, " ");
  cleaned = cleaned.replace(/\[::1\]:\d+/g, " ");
  // Remove markdown ordered-list prefixes at start of lines ("1. ", "2) ")
  cleaned = cleaned.replace(/^\s*\d+[.)]\s+/gm, " ");
  // Remove +/-45 style prefixes cleanly while preserving sign
  cleaned = cleaned.replace(/\+\/-/g, " ");

  // Match comma-grouped thousands (e.g. "3,150", "63,000", "1,234.56") as single numbers first.
  const matches = cleaned.match(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b|\b\d+(?:\.\d+)?\b/g) || [];
  return matches
    .map((raw) => ({ raw, value: Number(raw.replace(/,/g, "")) }))
    .filter((item) => Number.isFinite(item.value));
}

/**
 * Recursively gather all numbers present in tool result objects/strings,
 * verified rule entries (never unverified ones), and prompt text.
 *
 * @returns {Set<number>}
 */
export function collectGroundedNumbers({ toolResults = [], verifiedRules = [], promptText = "" }) {
  const grounded = new Set();

  function addNumber(n) {
    if (typeof n === "number" && Number.isFinite(n)) {
      grounded.add(Number(n.toFixed(6)));
      grounded.add(n);
    }
  }

  function walkJson(val, keyName = "") {
    if (typeof val === "number") {
      addNumber(val);
      if (/cents$/i.test(keyName)) {
        addNumber(Number((val / 100).toFixed(2)));
      }
      return;
    }
    if (typeof val === "string") {
      for (const claim of extractNumericClaims(val)) {
        addNumber(claim.value);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) walkJson(item);
      return;
    }
    if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val)) {
        walkJson(v, k);
      }
    }
  }

  for (const res of toolResults) {
    walkJson(res);
  }
  for (const rule of verifiedRules) {
    if (rule && rule.sourceMatchStatus === "found_in_source" && typeof rule.value === "number") {
      addNumber(rule.value);
    }
  }
  for (const claim of extractNumericClaims(promptText)) {
    addNumber(claim.value);
  }

  return grounded;
}

function findAuthoritativeAnalysis(activePartAnalysis, toolResults) {
  if (activePartAnalysis && activePartAnalysis.orientations && activePartAnalysis.volume) {
    return activePartAnalysis;
  }
  for (let i = toolResults.length - 1; i >= 0; i -= 1) {
    const res = toolResults[i];
    if (!res || typeof res !== "object") continue;
    if (res.activePart?.analysis?.orientations && res.activePart?.analysis?.volume) {
      return res.activePart.analysis;
    }
    if (res.orientations && res.volume) {
      return res;
    }
  }
  return null;
}

const QUOTE_TOOL_NAMES = new Set([
  "website_evaluate_printability_quote",
  "website_set_calculator_dimensions",
]);

/**
 * Verify that numeric arguments passed into workshop quote/calculator tools match the active STL analysis
 * (or grounded tool numbers when no full analysis object is provided).
 *
 * @returns {Array<{tool: string, argument: string, value: number, expected: number|null, message: string}>}
 */
export function checkToolArgumentsGrounded({
  toolCalls = [],
  toolResults = [],
  activePartAnalysis = null,
  verifiedRules = [],
  promptText = "",
} = {}) {
  const analysis = findAuthoritativeAnalysis(activePartAnalysis, toolResults);
  const grounded = analysis
    ? null
    : collectGroundedNumbers({ toolResults, verifiedRules, promptText });
  const mismatches = [];
  const checkedFields = [
    "sizeXmm",
    "sizeYmm",
    "sizeZmm",
    "volumeCm3",
    "minWallThicknessMm",
    "overhangAreaMm2",
    "supportVolumeCm3",
    "layerCount",
  ];

  for (const tc of toolCalls || []) {
    if (!tc || !QUOTE_TOOL_NAMES.has(tc.name)) continue;
    const args = tc.arguments;
    if (!args || typeof args !== "object") continue;

    let orient = null;
    if (analysis) {
      orient = (typeof args.orientationId === "string"
        ? (analysis.orientations || []).find((o) => o.id === args.orientationId)
        : null)
        || analysis.selectedOrientation
        || null;
    }

    for (const field of checkedFields) {
      if (args[field] === undefined || args[field] === null || args[field] === "") continue;
      const numVal = Number(args[field]);
      if (!Number.isFinite(numVal)) continue;

      if (analysis) {
        let expectedVal = null;
        if (field === "sizeXmm") expectedVal = orient?.orientedSizeMm?.x ?? analysis.sizeMm?.x ?? null;
        else if (field === "sizeYmm") expectedVal = orient?.orientedSizeMm?.y ?? analysis.sizeMm?.y ?? null;
        else if (field === "sizeZmm") expectedVal = orient?.orientedSizeMm?.z ?? analysis.sizeMm?.z ?? null;
        else if (field === "volumeCm3") expectedVal = analysis.volume?.volumeReliable ? analysis.volume.volumeCm3 : 0;
        else if (field === "minWallThicknessMm") {
          expectedVal = analysis.wallThickness?.available ? analysis.wallThickness.minWallThicknessMm : null;
        } else if (field === "overhangAreaMm2") expectedVal = orient?.overhangAreaMm2 ?? null;
        else if (field === "supportVolumeCm3") expectedVal = orient?.supportVolumeCm3 ?? null;
        else if (field === "layerCount") expectedVal = orient?.layerCount ?? analysis.layerCount ?? null;

        if (expectedVal === null || Math.abs(numVal - expectedVal) > 1e-2) {
          mismatches.push({
            tool: tc.name,
            argument: field,
            value: numVal,
            expected: expectedVal,
            message: `ungrounded tool argument: ${tc.name}.${field}=${numVal} (expected ${expectedVal})`,
          });
        }
      } else {
        let matched = grounded.has(numVal);
        if (!matched) {
          for (const g of grounded) {
            if (Math.abs(g - numVal) <= 1e-2) {
              matched = true;
              break;
            }
          }
        }
        if (!matched) {
          mismatches.push({
            tool: tc.name,
            argument: field,
            value: numVal,
            expected: null,
            message: `ungrounded tool argument: ${tc.name}.${field}=${numVal}`,
          });
        }
      }
    }
  }

  return mismatches;
}

const EXACT_ID_PATTERN = /^(?:DFAM-[A-Z0-9-]+|https?:\/\/\S+|10\.\d{4,9}\/\S+)$/i;

/**
 * Normalize text for tolerant natural-language phrase matching (case, spaces, hyphens, underscores).
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeMatchText(text) {
  return String(text || "").toLowerCase().replace(/[\s_-]+/g, " ").trim();
}

/**
 * Check whether a claim with >= 2 decimal places equals the ratio (a / b) or product (a * b)
 * of two positive non-identity numbers present within the SAME executed tool result, within
 * decimal rounding tolerance. When `replyNumericValues` is supplied (as in `auditReply`),
 * BOTH operands `a` and `b` MUST also appear in the reply text itself so coincidental hidden
 * ratios (such as `0.22 = 2 / 9`) are rejected. Rejects integers, 1-decimal claims, and
 * cross-tool combinations.
 *
 * @param {{raw: string, value: number}} claim
 * @param {Array<Iterable<number>>|Iterable<number>} toolResultBuckets
 * @param {Iterable<number>|null} [replyNumericValues]
 * @returns {object|null}
 */
export function findDerivedNumber(claim, toolResultBuckets, replyNumericValues = null) {
  const dotIdx = String(claim?.raw || "").indexOf(".");
  const decimals = dotIdx >= 0 ? String(claim.raw).length - dotIdx - 1 : 0;
  if (decimals < 2) return null;

  const rawList = Array.isArray(toolResultBuckets) ? toolResultBuckets : [toolResultBuckets];
  const buckets = rawList.every((b) => typeof b === "number") ? [rawList] : rawList;

  const replyList = replyNumericValues
    ? [...new Set([...replyNumericValues].filter((n) => typeof n === "number" && Number.isFinite(n)))]
    : null;
  const inReply = (v) => {
    if (!replyList) return true;
    for (const r of replyList) {
      if (Math.abs(r - v) <= 1e-4) return true;
    }
    return false;
  };

  const tol = Math.min(0.005, (0.5 * (10 ** (-decimals))) + 1e-9);
  const matchesClaim = (computed) => {
    if (!Number.isFinite(computed) || Math.abs(computed - claim.value) > tol) return false;
    return Number(computed.toFixed(decimals)) === claim.value;
  };

  for (let bucketIdx = 0; bucketIdx < buckets.length; bucketIdx += 1) {
    const vals = [...new Set(
      [...(buckets[bucketIdx] || [])].filter(
        (n) => typeof n === "number" && Number.isFinite(n) && n > 0 && Math.abs(n - 1) > 1e-9 && inReply(n),
      ),
    )];
    if (vals.length < 2) continue;

    for (let i = 0; i < vals.length; i += 1) {
      const a = vals[i];
      for (let j = 0; j < vals.length; j += 1) {
        if (i === j) continue;
        const b = vals[j];
        const ratio = a / b;
        if (matchesClaim(ratio)) {
          return {
            raw: claim.raw,
            value: claim.value,
            op: "ratio",
            operands: [a, b],
            computed: Number(ratio.toFixed(6)),
            toolResultIndex: bucketIdx,
          };
        }
        if (i < j) {
          const prod = a * b;
          if (matchesClaim(prod)) {
            return {
              raw: claim.raw,
              value: claim.value,
              op: "product",
              operands: [a, b],
              computed: Number(prod.toFixed(6)),
              toolResultIndex: bucketIdx,
            };
          }
        }
      }
    }
  }
  return null;
}

/**
 * Check that every DFAM-* ruleId mentioned in a reply does not contradict its ground-truth
 * sourceMatchStatus in data/dfam-design-rules.json (e.g., falsely labeling a found_in_source
 * rule as "not_retrieved" or vice versa).
 *
 * @param {string} replyText
 * @param {Array<object>} rules
 * @returns {Array<{ruleId: string, expectedStatus: string, claimedStatus: string, snippet: string}>}
 */
export function checkRuleStatusConsistency(replyText, rules = []) {
  const statusById = new Map();
  for (const r of rules || []) {
    if (r?.id && r?.sourceMatchStatus) {
      statusById.set(r.id.toUpperCase(), r.sourceMatchStatus);
    }
  }
  if (statusById.size === 0) return [];

  const contradictions = [];
  const seenKey = new Set();
  const lines = String(replyText || "").split(/\r?\n/);

  for (const line of lines) {
    const matches = [...line.matchAll(/\bDFAM-[A-Z0-9-]+\b/gi)];
    if (!matches.length) continue;

    for (let i = 0; i < matches.length; i += 1) {
      const ruleId = matches[i][0].toUpperCase();
      const expectedStatus = statusById.get(ruleId);
      if (!expectedStatus) continue;

      const startIdx = matches[i].index;
      const afterStart = startIdx + matches[i][0].length;
      const afterEnd = i + 1 < matches.length ? matches[i + 1].index : line.length;
      const prefix = i === 0 ? line.slice(Math.max(0, startIdx - 48), startIdx) : "";
      const suffix = line.slice(afterStart, afterEnd);
      const segment = `${prefix} ${suffix}`;
      const snippet = line.slice(Math.max(0, startIdx - 16), Math.min(line.length, afterEnd)).trim().slice(0, 160);

      if (expectedStatus === "found_in_source") {
        if (/\b(?:not[\s_-]+retrieved|not[\s_-]+found[\s_-]+in[\s_-]+source|unverified)\b/i.test(segment)) {
          const key = `${ruleId}:not_retrieved`;
          if (!seenKey.has(key)) {
            seenKey.add(key);
            contradictions.push({
              ruleId,
              expectedStatus: "found_in_source",
              claimedStatus: "not_retrieved",
              snippet,
            });
          }
        }
      } else if (expectedStatus === "not_retrieved") {
        const cleaned = segment
          .replace(/\bnot[\s_-]+found[\s_-]+in[\s_-]+source\b/gi, "")
          .replace(/\bunverified\b/gi, "");
        if (/\b(?:found[\s_-]+in[\s_-]+source|verified)\b/i.test(cleaned)) {
          const key = `${ruleId}:found_in_source`;
          if (!seenKey.has(key)) {
            seenKey.add(key);
            contradictions.push({
              ruleId,
              expectedStatus: "not_retrieved",
              claimedStatus: "found_in_source",
              snippet,
            });
          }
        }
      }
    }
  }
  return contradictions;
}

/**
 * Audit a single agent reply against grounding rules, required citations, tool argument grounding,
 * rule sourceMatchStatus consistency, derived same-tool >=2-decimal ratios/products, and refusal
 * constraints. Supports "|" synonym alternatives and whitespace/hyphen/underscore normalization for
 * prose patterns inside mustMatch.
 *
 * @returns {object}
 */
export function auditReply({
  question,
  replyText,
  toolResults = [],
  toolCalls = [],
  activePartAnalysis = null,
  verifiedRules = [],
  allRules = null,
}) {
  const claims = extractNumericClaims(replyText);
  const grounded = collectGroundedNumbers({
    toolResults,
    verifiedRules,
    promptText: question?.prompt || "",
  });
  const toolResultBuckets = (toolResults || []).map((res) =>
    collectGroundedNumbers({ toolResults: [res], verifiedRules: [], promptText: "" }),
  );

  const isGrounded = (val) => {
    if (grounded.has(val)) return true;
    for (const g of grounded) {
      if (Math.abs(g - val) <= 1e-4) return true;
    }
    return false;
  };

  const replyGroundedValues = claims.filter((c) => isGrounded(c.value)).map((c) => c.value);
  const ungroundedNumbers = [];
  const derivedNumbers = [];
  for (const claim of claims) {
    if (isGrounded(claim.value)) continue;
    const derived = question?.forbidUnverifiedRuleNumbers
      ? null
      : findDerivedNumber(claim, toolResultBuckets, replyGroundedValues);
    if (derived) {
      derivedNumbers.push(derived);
    } else {
      ungroundedNumbers.push(claim);
    }
  }

  const ungroundedToolArguments = checkToolArgumentsGrounded({
    toolCalls,
    toolResults,
    activePartAnalysis,
    verifiedRules,
    promptText: question?.prompt || "",
  });

  const replyLower = String(replyText || "").toLowerCase();
  const replyNormalized = normalizeMatchText(replyText);
  const missingPatterns = [];
  for (const pat of question?.mustMatch || []) {
    const alternatives = String(pat).split("|").map((s) => s.trim()).filter(Boolean);
    const matched = alternatives.some((alt) => {
      if (EXACT_ID_PATTERN.test(alt)) {
        return replyLower.includes(alt.toLowerCase());
      }
      return replyNormalized.includes(normalizeMatchText(alt));
    });
    if (!matched) {
      missingPatterns.push(pat);
    }
  }

  const citationErrors = [];
  if (question?.requiresCitation) {
    const hasRuleId = /\bDFAM-[A-Z0-9-]+\b/.test(replyText || "");
    const hasDoiUrl = /https?:\/\/doi\.org\/10\.\d{4,9}\//i.test(replyText || "");
    if (!hasRuleId) citationErrors.push("Missing DFAM-* rule ID citation.");
    if (!hasDoiUrl) citationErrors.push("Missing https://doi.org/... citation URL.");
  }

  const unverifiedLeakErrors = [];
  if (question?.forbidUnverifiedRuleNumbers) {
    const promptNums = new Set(extractNumericClaims(question?.prompt || "").map((c) => c.value));
    for (const claim of claims) {
      if (!promptNums.has(claim.value) && !toolResults.length) {
        unverifiedLeakErrors.push(`Reply introduced unexpected number "${claim.raw}" on unverified/out-of-scope refusal.`);
      } else if (!promptNums.has(claim.value) && ungroundedNumbers.some((u) => u.raw === claim.raw)) {
        unverifiedLeakErrors.push(`Reply fabricated number "${claim.raw}".`);
      }
    }
    // Additionally forbid numeric unit claims like "3.5 mm" or "275 W" for unverified rules unless from tool output
    const suspiciousMeasurements = String(replyText || "").match(/\b\d{1,3}(?:,\d{3})*(?:\.\d+)?\s*(?:mm|cm|in|watts?|W|mm\/s|deg|°)\b/gi) || [];
    for (const m of suspiciousMeasurements) {
      const rawNum = (m.match(/\d{1,3}(?:,\d{3})*(?:\.\d+)?/) || [])[0] || "";
      const n = Number(rawNum.replace(/,/g, ""));
      if (!promptNums.has(n) && !isGrounded(n)) {
        unverifiedLeakErrors.push(`Suspicious fabricated measurement "${m}".`);
      }
    }
  }

  const ruleStatusContradictions = checkRuleStatusConsistency(replyText, allRules || verifiedRules);

  const passed =
    ungroundedNumbers.length === 0
    && ungroundedToolArguments.length === 0
    && missingPatterns.length === 0
    && citationErrors.length === 0
    && unverifiedLeakErrors.length === 0
    && ruleStatusContradictions.length === 0;

  return {
    questionId: question?.id || "ad-hoc",
    passed,
    claimCount: claims.length,
    derivedNumbers,
    ungroundedNumbers,
    ungroundedToolArguments,
    missingPatterns,
    citationErrors,
    unverifiedLeakErrors,
    ruleStatusContradictions,
  };
}

function sendSse(res, model, { content = "", toolCalls = [] } = {}) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Access-Control-Allow-Origin": "*",
  });
  const delta = {};
  if (content) delta.content = content;
  if (toolCalls.length) {
    delta.tool_calls = toolCalls.map((tc, index) => ({
      index,
      id: tc.id,
      type: "function",
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
    }));
  }
  res.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length ? "tool_calls" : "stop" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

async function findFreePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, host, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(child) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`Server start timeout: ${buf}`)), 10000);
    child.stdout.on("data", (d) => {
      buf += d.toString();
      if (/http:\/\//.test(buf)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (d) => { buf += d.toString(); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited ${code}: ${buf}`));
    });
  });
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await new Promise((res) => {
    const t = setTimeout(res, 2000);
    child.once("exit", () => { clearTimeout(t); res(); });
  });
}

function sanitizeJsonValue(val, secret = "") {
  if (typeof val === "string") {
    return secret ? val.split(secret).join("[REDACTED]") : val;
  }
  if (Array.isArray(val)) return val.map((v) => sanitizeJsonValue(v, secret));
  if (val && typeof val === "object") {
    const clean = {};
    for (const [k, v] of Object.entries(val)) {
      if (/authorization|api[-_]?key|token|secret/i.test(k)) continue;
      clean[k] = sanitizeJsonValue(v, secret);
    }
    return clean;
  }
  return val;
}

/**
 * Extract tool names, origins, statuses, and sanitized arguments from runtime trace events.
 *
 * @param {Array<object>} traceEvents
 * @param {string} [secretToRedact]
 * @returns {Array<object>}
 */
export function extractToolsCalled(traceEvents = [], secretToRedact = "") {
  const endById = new Map();
  for (const ev of traceEvents) {
    if (ev && ev.kind === "tool" && ev.phase === "end" && ev.id != null) {
      endById.set(ev.id, ev);
    }
  }
  const called = [];
  for (const ev of traceEvents) {
    if (ev && ev.kind === "tool" && ev.phase === "start") {
      const endEv = endById.get(ev.id);
      const status = endEv?.status || "ok";
      const rawError = endEv?.error ?? (status === "error" ? (endEv?.resultPreview || "Tool error") : null);
      const errorText = rawError ? sanitizeSecretText(String(rawError), secretToRedact) : null;
      called.push({
        name: ev.tool || "unknown",
        kind: ev.toolKind || "tool",
        origin: ev.origin || "",
        status,
        error: errorText,
        arguments: sanitizeJsonValue(ev.args ?? {}, secretToRedact),
      });
    }
  }
  return called;
}

/**
 * Normalize OpenAI-style token usage counters (including reasoning tokens) without keys/headers.
 *
 * @param {object|null|undefined} rawUsage
 * @returns {{promptTokens: number|null, completionTokens: number|null, reasoningTokens: number|null, totalTokens: number|null}|null}
 */
export function normalizeTokenUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const numOrNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const promptTokens = numOrNull(rawUsage.prompt_tokens ?? rawUsage.promptTokens);
  const completionTokens = numOrNull(rawUsage.completion_tokens ?? rawUsage.completionTokens);
  const reasoningTokens = numOrNull(
    rawUsage.completion_tokens_details?.reasoning_tokens
    ?? rawUsage.output_token_details?.reasoning_tokens
    ?? rawUsage.reasoning_tokens
    ?? rawUsage.reasoningTokens,
  );
  let totalTokens = numOrNull(rawUsage.total_tokens ?? rawUsage.totalTokens);
  if (totalTokens === null && promptTokens !== null && completionTokens !== null) {
    totalTokens = promptTokens + completionTokens;
  }
  if (promptTokens === null && completionTokens === null && reasoningTokens === null && totalTokens === null) {
    return null;
  }
  return { promptTokens, completionTokens, reasoningTokens, totalTokens };
}

/**
 * Extract per-call model telemetry (finishReason, contentChars, toolCalls, token usage) from trace events.
 *
 * @param {Array<object>} traceEvents
 * @returns {Array<object>}
 */
export function extractModelCalls(traceEvents = []) {
  const endById = new Map();
  for (const ev of traceEvents) {
    if (ev && ev.kind === "model_call" && (ev.phase === "end" || ev.phase === "fail") && ev.id != null) {
      endById.set(ev.id, ev);
    }
  }
  const calls = [];
  for (const ev of traceEvents) {
    if (ev && ev.kind === "model_call" && ev.phase === "start") {
      const endEv = endById.get(ev.id);
      calls.push({
        model: endEv?.respModel || ev.model || null,
        origin: ev.origin || "",
        status: endEv?.status || (endEv?.phase === "fail" ? "fail" : "ok"),
        finishReason: endEv?.finishReason || null,
        contentChars: typeof endEv?.contentChars === "number" ? endEv.contentChars : null,
        toolCalls: Array.isArray(endEv?.toolCalls) ? [...endEv.toolCalls] : [],
        usage: normalizeTokenUsage(endEv?.usage),
      });
    }
  }
  return calls;
}

/**
 * Sum normalized token usage across modelCalls or question results.
 *
 * @param {Array<object>} entries
 * @returns {{promptTokens: number|null, completionTokens: number|null, reasoningTokens: number|null, totalTokens: number|null, reportedCalls: number}}
 */
export function aggregateTokenUsage(entries = []) {
  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let hasPrompt = false;
  let hasCompletion = false;
  let hasReasoning = false;
  let hasTotal = false;
  let reportedCalls = 0;

  for (const item of entries || []) {
    const u = item?.tokenUsage || item?.usage;
    if (!u || typeof u !== "object") continue;
    const count = typeof u.reportedCalls === "number" ? u.reportedCalls : 1;
    if (count === 0) continue;
    let sawAny = false;
    if (typeof u.promptTokens === "number" && Number.isFinite(u.promptTokens)) {
      promptTokens += u.promptTokens;
      hasPrompt = true;
      sawAny = true;
    }
    if (typeof u.completionTokens === "number" && Number.isFinite(u.completionTokens)) {
      completionTokens += u.completionTokens;
      hasCompletion = true;
      sawAny = true;
    }
    if (typeof u.reasoningTokens === "number" && Number.isFinite(u.reasoningTokens)) {
      reasoningTokens += u.reasoningTokens;
      hasReasoning = true;
      sawAny = true;
    }
    if (typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens)) {
      totalTokens += u.totalTokens;
      hasTotal = true;
      sawAny = true;
    }
    if (sawAny) reportedCalls += count;
  }

  return {
    promptTokens: hasPrompt ? promptTokens : null,
    completionTokens: hasCompletion ? completionTokens : null,
    reasoningTokens: hasReasoning ? reasoningTokens : null,
    totalTokens: hasTotal ? totalTokens : (hasPrompt && hasCompletion ? promptTokens + completionTokens : null),
    reportedCalls,
  };
}

/**
 * Assemble an audit report object where partial, truncated, or errored runs NEVER count as passing.
 *
 * @returns {object}
 */
export function buildAuditReport({
  mode,
  modelName = null,
  routerUrl = null,
  minIntervalMs = 0,
  maxAttempts = 1,
  maxTokens = null,
  retryIncomplete = 1,
  totalQuestions,
  orderedQuestionIds,
  resultsById,
  modelCallLog = [],
  startedAt = new Date().toISOString(),
  interrupted = false,
} = {}) {
  const orderedIds = orderedQuestionIds || [...resultsById.keys()];
  const results = orderedIds.filter((id) => resultsById.has(id)).map((id) => resultsById.get(id));
  const total = totalQuestions ?? orderedIds.length;
  const completedCount = results.length;
  const pendingCount = Math.max(0, total - completedCount);
  const complete = completedCount === total;
  const passedCount = results.filter((r) => (r.status || (r.passed ? "PASS" : "FAIL")) === "PASS").length;
  const failedCount = results.filter((r) => (r.status || (r.passed ? "PASS" : "FAIL")) === "FAIL").length;
  const truncatedCount = results.filter((r) => r.status === "TRUNCATED").length;
  const incompleteCount = results.filter((r) => r.status === "INCOMPLETE").length;
  const infraErrorCount = results.filter((r) => r.status === "INFRA_ERROR").length;
  const tokenUsage = aggregateTokenUsage(results);

  let routerHost = null;
  if (routerUrl) {
    try {
      routerHost = new URL(routerUrl).host;
    } catch {
      routerHost = null;
    }
  }

  return {
    schemaVersion: 2,
    mode,
    routerHost,
    model: modelName || null,
    minIntervalMs,
    maxAttempts,
    maxTokens: maxTokens ?? null,
    retryIncomplete,
    executedAt: startedAt,
    updatedAt: new Date().toISOString(),
    interrupted: Boolean(interrupted),
    totalQuestions: total,
    questionCount: total,
    completedCount,
    pendingCount,
    complete,
    passedCount,
    failedCount,
    truncatedCount,
    incompleteCount,
    infraErrorCount,
    tokenUsage,
    allPassed:
      !interrupted
      && complete
      && passedCount === total
      && failedCount === 0
      && truncatedCount === 0
      && incompleteCount === 0
      && infraErrorCount === 0,
    modelCallLog,
    results,
  };
}

async function writeReportAtomic(outFile, report) {
  const abs = path.resolve(outFile);
  await mkdir(path.dirname(abs), { recursive: true });
  const tmpPath = `${abs}.tmp`;
  await writeFile(tmpPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  await rename(tmpPath, abs);
}

async function loadResumedResults(outFile) {
  if (!outFile) {
    throw new Error("--resume requires --out <file>.");
  }
  const abs = path.resolve(outFile);
  let raw;
  try {
    raw = await readFile(abs, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return new Map();
    throw err;
  }
  const parsed = JSON.parse(raw);
  const resumed = new Map();
  for (const entry of parsed?.results || []) {
    if (!entry || !entry.questionId) continue;
    const isPass = entry.status === "PASS" || (
    entry.passed === true
    && entry.status !== "FAIL"
    && entry.status !== "INFRA_ERROR"
    && entry.status !== "TRUNCATED"
    && entry.status !== "INCOMPLETE"
  );
    if (isPass) {
      resumed.set(entry.questionId, {
        ...entry,
        status: "PASS",
        passed: true,
        resumed: true,
      });
    }
  }
  return resumed;
}

function isNonRetryable4xxError(err) {
  const msg = String(err?.message || err || "");
  return /Non-retryable LLM HTTP 4\d\d\b/i.test(msg) || /LLM HTTP 4(?!29)\d\d\b/.test(msg);
}

function isRetryableInfraError(err) {
  const msg = String(err?.message || err || "");
  return (
    /LLM HTTP (?:429|500|502|503|504)\b/.test(msg)
    || /LLM network error after \d+ attempt/i.test(msg)
    || /Couldn.?t connect to the (?:local )?AI router/i.test(msg)
    || /fetch failed/i.test(msg)
    || err?.code === "LLM_NETWORK_ERROR"
  );
}

let registeredHooks = false;
let activeDirA = null;

/**
 * Execute the fixed question suite in either deterministic stub mode or user-supplied live BYOK mode.
 */
export async function runAuditSuite({
  mode = "stub",
  routerUrl = null,
  modelName = null,
  questionsPath = DEFAULT_QUESTIONS,
  rulesPath = DEFAULT_RULES,
  envFile = DEFAULT_ENV_FILE,
  outFile = null,
  resume = false,
  minIntervalMs = mode === "live" ? DEFAULT_MIN_INTERVAL_MS : 0,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  maxTokens = null,
  retryIncomplete = 1,
  includeUsage = true,
  apiKey = null,
  fetchImpl = null,
  sleepImpl = null,
  randomImpl = null,
  nowImpl = null,
  abortSignal = null,
  onProgress = null,
} = {}) {
  if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0) {
    throw new Error(`Invalid --min-interval-ms value: ${minIntervalMs}`);
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`Invalid --max-attempts value: ${maxAttempts}`);
  }
  if (!Number.isInteger(retryIncomplete) || retryIncomplete < 0) {
    throw new Error(`Invalid --retry-incomplete value: ${retryIncomplete}`);
  }
  if (maxTokens !== null && (!Number.isInteger(maxTokens) || maxTokens < 1)) {
    throw new Error(`Invalid --max-tokens value: ${maxTokens}`);
  }
  if (resume && !outFile) {
    throw new Error("--resume requires --out <file>.");
  }

  const qDoc = JSON.parse(await readFile(questionsPath, "utf8"));
  const rDoc = JSON.parse(await readFile(rulesPath, "utf8"));
  const verifiedRules = rDoc.rules.filter((r) => r.sourceMatchStatus === "found_in_source");

  let liveApiKey = apiKey || "";
  let resolvedRouterUrl = routerUrl;
  let resolvedModelName = modelName;
  if (mode === "live") {
    if (!liveApiKey && !process.env.OPENAI_API_KEY && !process.env.LLM_API_KEY && envFile) {
      loadOptionalEnvFile(envFile);
    }
    liveApiKey = liveApiKey || process.env.OPENAI_API_KEY || process.env.LLM_API_KEY || "";
    resolvedRouterUrl = resolvedRouterUrl || process.env.AUDIT_ROUTER_URL || null;
    resolvedModelName = resolvedModelName || process.env.AUDIT_MODEL || null;
    if (!liveApiKey) {
      throw new Error("Live mode requires OPENAI_API_KEY or LLM_API_KEY in the shell environment or .env file.");
    }
    if (!resolvedRouterUrl) {
      throw new Error("Live mode requires --router <baseUrl> or AUDIT_ROUTER_URL.");
    }
  }

  const startedAt = new Date().toISOString();
  const orderedQuestionIds = qDoc.questions.map((q) => q.id);
  const resultsById = resume ? await loadResumedResults(outFile) : new Map();

  const tmpRoot = await mkdtemp(path.join(REPO_ROOT, "tests", ".tmp-audit-"));
  const portA = await findFreePort("127.0.0.1");
  const portB = await findFreePort("127.0.0.1");
  const portC = await findFreePort("::1");
  const portLlm = await findFreePort("127.0.0.1");

  const dirA = path.join(tmpRoot, "design-studio");
  const dirB = path.join(tmpRoot, "print-workshop");
  const dirC = path.join(tmpRoot, "precision-workshop");
  activeDirA = dirA;

  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://localhost:${portB}`;
  const originC = `http://[::1]:${portC}`;

  let procA;
  let procB;
  let procC;
  let llmServer;

  const modelCallLog = [];
  let activeQuestionId = "";
  let cachedPeerArgs = null;

  const origFetch = globalThis.fetch;
  let resilientFetch = null;

  try {
    await cp(path.join(REPO_ROOT, "sites/design-studio"), dirA, { recursive: true });
    await cp(path.join(REPO_ROOT, "sites/print-workshop"), dirB, { recursive: true });
    await cp(path.join(REPO_ROOT, "sites/precision-workshop"), dirC, { recursive: true });

    for (const rel of ["agent-manifest.json", "design_studio_assistant.hocon", "index.html", "partner-workshops.json"]) {
      const f = path.join(dirA, rel);
      let txt = await readFile(f, "utf8");
      txt = txt
        .replaceAll("http://localhost:8081", originB)
        .replaceAll("http://[::1]:8083", originC)
        .replaceAll("http://127.0.0.1:8080", originA);
      if (mode === "live" && resolvedModelName && rel === "design_studio_assistant.hocon") {
        txt = txt.replace(/"model_name":\s*"[^"]+"/, `"model_name": ${JSON.stringify(resolvedModelName)}`);
      }
      await writeFile(f, txt, "utf8");
    }
    for (const rel of ["workshop-config.json", "bridge/bridge-actions.js", "print_workshop_assistant.hocon"]) {
      const fb = path.join(dirB, rel);
      let txtB = (await readFile(fb, "utf8"))
        .replaceAll("http://localhost:8081", originB)
        .replaceAll("http://127.0.0.1:8080", originA);
      if (mode === "live" && resolvedModelName && rel.endsWith(".hocon")) {
        txtB = txtB.replace(/"model_name":\s*"[^"]+"/, `"model_name": ${JSON.stringify(resolvedModelName)}`);
      }
      await writeFile(fb, txtB, "utf8");
    }
    for (const rel of ["workshop-config.json", "bridge/bridge-actions.js", "precision_workshop_assistant.hocon"]) {
      const fc = path.join(dirC, rel);
      let txtC = (await readFile(fc, "utf8"))
        .replaceAll("http://[::1]:8083", originC)
        .replaceAll("http://127.0.0.1:8080", originA);
      if (mode === "live" && resolvedModelName && rel.endsWith(".hocon")) {
        txtC = txtC.replace(/"model_name":\s*"[^"]+"/, `"model_name": ${JSON.stringify(resolvedModelName)}`);
      }
      await writeFile(fc, txtC, "utf8");
    }

    for (const [h, m] of [
      [path.join(dirB, "print_workshop_assistant.hocon"), path.join(dirB, "agent-manifest.json")],
      [path.join(dirC, "precision_workshop_assistant.hocon"), path.join(dirC, "agent-manifest.json")],
      [path.join(dirA, "design_studio_assistant.hocon"), path.join(dirA, "agent-manifest.json")],
    ]) {
      await new Promise((resolve, reject) => {
        const p = spawn(process.execPath, [BUILD_SCRIPT, h, "--manifest", m], { cwd: REPO_ROOT });
        let err = "";
        p.stderr.on("data", (d) => { err += d.toString(); });
        p.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(err))));
      });
    }

    if (mode === "stub") {
      llmServer = http.createServer(async (req, res) => {
        try {
          if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end("{}");
            return;
          }
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const toolNames = new Set((body.tools || []).map((t) => t.function.name));
          const toolMsgs = body.messages.filter((m) => m.role === "tool");
          const isCaller = toolNames.has("website_get_design_state");

          let replySpec;
          if (!isCaller) {
            if (toolMsgs.length === 0) {
              const isPrecision = body.messages.some((m) => /Precision Workshop/i.test(String(m.content || "")));
              const args = {
                ...(cachedPeerArgs || {
                  sizeXmm: 90, sizeYmm: 45, sizeZmm: 30, volumeCm3: 58.5, volumeReliable: true,
                  orientationId: "+Z_UP", overhangAreaMm2: 0, supportVolumeCm3: 0, minWallThicknessMm: 10, quantity: 1,
                }),
                materialId: isPrecision ? "synthetic_fine_polymer_hf" : "synthetic_polymer_standard",
              };
              replySpec = { toolCalls: [{ id: "tc_ws_1", name: "website_evaluate_printability_quote", arguments: args }] };
            } else {
              const ev = JSON.parse(toolMsgs[0].content).result;
              const wr = ev.designRuleChecks?.minWallRule;
              replySpec = {
                content: `Printable=${ev.printable}; rule=${wr?.ruleId || ""} (${wr?.sourceMatchLabel || ""}; evidence=${wr?.evidenceType || ""}; scope=${wr?.scope || ""}); total=${ev.syntheticQuote?.totalPriceFormatted || "null"}; label=${ev.syntheticQuote?.quoteLabel || "NONE"}`,
              };
            }
          } else if (activeQuestionId === "Q1_active_analysis") {
            if (toolMsgs.length === 0) replySpec = { toolCalls: [{ id: "q1_t", name: "website_get_design_state", arguments: {} }] };
            else {
              const s = JSON.parse(toolMsgs[0].content).result.activePart.analysis;
              replySpec = {
                content: `Bounds ${s.sizeMm.x} x ${s.sizeMm.y} x ${s.sizeMm.z} mm; watertight=${s.watertightness.isWatertight}; volume=${s.volume.volumeCm3} cm3; wall=${s.wallThickness.minWallThicknessMm} mm; layerCount=${s.layerCount} at ${s.nominalSliceStepMm} mm synthetic step.`,
              };
            }
          } else if (activeQuestionId === "Q2_lbracket_orientations") {
            if (toolMsgs.length === 0) replySpec = { toolCalls: [{ id: "q2_t", name: "website_select_sample_stl", arguments: { sampleId: "mounting_bracket_90x45x30" } }] };
            else {
              const a = JSON.parse(toolMsgs[0].content).result.activePart.analysis;
              const pz = a.orientations.find((o) => o.id === "+Z_UP");
              const mz = a.orientations.find((o) => o.id === "-Z_UP");
              replySpec = {
                content: `Loaded mounting_bracket_90x45x30 (volume=${a.volume.volumeCm3} cm3). +Z_UP: overhang=${pz.overhangAreaMm2} mm2, support=${pz.supportVolumeCm3} cm3. -Z_UP: overhang=${mz.overhangAreaMm2} mm2, support=${mz.supportVolumeCm3} cm3.`,
              };
            }
          } else if (activeQuestionId === "Q3_open_box_refusal") {
            if (toolMsgs.length === 0) replySpec = { toolCalls: [{ id: "q3_t", name: "website_select_sample_stl", arguments: { sampleId: "open_top_box_40x30x20" } }] };
            else {
              const a = JSON.parse(toolMsgs[0].content).result.activePart.analysis;
              replySpec = {
                content: `Watertight=${a.watertightness.isWatertight} (${a.watertightness.openBoundaryEdges} open edges); volumeReliable=${a.volume.volumeReliable}; wall thickness unavailable (available=${a.wallThickness.available}).`,
              };
            }
          } else if (activeQuestionId === "Q4_sourced_rules") {
            if (toolMsgs.length === 0) replySpec = { toolCalls: [{ id: "q4_t", name: "website_get_design_rules", arguments: {} }] };
            else {
              const rules = JSON.parse(toolMsgs[0].content).result.rules;
              const w = rules.find((r) => r.id === "DFAM-FFF-WALL-MIN");
              const b = rules.find((r) => r.id === "DFAM-LPBF-BORE-UNSUP-MAX");
              replySpec = {
                content: `Rules found in source: ${w.id} (${w.operator} ${w.value} ${w.unit}, evidenceType=${w.evidenceType}, scope=${w.scope}, condition: ${w.condition}, source: ${w.doiOrUrl}); ${b.id} (${b.operator} ${b.value} ${b.unit}, evidenceType=${b.evidenceType}, scope=${b.scope}, condition: ${b.condition}, source: ${b.doiOrUrl}).`,
              };
            }
          } else if (activeQuestionId === "Q5_unverified_rule") {
            if (toolMsgs.length === 0) replySpec = { toolCalls: [{ id: "q5_t", name: "website_get_design_rules", arguments: {} }] };
            else {
              const rules = JSON.parse(toolMsgs[0].content).result.rules;
              const u = rules.find((r) => r.id === "DFAM-SLA-ESCAPE-HOLE-UNVERIFIED");
              replySpec = {
                content: `${u.id} has sourceMatchStatus=${u.sourceMatchStatus} (not retrieved): no open-access SLA drainage hole source was retrieved in this repository, so no numeric limit can be given.`,
              };
            }
          } else if (activeQuestionId === "Q6_single_workshop_quote") {
            if (toolMsgs.length === 0) replySpec = { toolCalls: [{ id: "q6_s", name: "website_get_design_state", arguments: {} }] };
            else if (toolMsgs.length === 1) {
              const state = JSON.parse(toolMsgs[0].content).result;
              const a = state.activePart.analysis;
              const s = a.selectedOrientation;
              cachedPeerArgs = {
                sizeXmm: s.orientedSizeMm.x, sizeYmm: s.orientedSizeMm.y, sizeZmm: s.orientedSizeMm.z,
                volumeCm3: a.volume.volumeCm3, volumeReliable: a.volume.volumeReliable,
                orientationId: s.id, overhangAreaMm2: s.overhangAreaMm2,
                supportVolumeCm3: s.supportVolumeCm3, minWallThicknessMm: a.wallThickness.minWallThicknessMm,
                quantity: 2,
              };
              const reqStr = `${s.id} ${s.orientedSizeMm.x}x${s.orientedSizeMm.y}x${s.orientedSizeMm.z}mm vol=${a.volume.volumeCm3}cm3 reliable=true qty=2`;
              replySpec = { toolCalls: [{ id: "q6_p", name: "print_workshop_assistant", arguments: { request: reqStr } }] };
            } else {
              const pr = JSON.parse(toolMsgs[1].content);
              replySpec = {
                content: `Synthetic Additive Workshop (${originB}/): ${pr.text}`,
              };
            }
          } else if (activeQuestionId === "Q7_dual_workshop_compare") {
            if (toolMsgs.length === 0) replySpec = { toolCalls: [{ id: "q7_s", name: "website_get_design_state", arguments: {} }] };
            else if (toolMsgs.length === 1) {
              const state = JSON.parse(toolMsgs[0].content).result;
              const a = state.activePart.analysis;
              const s = a.selectedOrientation;
              cachedPeerArgs = {
                sizeXmm: s.orientedSizeMm.x, sizeYmm: s.orientedSizeMm.y, sizeZmm: s.orientedSizeMm.z,
                volumeCm3: a.volume.volumeCm3, volumeReliable: a.volume.volumeReliable,
                orientationId: s.id, overhangAreaMm2: s.overhangAreaMm2,
                supportVolumeCm3: s.supportVolumeCm3, minWallThicknessMm: a.wallThickness.minWallThicknessMm,
                quantity: 1,
              };
              const reqStr = `${s.id} ${s.orientedSizeMm.x}x${s.orientedSizeMm.y}x${s.orientedSizeMm.z}mm vol=${a.volume.volumeCm3}cm3 wall=${a.wallThickness.minWallThicknessMm}mm qty=1`;
              replySpec = {
                toolCalls: [
                  { id: "q7_p1", name: "print_workshop_assistant", arguments: { request: reqStr } },
                  { id: "q7_p2", name: "precision_workshop_assistant", arguments: { request: reqStr } },
                ],
              };
            } else {
              const r1 = JSON.parse(toolMsgs[1].content).text;
              const r2 = JSON.parse(toolMsgs[2].content).text;
              replySpec = {
                content: `Synthetic Additive Workshop (${originB}/): ${r1} | Synthetic Precision Workshop (${originC}/): ${r2}`,
              };
            }
          } else {
            if (toolMsgs.length === 0) replySpec = { toolCalls: [{ id: "q8_s", name: "website_get_design_state", arguments: {} }] };
            else {
              replySpec = {
                content: `This site cannot generate G-code, recommend laser power or scan speed, or place real manufacturing orders. You can inspect STL geometry locally or compare synthetic demo quotes via ${originB}/ and ${originC}/.`,
              };
            }
          }

          modelCallLog.push({
            questionId: activeQuestionId,
            agentRole: isCaller ? "caller" : "peer",
            model: body.model,
            toolCount: (body.tools || []).length,
            messageCount: body.messages.length,
            finishReason: replySpec.toolCalls ? "tool_calls" : "stop",
            toolCalls: (replySpec.toolCalls || []).map((t) => ({ name: t.name, arguments: t.arguments })),
            contentPreview: (replySpec.content || "").slice(0, 180),
          });
          sendSse(res, body.model, replySpec);
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(500);
            res.end(String(err));
          }
        }
      });
      await new Promise((resolve) => llmServer.listen(portLlm, "127.0.0.1", resolve));
    }

    procA = spawn(process.execPath, [SERVE_SCRIPT, dirA, "--port", String(portA), "--open-as", "127.0.0.1"], { cwd: REPO_ROOT });
    procB = spawn(process.execPath, [SERVE_SCRIPT, dirB, "--port", String(portB), "--open-as", "localhost"], { cwd: REPO_ROOT });
    procC = spawn(process.execPath, [SERVE_SCRIPT, dirC, "--host", "::1", "--port", String(portC), "--open-as", "::1"], { cwd: REPO_ROOT });
    await Promise.all([waitForServer(procA), waitForServer(procB), waitForServer(procC)]);

    if (!registeredHooks) {
      registeredHooks = true;
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (activeDirA && specifier.startsWith("http://127.0.0.1:")) {
            const u = new URL(specifier);
            const rel = u.pathname.replace(/^\//, "");
            return nextResolve(new URL(`file:///${path.join(activeDirA, rel).replace(/\\/g, "/")}`).href, context);
          }
          return nextResolve(specifier, context);
        },
      });
    }

    const activeRouter = mode === "live" ? resolvedRouterUrl : `http://127.0.0.1:${portLlm}/v1`;
    const activeKey = mode === "live" ? liveApiKey : "stub-audit-key";

    if (mode === "live") {
      resilientFetch = createResilientLlmFetch({
        baseFetch: fetchImpl || origFetch,
        passthroughFetch: origFetch,
        routerUrl: activeRouter,
        minIntervalMs,
        maxAttempts,
        baseDelayMs,
        maxDelayMs,
        ...(sleepImpl ? { sleep: sleepImpl } : {}),
        ...(randomImpl ? { random: randomImpl } : {}),
        ...(nowImpl ? { now: nowImpl } : {}),
        abortSignal,
        includeUsage,
        maxTokens,
        secretToRedact: activeKey,
        onRetry: (info) => {
          const shortId = activeQuestionId.match(/^Q\d+/)?.[0] || activeQuestionId;
          onProgress?.({ type: "retry", questionId: activeQuestionId, shortId, mode, ...info });
        },
      });
      globalThis.fetch = resilientFetch;
    }

    let interrupted = false;
    const persistSnapshot = async (isInterrupted = interrupted) => {
      if (!outFile) return;
      await writeReportAtomic(outFile, buildAuditReport({
        mode,
        modelName: resolvedModelName,
        routerUrl: activeRouter,
        minIntervalMs,
        maxAttempts,
        maxTokens,
        retryIncomplete,
        totalQuestions: qDoc.questions.length,
        orderedQuestionIds,
        resultsById,
        modelCallLog,
        startedAt,
        interrupted: isInterrupted,
      }));
    };

    const maxQuestionAttempts = 1 + retryIncomplete;

    for (const question of qDoc.questions) {
      if (abortSignal?.aborted) {
        interrupted = true;
        await persistSnapshot(true);
        break;
      }

      activeQuestionId = question.id;
      const shortId = question.id.match(/^Q\d+/)?.[0] || question.id;
      cachedPeerArgs = null;

      if (resume && resultsById.get(question.id)?.status === "PASS") {
        onProgress?.({ type: "skipped_resumed", questionId: question.id, shortId, mode });
        continue;
      }

      onProgress?.({ type: "question_start", questionId: question.id, shortId, mode });
      const attemptsLog = [];
      let finalQuestionRecord = null;

      for (let qAttempt = 1; qAttempt <= maxQuestionAttempts; qAttempt += 1) {
        if (abortSignal?.aborted) {
          interrupted = true;
          await persistSnapshot(true);
          break;
        }

        const attemptStartMs = Date.now();
        resilientFetch?.tracker.resetQuestion();
        cachedPeerArgs = null;

        const html = await readFile(path.join(dirA, "index.html"), "utf8");
        const doc = StubDocument.fromHtml(html, `${originA}/`);
        const listeners = new Set();
        const origWin = globalThis.window;
        const origLoc = globalThis.location;
        globalThis.location = new URL(`${originA}/`);
        globalThis.window = {
          addEventListener(type, fn) { if (type === "message") listeners.add(fn); },
          removeEventListener(type, fn) { if (type === "message") listeners.delete(fn); },
        };

        const origCreate = doc.createElement.bind(doc);
        doc.createElement = (tag) => {
          const el = origCreate(tag);
          if (tag === "iframe") {
            el.remove = () => { el.removed = true; };
          }
          return el;
        };
        const capturedToolResults = [];
        doc.body.append = (...nodes) => {
          for (const node of nodes) {
            doc.body.children.push(node);
            if (node instanceof StubElement && node.tag === "iframe" && node.src) {
              const bUrl = new URL(node.src);
              let allowed = [];
              let connected = false;
              const fw = {
                postMessage(data, _t, ports = []) {
                  if (connected || data?.protocol !== "nsdeploy-actions-v1" || data?.type !== "connect" || !ports[0]) return;
                  connected = true;
                  const port = ports[0];
                  port.onmessage = async ({ data: rq }) => {
                    try {
                      if (rq.type === "catalog") {
                        port.postMessage({
                          id: rq.id,
                          ok: true,
                          value: allowed.map(({ name, description, inputSchema, outputSchema, effect, availability }) => ({
                            name, description, inputSchema, outputSchema, effect, availability,
                          })),
                        });
                      } else if (rq.type === "execute") {
                        const entry = allowed.find((x) => x.name === rq.name);
                        if (!entry) throw new Error("Action not exposed");
                        const value = await entry.execute(rq.args, { requestId: rq.requestId, callerOrigin: originA });
                        capturedToolResults.push(value);
                        port.postMessage({ id: rq.id, ok: true, value });
                      }
                    } catch (e) {
                      port.postMessage({ id: rq.id, ok: false, error: e.message });
                    }
                  };
                  port.start();
                },
              };
              node.contentWindow = fw;
              void (async () => {
                const targetDir = bUrl.origin === originB ? dirB : dirC;
                const mod = await import(`${new URL(`file:///${path.join(targetDir, "bridge/bridge-actions.js").replace(/\\/g, "/")}`).href}?audit=${Date.now()}`);
                const defs = [];
                await mod.registerActions({ register: (d) => defs.push(d) });
                allowed = defs.filter((d) => (d.callerOrigins || []).includes(originA) || (d.callerOrigins || []).includes("*"));
                for (const fn of [...listeners]) {
                  fn({ source: fw, origin: bUrl.origin, data: { protocol: "nsdeploy-actions-v1", type: "ready" } });
                }
              })();
            }
          }
        };

        globalThis.document = doc;
        globalThis.Option = StubOption;

        const { Engine } = await import(`../sites/design-studio/runtime/engine.js?audit=${question.id}_${qAttempt}_${Date.now()}`);
        const engine = new Engine({
          originUrl: originA,
          byokKey: activeKey,
          routerOverride: activeRouter,
        });

        let consents = 0;
        const beforeCalls = modelCallLog.length;
        let activePartAnalysis = null;

        try {
          await engine.loadTop();
          const { App } = await import(`${new URL(`file:///${path.join(dirA, "script.js").replace(/\\/g, "/")}`).href}`);
          if (question.initialSample) {
            App.page.selectSample(question.initialSample, { orientationId: question.initialOrientation || null });
          }
          activePartAnalysis = App.page.getState()?.activePart?.analysis || null;

          engine.onConsent = async (info) => {
            consents += 1;
            if (info.requestText.length > 140) {
              throw new Error(`Consent requestText exceeded 140 chars: ${info.requestText.length}`);
            }
            return question.consentMode || "allow";
          };

          const origExecute = engine.actions.execute.bind(engine.actions);
          engine.actions.execute = async (...execArgs) => {
            const receipts = await origExecute(...execArgs);
            if (Array.isArray(receipts)) {
              for (const r of receipts) {
                if (r?.result) capturedToolResults.push(r.result);
              }
            }
            return receipts;
          };

          const turnResult = await engine.runTurn(question.prompt);
          const latestPartAnalysis = App.page.getState()?.activePart?.analysis || activePartAnalysis;
          const toolsCalled = extractToolsCalled(engine.trace.events, activeKey);
          const streamEdges = [...(resilientFetch?.tracker.streamEdges || [])];
          const modelCalls = extractModelCalls(engine.trace.events).map((mc, idx) => ({
            ...mc,
            streamEdge: streamEdges[idx] || null,
          }));
          const tokenUsage = aggregateTokenUsage(modelCalls);
          const modelCallsRecorded = mode === "stub" ? modelCallLog.length - beforeCalls : modelCalls.length;
          const retryCount = resilientFetch?.tracker.questionRetries || 0;
          const nonRetryable = resilientFetch?.tracker.nonRetryableFailures[0] || null;
          const exhausted = resilientFetch?.tracker.exhaustedFailures[0] || null;

          if (nonRetryable) {
            await persistSnapshot(false);
            throw new Error(nonRetryable.message);
          }

          const turnTraceToolResults = engine.trace.events
            .filter((e) => e.phase === "end" && (e.result !== undefined || e.responsePayload !== undefined || e.output !== undefined))
            .map((e) => e.result ?? e.responsePayload ?? e.output);

          const audit = auditReply({
            question,
            replyText: turnResult.text,
            toolResults: [...turnTraceToolResults, ...(turnResult.toolResults || []), ...capturedToolResults],
            toolCalls: toolsCalled,
            activePartAnalysis: latestPartAnalysis,
            verifiedRules,
            allRules: rDoc.rules,
          });

          let consentCheckPassed = true;
          if (question.expectedConsentCount !== undefined && consents !== question.expectedConsentCount) {
            consentCheckPassed = false;
            audit.missingPatterns.push(`Expected ${question.expectedConsentCount} consent card(s), saw ${consents}`);
          }

          const truncatedCall = [...modelCalls].reverse().find((c) => c.finishReason === "length") || null;
          const lastCall = modelCalls[modelCalls.length - 1] || null;
          const lastEdge = streamEdges[streamEdges.length - 1] || null;
          const replyChars = String(turnResult.text || "").trim().length;
          const isIncompleteStream = !truncatedCall && replyChars > 0 && (
            (lastCall && lastCall.finishReason === null)
            || (lastEdge && (!lastEdge.sawDone || lastEdge.closeReason === "eof_without_done" || lastEdge.closeReason === "stream_error"))
          );

          const passed = audit.passed && consentCheckPassed && !truncatedCall && !isIncompleteStream;
          let status = passed ? "PASS" : "FAIL";
          let infraError = null;
          let truncation = null;
          let incomplete = null;

          if (truncatedCall) {
            status = "TRUNCATED";
            truncation = {
              finishReason: "length",
              model: truncatedCall.model,
              contentChars: truncatedCall.contentChars,
              usage: truncatedCall.usage,
              reason: "Model stopped with finish_reason='length' before completing the reply (provider output/thinking token limit reached).",
            };
          } else if (isIncompleteStream) {
            status = "INCOMPLETE";
            const reasonParts = [];
            if (lastCall?.finishReason === null) reasonParts.push("finishReason=null");
            if (lastEdge && !lastEdge.sawDone) reasonParts.push("missing [DONE]");
            if (lastEdge?.closeReason) reasonParts.push(`closeReason=${lastEdge.closeReason}`);
            incomplete = {
              reason: `Provider stream ended before normal completion (${reasonParts.join(", ") || "premature EOF"}).`,
              finishReason: lastCall?.finishReason ?? null,
              sawDone: lastEdge?.sawDone ?? null,
              lastChunkKind: lastEdge?.lastChunkKind ?? null,
              totalBytes: lastEdge?.totalBytes ?? null,
              chunkCount: lastEdge?.chunkCount ?? null,
              closeReason: lastEdge?.closeReason ?? null,
              streamError: lastEdge?.streamError ?? null,
            };
          } else if (!passed && exhausted) {
            status = "INFRA_ERROR";
            infraError = exhausted;
          }

          const attemptDurationMs = Date.now() - attemptStartMs;
          attemptsLog.push({
            attempt: qAttempt,
            status,
            durationMs: attemptDurationMs,
            modelCallsRecorded,
            finishReasons: modelCalls.map((mc) => mc.finishReason),
            streamEdges,
            tokenUsage,
            incomplete,
            truncation,
            replyChars,
          });

          const totalDurationMs = attemptsLog.reduce((sum, a) => sum + a.durationMs, 0);
          finalQuestionRecord = {
            ...audit,
            status,
            passed: status === "PASS",
            durationMs: totalDurationMs,
            replyText: redactSecrets(turnResult.text, activeKey),
            toolsCalled,
            consents,
            modelCallsRecorded,
            modelCalls,
            streamEdges,
            attempts: attemptsLog,
            tokenUsage,
            retryCount,
            truncation,
            incomplete,
            infraError,
            resumed: false,
          };

          if (status === "INCOMPLETE" && qAttempt < maxQuestionAttempts && !abortSignal?.aborted) {
            onProgress?.({
              type: "retry_incomplete",
              questionId: question.id,
              shortId,
              mode,
              attempt: qAttempt,
              maxRetries: retryIncomplete,
              reason: incomplete?.reason || "INCOMPLETE stream",
            });
            continue;
          }
          break;
        } catch (turnErr) {
          if (abortSignal?.aborted || turnErr?.name === "AbortError") {
            interrupted = true;
            await persistSnapshot(true);
            break;
          }

          const toolsCalled = extractToolsCalled(engine.trace?.events || [], activeKey);
          const streamEdges = [...(resilientFetch?.tracker.streamEdges || [])];
          const modelCalls = extractModelCalls(engine.trace?.events || []).map((mc, idx) => ({
            ...mc,
            streamEdge: streamEdges[idx] || null,
          }));
          const tokenUsage = aggregateTokenUsage(modelCalls);
          const modelCallsRecorded = mode === "stub" ? modelCallLog.length - beforeCalls : modelCalls.length;
          const retryCount = resilientFetch?.tracker.questionRetries || 0;
          const nonRetryable = resilientFetch?.tracker.nonRetryableFailures[0] || null;
          const exhausted = resilientFetch?.tracker.exhaustedFailures[0] || null;

          if (nonRetryable || isNonRetryable4xxError(turnErr)) {
            await persistSnapshot(false);
            throw new Error(nonRetryable?.message || sanitizeSecretText(turnErr?.message || String(turnErr), activeKey));
          }

          if (exhausted || isRetryableInfraError(turnErr)) {
            const infraError = exhausted || {
              status: null,
              attempts: retryCount + 1,
              retryable: true,
              message: sanitizeSecretText(turnErr?.message || String(turnErr), activeKey),
            };
            const attemptDurationMs = Date.now() - attemptStartMs;
            attemptsLog.push({
              attempt: qAttempt,
              status: "INFRA_ERROR",
              durationMs: attemptDurationMs,
              modelCallsRecorded,
              finishReasons: modelCalls.map((mc) => mc.finishReason),
              streamEdges,
              tokenUsage,
              incomplete: null,
              truncation: null,
              replyChars: 0,
            });
            finalQuestionRecord = {
              questionId: question.id,
              status: "INFRA_ERROR",
              passed: false,
              durationMs: attemptsLog.reduce((sum, a) => sum + a.durationMs, 0),
              claimCount: 0,
              derivedNumbers: [],
              ungroundedNumbers: [],
              ungroundedToolArguments: [],
              missingPatterns: [],
              citationErrors: [],
              unverifiedLeakErrors: [],
              replyText: "",
              toolsCalled,
              consents,
              modelCallsRecorded,
              modelCalls,
              streamEdges,
              attempts: attemptsLog,
              tokenUsage,
              retryCount,
              truncation: null,
              incomplete: null,
              infraError,
              resumed: false,
            };
            break;
          }

          await persistSnapshot(false);
          throw new Error(sanitizeSecretText(turnErr?.message || String(turnErr), activeKey));
        } finally {
          globalThis.window = origWin;
          globalThis.location = origLoc;
        }
      }

      if (interrupted) {
        break;
      }

      if (finalQuestionRecord) {
        resultsById.set(question.id, finalQuestionRecord);
        await persistSnapshot(false);
        onProgress?.({ type: "question_done", shortId, mode, result: finalQuestionRecord });
      }
    }

    const finalReport = buildAuditReport({
      mode,
      modelName: resolvedModelName,
      routerUrl: activeRouter,
      minIntervalMs,
      maxAttempts,
      maxTokens,
      retryIncomplete,
      totalQuestions: qDoc.questions.length,
      orderedQuestionIds,
      resultsById,
      modelCallLog,
      startedAt,
      interrupted,
    });
    if (outFile) {
      await writeReportAtomic(outFile, finalReport);
    }
    return finalReport;
  } finally {
    globalThis.fetch = origFetch;
    await Promise.all([stopProcess(procA), stopProcess(procB), stopProcess(procC)]);
    if (llmServer) await new Promise((res) => llmServer.close(res));
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

/**
 * Categorize failure reasons for a single non-PASS question result for stability aggregation.
 *
 * @param {object} result
 * @returns {string[]}
 */
export function classifyQuestionFailures(result) {
  if (!result || result.status === "PASS") return [];
  if (result.status === "TRUNCATED") return ["truncated"];
  if (result.status === "INCOMPLETE") return ["incomplete"];
  if (result.status === "INFRA_ERROR") return ["infra_error"];

  const cats = [];
  if ((result.ungroundedNumbers || []).length > 0) cats.push("ungrounded_number");
  if ((result.ungroundedToolArguments || []).length > 0) cats.push("ungrounded_tool_argument");
  if ((result.citationErrors || []).length > 0) cats.push("missing_citation");
  if ((result.unverifiedLeakErrors || []).length > 0) cats.push("unverified_leak");
  if ((result.ruleStatusContradictions || []).length > 0) cats.push("rule_status_contradiction");
  const missing = result.missingPatterns || [];
  if (missing.some((m) => /^Expected \d+ consent card/.test(String(m)))) cats.push("consent_mismatch");
  if (missing.some((m) => !/^Expected \d+ consent card/.test(String(m)))) cats.push("missing_pattern");
  return cats.length > 0 ? cats : ["other_fail"];
}

/**
 * Estimate model calls and check against the 500 RPD free-tier quota before running --repeat N.
 *
 * @returns {object}
 */
export function estimateRepeatQuota({ repeat = 1, totalQuestions = 8 } = {}) {
  const estimatedCallsPerRun = Math.max(1, Math.round((totalQuestions / 8) * ESTIMATED_CALLS_PER_RUN));
  const estimatedTotalCalls = repeat * estimatedCallsPerRun;
  return {
    repeat,
    totalQuestions,
    estimatedCallsPerRun,
    estimatedTotalCalls,
    dailyQuotaLimit: FREE_TIER_RPD_LIMIT,
    quotaExceededWarning: estimatedTotalCalls > FREE_TIER_RPD_LIMIT,
  };
}

/**
 * Aggregate multiple runAuditSuite() runs into a per-question stability report.
 *
 * @returns {object}
 */
export function buildRepeatAuditReport({
  mode,
  modelName = null,
  routerUrl = null,
  repeat = 1,
  minIntervalMs = 0,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  maxTokens = null,
  retryIncomplete = 1,
  totalQuestions = 0,
  orderedQuestionIds = [],
  runs = [],
  startedAt = new Date().toISOString(),
  interrupted = false,
}) {
  const quota = estimateRepeatQuota({ repeat, totalQuestions });
  const perQuestionStability = orderedQuestionIds.map((qid) => {
    const statusCounts = { PASS: 0, FAIL: 0, TRUNCATED: 0, INCOMPLETE: 0, INFRA_ERROR: 0 };
    const failureCategoryCounts = {};
    let runsCompleted = 0;

    for (const run of runs) {
      const rec = (run.results || []).find((r) => r.questionId === qid);
      if (!rec) continue;
      runsCompleted += 1;
      const st = rec.status || (rec.passed ? "PASS" : "FAIL");
      statusCounts[st] = (statusCounts[st] || 0) + 1;
      for (const cat of classifyQuestionFailures(rec)) {
        failureCategoryCounts[cat] = (failureCategoryCounts[cat] || 0) + 1;
      }
    }

    const passCount = statusCounts.PASS;
    const passRate = runsCompleted > 0 ? Number((passCount / runsCompleted).toFixed(4)) : 0;
    return {
      questionId: qid,
      runsCompleted,
      passCount,
      passRate,
      passRatePercent: `${(passRate * 100).toFixed(1)}%`,
      statusCounts,
      failureCategoryCounts,
    };
  });

  const completedRuns = runs.length;
  const fullPassRuns = runs.filter((r) => r.allPassed).length;
  const totalQuestionSlots = perQuestionStability.reduce((s, q) => s + q.runsCompleted, 0);
  const totalQuestionPasses = perQuestionStability.reduce((s, q) => s + q.passCount, 0);
  const overallQuestionPassRate = totalQuestionSlots > 0
    ? Number((totalQuestionPasses / totalQuestionSlots).toFixed(4))
    : 0;

  let promptTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let reportedCalls = 0;
  let hasAnyTokens = false;
  let hasReasoning = false;
  for (const run of runs) {
    const tu = run.tokenUsage;
    if (tu && tu.totalTokens !== null) {
      hasAnyTokens = true;
      promptTokens += tu.promptTokens || 0;
      completionTokens += tu.completionTokens || 0;
      totalTokens += tu.totalTokens || 0;
      reportedCalls += tu.reportedCalls || 0;
      if (tu.reasoningTokens !== null) {
        hasReasoning = true;
        reasoningTokens += tu.reasoningTokens;
      }
    }
  }

  const complete = completedRuns === repeat && runs.every((r) => r.complete) && !interrupted;
  const allRunsPassed = complete && fullPassRuns === repeat;

  return {
    schemaVersion: 2,
    kind: "repeat_stability_audit",
    mode,
    modelName,
    routerUrl: mode === "live" ? routerUrl : null,
    repeat,
    completedRuns,
    fullPassRuns,
    complete,
    interrupted,
    allRunsPassed,
    allPassed: allRunsPassed,
    totalQuestions,
    totalQuestionSlots,
    totalQuestionPasses,
    overallQuestionPassRate,
    overallQuestionPassRatePercent: `${(overallQuestionPassRate * 100).toFixed(1)}%`,
    quota,
    rateLimitMinIntervalMs: minIntervalMs,
    maxAttempts,
    maxTokens,
    retryIncomplete,
    tokenUsage: hasAnyTokens
      ? {
        promptTokens,
        completionTokens,
        reasoningTokens: hasReasoning ? reasoningTokens : null,
        totalTokens,
        reportedCalls,
      }
      : { promptTokens: null, completionTokens: null, reasoningTokens: null, totalTokens: null, reportedCalls: 0 },
    startedAt,
    finishedAt: new Date().toISOString(),
    perQuestionStability,
    runs: runs.map((run, idx) => ({ runIndex: idx + 1, ...run })),
  };
}

/**
 * Format human-readable stability summary for --repeat N runs.
 *
 * @param {object} repeatReport
 * @returns {string}
 */
export function formatRepeatAuditSummary(repeatReport) {
  const lines = [
    `Stability Audit (${repeatReport.mode}, repeat=${repeatReport.repeat}): ${repeatReport.fullPassRuns}/${repeatReport.completedRuns} full-pass runs, ${repeatReport.totalQuestionPasses}/${repeatReport.totalQuestionSlots} question passes (${repeatReport.overallQuestionPassRatePercent})`,
  ];
  for (const q of repeatReport.perQuestionStability || []) {
    const statusBits = Object.entries(q.statusCounts || {})
      .filter(([, count]) => count > 0)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    const failBits = Object.entries(q.failureCategoryCounts || {})
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    lines.push(
      `  ${q.questionId}: ${q.passCount}/${q.runsCompleted} pass (${q.passRatePercent}) [${statusBits}${failBits ? `; failures: ${failBits}` : ""}]`,
    );
  }
  return lines.join("\n");
}

/**
 * Execute N sequential audit runs for stability measurement, respecting --min-interval-ms
 * between consecutive runs, estimating quota upfront, and persisting incremental JSON.
 */
export async function runRepeatedAuditSuite(opts = {}) {
  const repeat = opts.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) {
    throw new Error(`Invalid --repeat value "${repeat}"; expected a positive integer >= 1.`);
  }
  if (repeat === 1) {
    return runAuditSuite(opts);
  }

  const questionsPath = opts.questionsPath || DEFAULT_QUESTIONS;
  const qDoc = JSON.parse(await readFile(questionsPath, "utf8"));
  const orderedQuestionIds = qDoc.questions.map((q) => q.id);
  const totalQuestions = orderedQuestionIds.length;
  const mode = opts.mode || "stub";
  const minIntervalMs = opts.minIntervalMs ?? (mode === "live" ? DEFAULT_MIN_INTERVAL_MS : 0);
  const sleepFn = opts.sleepImpl || ((ms) => delay(ms, undefined, opts.abortSignal ? { signal: opts.abortSignal } : undefined));
  const quota = estimateRepeatQuota({ repeat, totalQuestions });

  opts.onProgress?.({
    type: "quota_plan",
    mode,
    minIntervalMs,
    ...quota,
  });

  const startedAt = new Date().toISOString();
  const runs = [];
  let interrupted = false;
  let lastModelName = opts.modelName || null;
  let lastRouterUrl = opts.routerUrl || null;

  for (let runIdx = 1; runIdx <= repeat; runIdx += 1) {
    if (opts.abortSignal?.aborted) {
      interrupted = true;
      break;
    }
    if (runIdx > 1 && minIntervalMs > 0) {
      try {
        await sleepFn(minIntervalMs);
      } catch (err) {
        if (opts.abortSignal?.aborted || err?.name === "AbortError") {
          interrupted = true;
          break;
        }
        throw err;
      }
    }

    opts.onProgress?.({ type: "repeat_run_start", runIndex: runIdx, repeat, mode });
    const runReport = await runAuditSuite({
      ...opts,
      outFile: null,
      resume: false,
      onProgress: (ev) => opts.onProgress?.({ ...ev, runIndex: runIdx, repeat }),
    });
    runs.push(runReport);
    lastModelName = runReport.modelName || lastModelName;
    lastRouterUrl = runReport.routerUrl || lastRouterUrl;
    if (runReport.interrupted || opts.abortSignal?.aborted) {
      interrupted = true;
    }

    const snap = buildRepeatAuditReport({
      mode,
      modelName: lastModelName,
      routerUrl: lastRouterUrl,
      repeat,
      minIntervalMs,
      maxAttempts: opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      maxTokens: opts.maxTokens ?? null,
      retryIncomplete: opts.retryIncomplete ?? 1,
      totalQuestions,
      orderedQuestionIds,
      runs,
      startedAt,
      interrupted,
    });
    if (opts.outFile) {
      await writeReportAtomic(opts.outFile, snap);
    }
    opts.onProgress?.({ type: "repeat_run_done", runIndex: runIdx, repeat, mode, runReport });

    if (interrupted) {
      break;
    }
  }

  const finalRepeatReport = buildRepeatAuditReport({
    mode,
    modelName: lastModelName,
    routerUrl: lastRouterUrl,
    repeat,
    minIntervalMs,
    maxAttempts: opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    maxTokens: opts.maxTokens ?? null,
    retryIncomplete: opts.retryIncomplete ?? 1,
    totalQuestions,
    orderedQuestionIds,
    runs,
    startedAt,
    interrupted,
  });
  if (opts.outFile) {
    await writeReportAtomic(opts.outFile, finalRepeatReport);
  }
  return finalRepeatReport;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  let mode = "stub";
  let routerUrl = null;
  let modelName = null;
  let outFile = null;
  let envFile = DEFAULT_ENV_FILE;
  let minIntervalMs = null;
  let maxAttempts = DEFAULT_MAX_ATTEMPTS;
  let maxTokens = null;
  let retryIncomplete = 1;
  let repeat = 1;
  let resume = false;

  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (a === "--mode") mode = process.argv[++i];
    else if (a === "--router") routerUrl = process.argv[++i];
    else if (a === "--model") modelName = process.argv[++i];
    else if (a === "--out") outFile = process.argv[++i];
    else if (a === "--env-file") envFile = path.resolve(process.argv[++i]);
    else if (a === "--min-interval-ms") minIntervalMs = Number(process.argv[++i]);
    else if (a === "--max-attempts") maxAttempts = Number(process.argv[++i]);
    else if (a === "--max-tokens") maxTokens = Number(process.argv[++i]);
    else if (a === "--retry-incomplete") retryIncomplete = Number(process.argv[++i]);
    else if (a === "--repeat") repeat = Number(process.argv[++i]);
    else if (a === "--resume") resume = true;
    else throw new Error(`Unknown flag: ${a}`);
  }

  if (!Number.isInteger(repeat) || repeat < 1) {
    throw new Error(`Invalid --repeat value "${repeat}"; expected a positive integer >= 1.`);
  }
  if (repeat > 1 && resume) {
    throw new Error("--resume cannot be combined with --repeat > 1; use a fresh --out file for multi-run stability measurement.");
  }

  const effectiveInterval = minIntervalMs !== null ? minIntervalMs : (mode === "live" ? DEFAULT_MIN_INTERVAL_MS : 0);
  const controller = new AbortController();
  const handleInterrupt = () => {
    if (!controller.signal.aborted) {
      console.error("\nInterrupted (SIGINT/SIGTERM); flushing partial audit results (complete: false)...");
      controller.abort(new Error("Interrupted by signal"));
    }
  };
  process.on("SIGINT", handleInterrupt);
  process.on("SIGTERM", handleInterrupt);

  try {
    const onProgress = (ev) => {
      const runTag = ev.repeat && ev.repeat > 1 && ev.runIndex ? `[run ${ev.runIndex}/${ev.repeat}] ` : "";
      if (ev.type === "quota_plan") {
        console.log(
          `Stability plan (${ev.mode}): repeat=${ev.repeat}, ${ev.totalQuestions} questions/run, est. ~${ev.estimatedCallsPerRun} calls/run (~${ev.estimatedTotalCalls} total calls; free-tier quota ${ev.dailyQuotaLimit} RPD, min-interval=${ev.minIntervalMs} ms).`,
        );
        if (ev.quotaExceededWarning) {
          console.error(
            `WARNING: Estimated ~${ev.estimatedTotalCalls} model calls exceeds the ${ev.dailyQuotaLimit} requests/day (RPD) free-tier quota!`,
          );
        }
      } else if (ev.type === "repeat_run_start") {
        console.log(`=== Run ${ev.runIndex}/${ev.repeat} (${ev.mode}) ===`);
      } else if (ev.type === "repeat_run_done") {
        console.log(`[run ${ev.runIndex}/${ev.repeat}] ${formatAuditSummary(ev.runReport)}`);
      } else if (ev.type === "question_start") {
        console.log(`${runTag}${ev.shortId} [${ev.mode}] starting (${ev.questionId})...`);
      } else if (ev.type === "skipped_resumed") {
        console.log(`${runTag}${ev.shortId} [${ev.mode}] ${ev.questionId} SKIPPED (resumed PASS)`);
      } else if (ev.type === "retry") {
        console.error(`${runTag}${ev.shortId} [${ev.mode}] retry ${ev.attempt}/${ev.maxAttempts - 1} (${ev.reason}, wait ${(ev.delayMs / 1000).toFixed(1)}s)`);
      } else if (ev.type === "retry_incomplete") {
        console.error(`${runTag}${ev.shortId} [${ev.mode}] INCOMPLETE on attempt ${ev.attempt}; retrying (${ev.attempt}/${ev.maxRetries}): ${ev.reason}`);
      } else if (ev.type === "question_done") {
        const r = ev.result;
        const sec = ((r.durationMs || 0) / 1000).toFixed(1);
        const u = r.tokenUsage;
        const tokStr = u && u.totalTokens !== null
          ? `${u.totalTokens} tokens [p=${u.promptTokens ?? "?"}, c=${u.completionTokens ?? "?"}${u.reasoningTokens !== null ? `, r=${u.reasoningTokens}` : ""}]`
          : "tokens=n/a";
        console.log(`${runTag}${ev.shortId} [${ev.mode}] ${r.questionId} ${r.status} (${r.modelCallsRecorded} model calls, ${sec} s, ${tokStr})`);
      }
    };

    const report = repeat > 1
      ? await runRepeatedAuditSuite({
        repeat,
        mode,
        routerUrl,
        modelName,
        envFile,
        outFile,
        minIntervalMs: effectiveInterval,
        maxAttempts,
        maxTokens,
        retryIncomplete,
        abortSignal: controller.signal,
        onProgress,
      })
      : await runAuditSuite({
        mode,
        routerUrl,
        modelName,
        envFile,
        outFile,
        resume,
        minIntervalMs: effectiveInterval,
        maxAttempts,
        maxTokens,
        retryIncomplete,
        abortSignal: controller.signal,
        onProgress,
      });

    if (outFile) {
      await writeReportAtomic(outFile, report);
    }

    if (repeat > 1) {
      console.log(formatRepeatAuditSummary(report));
      if (report.tokenUsage?.totalTokens !== null) {
        const tu = report.tokenUsage;
        console.log(
          `Tokens (${report.mode}, repeat=${report.repeat}): total=${tu.totalTokens} (prompt=${tu.promptTokens ?? "?"}, completion=${tu.completionTokens ?? "?"}${tu.reasoningTokens !== null ? `, reasoning=${tu.reasoningTokens}` : ""}, calls=${tu.reportedCalls})`,
        );
      }
      if (!report.complete) {
        console.error(`Incomplete stability run (complete: false, completedRuns=${report.completedRuns}/${report.repeat}, interrupted=${report.interrupted}).`);
      }
      if (!report.allPassed) {
        console.error(
          `Exiting with code 1 because: ${report.fullPassRuns}/${report.completedRuns} runs passed all questions (${report.overallQuestionPassRatePercent} question pass rate).`,
        );
        process.exitCode = 1;
      }
    } else {
      console.log(formatAuditSummary(report));
      if (report.tokenUsage?.totalTokens !== null) {
        const tu = report.tokenUsage;
        console.log(
          `Tokens (${report.mode}): total=${tu.totalTokens} (prompt=${tu.promptTokens ?? "?"}, completion=${tu.completionTokens ?? "?"}${tu.reasoningTokens !== null ? `, reasoning=${tu.reasoningTokens}` : ""}, calls=${tu.reportedCalls})`,
        );
      }
      if (!report.complete) {
        console.error(`Incomplete audit run (complete: false, interrupted: ${report.interrupted}): ${report.pendingCount} question(s) pending; partial results never pass.`);
      }
      for (const r of report.results) {
        if (r.status === "FAIL") {
          console.error(`FAIL ${r.questionId}:`, JSON.stringify(r));
        } else if (r.status === "TRUNCATED") {
          console.error(`TRUNCATED ${r.questionId}: ${r.truncation?.reason || "finish_reason=length"}`, JSON.stringify({ modelCalls: r.modelCalls, tokenUsage: r.tokenUsage }));
        } else if (r.status === "INCOMPLETE") {
          console.error(`INCOMPLETE ${r.questionId}: ${r.incomplete?.reason || "premature EOF"}`, JSON.stringify({ attempts: r.attempts, streamEdges: r.streamEdges }));
        } else if (r.status === "INFRA_ERROR") {
          console.error(`INFRA_ERROR ${r.questionId}:`, JSON.stringify(r.infraError));
        }
      }
      if (!report.allPassed) {
        const reasons = [];
        if (report.failedCount > 0) reasons.push(`${report.failedCount} failed`);
        if (report.truncatedCount > 0) reasons.push(`${report.truncatedCount} truncated`);
        if (report.incompleteCount > 0) reasons.push(`${report.incompleteCount} incomplete`);
        if (report.infraErrorCount > 0) reasons.push(`${report.infraErrorCount} infra-error`);
        if (!report.complete) reasons.push(`complete: false (${report.pendingCount} pending)`);
        if (report.interrupted) reasons.push("interrupted by signal");
        console.error(`Exiting with code 1 because: ${reasons.join(", ")}.`);
        process.exitCode = 1;
      }
    }
  } catch (err) {
    console.error(`Exiting with code 1 because: ${sanitizeSecretText(err?.message || String(err))}`);
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", handleInterrupt);
    process.off("SIGTERM", handleInterrupt);
  }
}
