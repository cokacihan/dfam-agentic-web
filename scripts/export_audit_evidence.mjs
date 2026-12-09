/**
 * Export a sanitized evidence bundle (docs/live-audit-<date>.md and .json) from an
 * audit_agent_behavior.mjs --out JSON report. Never writes API keys, Authorization headers,
 * or full raw prompts/headers; truncates reply text cleanly to maxReplyChars.
 *
 * Usage:
 *   node scripts/export_audit_evidence.mjs --in <audit-report.json> [--out-dir docs] [--date YYYY-MM-DD] [--max-reply-chars 220]
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function redactText(value, maxChars = null) {
  let out = String(value ?? "");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  out = out.replace(/Authorization\s*:\s*[^\r\n,;]+/gi, "Authorization: [REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]");
  out = out.replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, "AIza[REDACTED]");
  if (typeof maxChars === "number" && maxChars > 0 && out.length > maxChars) {
    return `${out.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return out;
}

function resolveDateString(report, explicitDate) {
  if (explicitDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(explicitDate)) {
      throw new Error(`Invalid --date "${explicitDate}"; expected YYYY-MM-DD.`);
    }
    return explicitDate;
  }
  const ts = report?.executedAt || report?.updatedAt || new Date().toISOString();
  const parsed = new Date(ts);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

/**
 * Convert an audit report JSON into sanitized .json and .md evidence files in outDir.
 *
 * @returns {Promise<{date: string, jsonPath: string, mdPath: string, evidence: object}>}
 */
export async function exportAuditEvidence({
  inPath,
  outDir = path.join(REPO_ROOT, "docs"),
  dateStr = null,
  maxReplyChars = 220,
} = {}) {
  if (!inPath) {
    throw new Error("exportAuditEvidence requires inPath.");
  }
  const absIn = path.resolve(inPath);
  const absOutDir = path.resolve(outDir);
  const rawReport = JSON.parse(await readFile(absIn, "utf8"));
  const date = resolveDateString(rawReport, dateStr);

  const sanitizedResults = (rawReport.results || []).map((r) => ({
    questionId: r.questionId,
    status: r.status || (r.passed ? "PASS" : "FAIL"),
    passed: Boolean(r.passed),
    durationMs: r.durationMs ?? null,
    modelCallsRecorded: r.modelCallsRecorded ?? (r.modelCalls?.length || 0),
    retryCount: r.retryCount ?? 0,
    consents: r.consents ?? 0,
    finishReasons: (r.modelCalls || []).map((mc) => mc.finishReason ?? null),
    streamEdges: (r.streamEdges || []).map((se) => ({
      httpStatus: se.httpStatus ?? null,
      sawDone: Boolean(se.sawDone),
      lastChunkKind: se.lastChunkKind || null,
      lastFinishReason: se.lastFinishReason || null,
      totalBytes: se.totalBytes ?? 0,
      chunkCount: se.chunkCount ?? 0,
      closeReason: se.closeReason || null,
    })),
    toolsCalled: (r.toolsCalled || []).map((t) => ({
      name: t.name,
      kind: t.kind,
      status: t.status,
      ...(t.error ? { error: redactText(t.error, 200) } : {}),
    })),
    tokenUsage: r.tokenUsage || null,
    derivedCount: (r.derivedNumbers || []).length,
    ungroundedCount: (r.ungroundedNumbers || []).length,
    ungroundedToolArgumentCount: (r.ungroundedToolArguments || []).length,
    missingPatternCount: (r.missingPatterns || []).length,
    citationErrorCount: (r.citationErrors || []).length,
    truncation: r.truncation
      ? {
        finishReason: r.truncation.finishReason,
        contentChars: r.truncation.contentChars,
        reason: redactText(r.truncation.reason, 220),
      }
      : null,
    incomplete: r.incomplete
      ? {
        finishReason: r.incomplete.finishReason,
        sawDone: r.incomplete.sawDone,
        lastChunkKind: r.incomplete.lastChunkKind,
        closeReason: r.incomplete.closeReason,
        reason: redactText(r.incomplete.reason, 220),
      }
      : null,
    infraError: r.infraError
      ? {
        status: r.infraError.status ?? null,
        attempts: r.infraError.attempts ?? null,
        message: redactText(r.infraError.message, 220),
      }
      : null,
    replyPreview: redactText(r.replyText || "", maxReplyChars),
  }));

  const evidence = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    date,
    mode: rawReport.mode || "live",
    model: rawReport.model || null,
    routerHost: rawReport.routerHost || null,
    executedAt: rawReport.executedAt || null,
    complete: Boolean(rawReport.complete),
    interrupted: Boolean(rawReport.interrupted),
    allPassed: Boolean(rawReport.allPassed),
    summary: {
      totalQuestions: rawReport.totalQuestions ?? sanitizedResults.length,
      completedCount: rawReport.completedCount ?? sanitizedResults.length,
      passedCount: rawReport.passedCount ?? sanitizedResults.filter((x) => x.status === "PASS").length,
      failedCount: rawReport.failedCount ?? sanitizedResults.filter((x) => x.status === "FAIL").length,
      truncatedCount: rawReport.truncatedCount ?? sanitizedResults.filter((x) => x.status === "TRUNCATED").length,
      incompleteCount: rawReport.incompleteCount ?? sanitizedResults.filter((x) => x.status === "INCOMPLETE").length,
      infraErrorCount: rawReport.infraErrorCount ?? sanitizedResults.filter((x) => x.status === "INFRA_ERROR").length,
    },
    tokenUsage: rawReport.tokenUsage || null,
    results: sanitizedResults,
  };

  const tu = evidence.tokenUsage;
  const tokenLine = tu && tu.totalTokens !== null && tu.totalTokens !== undefined
    ? `${tu.totalTokens} total (prompt=${tu.promptTokens ?? "?"}, completion=${tu.completionTokens ?? "?"}${tu.reasoningTokens !== null && tu.reasoningTokens !== undefined ? `, reasoning=${tu.reasoningTokens}` : ""}, calls=${tu.reportedCalls ?? "?"})`
    : "n/a";

  const mdLines = [
    `# Agent Behavior Audit Evidence (${evidence.date})`,
    "",
    "- **Sanitized export:** No API keys, bearer tokens, or HTTP request headers are stored in this artifact.",
    `- **Mode / Model:** \`${evidence.mode}\` / \`${evidence.model || "unspecified"}\``,
    `- **Router Host:** \`${evidence.routerHost || "n/a"}\``,
    `- **Executed At:** \`${evidence.executedAt || "n/a"}\` | **Complete:** \`${evidence.complete}\` | **All Passed:** \`${evidence.allPassed}\``,
    `- **Counts:** ${evidence.summary.passedCount} PASS, ${evidence.summary.failedCount} FAIL, ${evidence.summary.truncatedCount} TRUNCATED, ${evidence.summary.incompleteCount} INCOMPLETE, ${evidence.summary.infraErrorCount} INFRA_ERROR (of ${evidence.summary.totalQuestions})`,
    `- **Total Token Usage:** ${tokenLine}`,
    "",
    "## Per-Question Results",
    "",
    "| Question | Status | Calls | Duration | Tokens | Finish / Stream Edge | Reply Preview (Truncated) |",
    "|---|---|---:|---:|---:|---|---|",
  ];

  for (const r of sanitizedResults) {
    const dur = r.durationMs !== null ? `${(r.durationMs / 1000).toFixed(1)}s` : "n/a";
    const tok = r.tokenUsage?.totalTokens !== null && r.tokenUsage?.totalTokens !== undefined
      ? String(r.tokenUsage.totalTokens)
      : "n/a";
    const lastEdge = r.streamEdges[r.streamEdges.length - 1];
    const edgeSummary = [
      `finish=[${r.finishReasons.map((f) => f ?? "null").join(",")}]`,
      lastEdge ? `done=${lastEdge.sawDone} (${lastEdge.closeReason})` : null,
    ].filter(Boolean).join("; ");
    const safePreview = r.replyPreview.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
    mdLines.push(`| \`${r.questionId}\` | \`${r.status}\` | ${r.modelCallsRecorded} | ${dur} | ${tok} | ${edgeSummary} | ${safePreview} |`);
  }
  mdLines.push("");

  await mkdir(absOutDir, { recursive: true });
  const baseName = `live-audit-${date}`;
  const jsonPath = path.join(absOutDir, `${baseName}.json`);
  const mdPath = path.join(absOutDir, `${baseName}.md`);
  await writeFile(jsonPath, JSON.stringify(evidence, null, 2) + "\n", "utf8");
  await writeFile(mdPath, mdLines.join("\n"), "utf8");

  return { date, jsonPath, mdPath, evidence };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  let inPath = null;
  let outDir = path.join(REPO_ROOT, "docs");
  let dateStr = null;
  let maxReplyChars = 220;

  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (a === "--in") inPath = process.argv[++i];
    else if (a === "--out-dir") outDir = process.argv[++i];
    else if (a === "--date") dateStr = process.argv[++i];
    else if (a === "--max-reply-chars") maxReplyChars = Number(process.argv[++i]);
    else throw new Error(`Unknown flag: ${a}`);
  }

  if (!inPath) {
    throw new Error("Usage: node scripts/export_audit_evidence.mjs --in <report.json> [--out-dir docs] [--date YYYY-MM-DD] [--max-reply-chars 220]");
  }
  const res = await exportAuditEvidence({ inPath, outDir, dateStr, maxReplyChars });
  console.log(`Exported sanitized audit evidence: ${path.relative(REPO_ROOT, res.mdPath)} and ${path.relative(REPO_ROOT, res.jsonPath)}`);
}
