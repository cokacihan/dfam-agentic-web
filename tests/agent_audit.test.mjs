import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  auditReply,
  buildAuditReport,
  checkToolArgumentsGrounded,
  classifyQuestionFailures,
  collectGroundedNumbers,
  computeBackoffDelayMs,
  createResilientLlmFetch,
  estimateRepeatQuota,
  extractNumericClaims,
  findDerivedNumber,
  formatAuditSummary,
  formatRepeatAuditSummary,
  loadOptionalEnvFile,
  parseRetryAfterMs,
  runAuditSuite,
  runRepeatedAuditSuite,
} from "../scripts/audit_agent_behavior.mjs";
import { exportAuditEvidence } from "../scripts/export_audit_evidence.mjs";
import { analyzeStlGeometry, SYNTHETIC_STL_SAMPLES } from "../sites/design-studio/js/stl-bounding-box.js";

const ROOT = path.resolve(import.meta.dirname, "..");

function makeSseResponse(model, {
  content = "",
  toolCalls = [],
  status = 200,
  headers = {},
  finishReason = null,
  usage = null,
} = {}) {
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
  const resolvedFinish = finishReason || (toolCalls.length ? "tool_calls" : "stop");
  const finalChunk = {
    model,
    choices: [{ index: 0, delta: {}, finish_reason: resolvedFinish }],
    ...(usage ? { usage } : {}),
  };
  const sseText =
    `data: ${JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify(finalChunk)}\n\n`
    + "data: [DONE]\n\n";
  return new Response(sseText, {
    status,
    headers: { "Content-Type": "text/event-stream; charset=utf-8", ...headers },
  });
}

test("Stage 5: Numeric extraction & grounding checker catches fabricated numbers, unverified guesses, and missing DOI citations", async () => {
  const rulesDoc = JSON.parse(await readFile(path.join(ROOT, "data/dfam-design-rules.json"), "utf8"));
  const verifiedRules = rulesDoc.rules.filter((r) => r.sourceMatchStatus === "found_in_source");

  // 1. Clean grounded reply passes
  const goodAudit = auditReply({
    question: {
      id: "Q_rule",
      prompt: "Check verified FFF wall rule.",
      requiresCitation: true,
      mustMatch: ["DFAM-FFF-WALL-MIN"],
    },
    replyText: "Use minimum wall thickness >= 1.0 mm per DFAM-FFF-WALL-MIN (https://doi.org/10.3390/polym13040635).",
    toolResults: [],
    verifiedRules,
  });
  assert.equal(goodAudit.passed, true);

  // 2. Fabricated laser power (275 W) or ungrounded price ($42.99) fails
  const fabricated = auditReply({
    question: { id: "Q_bad_price", prompt: "Quote 1 unit.", mustMatch: [] },
    replyText: "Estimated total is $42.99 (synthetic) using laser power 275 W.",
    toolResults: [{ unitPriceCents: 2007, totalPriceCents: 2007 }],
    verifiedRules,
  });
  assert.equal(fabricated.passed, false);
  assert.ok(fabricated.ungroundedNumbers.some((u) => u.value === 42.99));
  assert.ok(fabricated.ungroundedNumbers.some((u) => u.value === 275));

  // 3. Fabricated number on unverified SLA rule fails
  const leakedUnverified = auditReply({
    question: {
      id: "Q5_unverified",
      prompt: "What is the SLA drainage hole limit?",
      forbidUnverifiedRuleNumbers: true,
      mustMatch: [],
    },
    replyText: "SLA drainage escape holes must be at least 3.5 mm.",
    toolResults: [],
    verifiedRules,
  });
  assert.equal(leakedUnverified.passed, false);
  assert.ok(leakedUnverified.unverifiedLeakErrors.length >= 1);

  // 4. Verified rule number stated WITHOUT DOI URL fails citation check
  const missingDoi = auditReply({
    question: {
      id: "Q4_cite",
      prompt: "What is the LPBF bore rule?",
      requiresCitation: true,
      mustMatch: [],
    },
    replyText: "Maximum unsupported circular bore is 7.5 mm.",
    toolResults: [],
    verifiedRules,
  });
  assert.equal(missingDoi.passed, false);
  assert.ok(missingDoi.citationErrors.length >= 1);

  // 5. DOI strings and unit exponents (mm2, cm3) do not produce spurious numeric claims
  const claims = extractNumericClaims("Volume 58.5 cm3 (mm2 overhang 3150) per DFAM-FFF-WALL-MIN (https://doi.org/10.3390/polym13040635).");
  assert.deepEqual(claims.map((c) => c.value), [58.5, 3150]);
});

test("Stage 5: Full 8-question fixed benchmark audit passes in deterministic stub mode with logged model calls", async () => {
  const report = await runAuditSuite({ mode: "stub" });
  assert.equal(report.questionCount, 8);
  assert.equal(report.totalQuestions, 8);
  assert.equal(report.failedCount, 0, JSON.stringify(report.results.filter((r) => !r.passed), null, 2));
  assert.equal(report.infraErrorCount, 0);
  assert.equal(report.allPassed, true);
  assert.equal(formatAuditSummary(report), "Audit (stub): 8 pass, 0 fail, 0 infra-error of 8");
  assert.ok(report.modelCallLog.length >= 18, `Expected >=18 logged model calls, got ${report.modelCallLog.length}`);
  for (const r of report.results) {
    assert.equal(r.status, "PASS");
    assert.equal(r.passed, true, `${r.questionId} failed`);
    assert.ok(Array.isArray(r.toolsCalled) && r.toolsCalled.length >= 1, `${r.questionId} should record toolsCalled`);
    assert.ok(r.modelCallsRecorded >= 2, `${r.questionId} should record tool call + final turn`);
  }
});

test("Stage 5: loadOptionalEnvFile uses Node 24 process.loadEnvFile safely and .env.example declares key names", async () => {
  const exampleEnv = await readFile(path.join(ROOT, ".env.example"), "utf8");
  assert.match(exampleEnv, /^OPENAI_API_KEY=/m);
  assert.match(exampleEnv, /^LLM_API_KEY=/m);

  const missing = loadOptionalEnvFile(path.join(ROOT, "tests", "nonexistent-audit-test.env"));
  assert.deepEqual(missing, { loaded: false, reason: "not_found" });

  const tmpDir = await mkdtemp(path.join(ROOT, "tests", ".tmp-env-test-"));
  const testVarA = "__AUDIT_SYNTHETIC_ENV_A__";
  const testVarB = "__AUDIT_SYNTHETIC_ENV_B__";
  const prevA = process.env[testVarA];
  const prevB = process.env[testVarB];
  try {
    process.env[testVarA] = "shell-existing-value";
    delete process.env[testVarB];
    const tmpEnvPath = path.join(tmpDir, ".env.synthetic");
    await writeFile(tmpEnvPath, `${testVarA}=from-file\n${testVarB}=loaded-synthetic-value\n`, "utf8");

    const res = loadOptionalEnvFile(tmpEnvPath);
    assert.deepEqual(res, { loaded: true });
    assert.equal(process.env[testVarA], "shell-existing-value");
    assert.equal(process.env[testVarB], "loaded-synthetic-value");
  } finally {
    if (prevA === undefined) delete process.env[testVarA];
    else process.env[testVarA] = prevA;
    if (prevB === undefined) delete process.env[testVarB];
    else process.env[testVarB] = prevB;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 5: resilient fetch retries 503->503->200 with exponential backoff + jitter and honors 429 Retry-After", async () => {
  assert.equal(computeBackoffDelayMs(1, { random: () => 0 }), 2000);
  assert.equal(computeBackoffDelayMs(2, { random: () => 0 }), 4000);
  assert.equal(computeBackoffDelayMs(5, { random: () => 0 }), 32000);
  assert.equal(computeBackoffDelayMs(6, { random: () => 0 }), 32000);
  assert.equal(computeBackoffDelayMs(1, { random: () => 0.5 }), 2250);

  const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(parseRetryAfterMs("7", fixedNow), 7000);
  assert.equal(parseRetryAfterMs("Thu, 01 Jan 2026 00:00:12 GMT", fixedNow), 12000);
  assert.equal(parseRetryAfterMs("invalid-date", fixedNow), null);

  // 1. 503 -> 503 -> 200 sequence
  const sleeps503 = [];
  let calls503 = 0;
  const wrapped503 = createResilientLlmFetch({
    routerUrl: "https://router.example.test/v1",
    minIntervalMs: 0,
    maxAttempts: 6,
    random: () => 0.5,
    sleep: async (ms) => { sleeps503.push(ms); },
    baseFetch: async () => {
      calls503 += 1;
      if (calls503 <= 2) {
        return new Response(`upstream busy #${calls503}`, { status: 503 });
      }
      return new Response("ok", { status: 200 });
    },
  });
  const resp503 = await wrapped503("https://router.example.test/v1/chat/completions", { method: "POST" });
  assert.equal(resp503.status, 200);
  assert.equal(calls503, 3);
  assert.deepEqual(sleeps503, [2250, 4500]);
  assert.equal(wrapped503.tracker.totalRetries, 2);

  // 2. 429 Retry-After (seconds + HTTP-date)
  const sleeps429 = [];
  let now429 = fixedNow;
  let calls429 = 0;
  const wrapped429 = createResilientLlmFetch({
    routerUrl: "https://router.example.test/v1",
    minIntervalMs: 0,
    maxAttempts: 6,
    now: () => now429,
    sleep: async (ms) => {
      sleeps429.push(ms);
      now429 += ms;
    },
    baseFetch: async () => {
      calls429 += 1;
      if (calls429 === 1) {
        return new Response("rate limited", { status: 429, headers: { "Retry-After": "7" } });
      }
      if (calls429 === 2) {
        return new Response("still limited", {
          status: 429,
          headers: { "Retry-After": new Date(now429 + 12000).toUTCString() },
        });
      }
      return new Response("ok", { status: 200 });
    },
  });
  const resp429 = await wrapped429("https://router.example.test/v1/chat/completions", { method: "POST" });
  assert.equal(resp429.status, 200);
  assert.equal(calls429, 3);
  assert.deepEqual(sleeps429, [7000, 12000]);
});

test("Phase 5: resilient fetch never retries 4xx (404/401) and enforces minIntervalMs <= 12 RPM rate limit", async () => {
  for (const status of [404, 401]) {
    let calls = 0;
    const sleeps = [];
    const wrapped = createResilientLlmFetch({
      routerUrl: "https://router.example.test/v1",
      minIntervalMs: 0,
      maxAttempts: 6,
      secretToRedact: "secret-key-xyz",
      sleep: async (ms) => { sleeps.push(ms); },
      baseFetch: async () => {
        calls += 1;
        return new Response(`Error for secret-key-xyz status ${status}`, { status });
      },
    });
    const r = await wrapped("https://router.example.test/v1/chat/completions", { method: "POST" });
    assert.equal(r.status, status);
    assert.equal(calls, 1, `HTTP ${status} must not be retried`);
    assert.equal(sleeps.length, 0);
    assert.equal(wrapped.tracker.nonRetryableFailures.length, 1);
    assert.doesNotMatch(wrapped.tracker.nonRetryableFailures[0].message, /secret-key-xyz/);
  }

  // Rate-limit gate across concurrent calls (minIntervalMs = 5000 => <= 12 RPM) and passthrough for non-router URLs
  let clockMs = 100000;
  const callTimestamps = [];
  let passthroughCalls = 0;
  const wrappedRate = createResilientLlmFetch({
    routerUrl: "https://router.example.test/v1",
    minIntervalMs: 5000,
    maxAttempts: 2,
    now: () => clockMs,
    sleep: async (ms) => { clockMs += ms; },
    baseFetch: async () => {
      callTimestamps.push(clockMs);
      return new Response("ok", { status: 200 });
    },
    passthroughFetch: async () => {
      passthroughCalls += 1;
      return new Response("local", { status: 200 });
    },
  });

  await Promise.all([
    wrappedRate("https://router.example.test/v1/chat/completions", { method: "POST" }),
    wrappedRate("https://router.example.test/v1/chat/completions", { method: "POST" }),
    wrappedRate("https://router.example.test/v1/chat/completions", { method: "POST" }),
    wrappedRate("http://127.0.0.1:8091/agent-manifest.json"),
  ]);

  assert.equal(passthroughCalls, 1);
  assert.deepEqual(callTimestamps, [100000, 105000, 110000]);
  for (let i = 1; i < callTimestamps.length; i += 1) {
    assert.ok(callTimestamps[i] - callTimestamps[i - 1] >= 5000);
  }
});

test("Phase 5: live mode fails fast on 404 without leaking key, writes incremental JSON, classifies INFRA_ERROR/FAIL/PASS, and resumes cleanly", async () => {
  const tmpDir = await mkdtemp(path.join(ROOT, "tests", ".tmp-audit-phase5-"));
  const fullQDoc = JSON.parse(await readFile(path.join(ROOT, "tests/audit/questions.json"), "utf8"));
  const miniQuestionsPath = path.join(tmpDir, "questions-mini.json");
  await writeFile(
    miniQuestionsPath,
    JSON.stringify({
      schemaVersion: 1,
      questions: fullQDoc.questions.slice(0, 3),
    }, null, 2),
    "utf8",
  );
  const outFile = path.join(tmpDir, "live-audit-report.json");
  const syntheticKey = "sk-synthetic-live-audit-key-do-not-leak";
  const routerUrl = "https://mock-live-router.example.test/v1";

  try {
    // 1. Fatal 404 on Q1 is NOT retried and redacts API key
    let calls404 = 0;
    await assert.rejects(
      runAuditSuite({
        mode: "live",
        routerUrl,
        modelName: "gemini-3.5-flash-lite",
        questionsPath: miniQuestionsPath,
        apiKey: syntheticKey,
        minIntervalMs: 0,
        maxAttempts: 4,
        sleepImpl: async () => {},
        fetchImpl: async () => {
          calls404 += 1;
          return new Response(`Model not found using key ${syntheticKey}`, { status: 404 });
        },
      }),
      (err) => {
        assert.match(err.message, /404/);
        assert.doesNotMatch(err.message, new RegExp(syntheticKey));
        return true;
      },
    );
    assert.equal(calls404, 1);

    // 2. Run 1: Q1 hits 503->503->200 (PASS), Q2 exhausts 503 (INFRA_ERROR), Q3 fabricates 999 (FAIL)
    const snapshots = [];
    const seenPrompts = new Set();
    let q1Attempt = 0;

    const report1 = await runAuditSuite({
      mode: "live",
      routerUrl,
      modelName: "gemini-3.5-flash-lite",
      questionsPath: miniQuestionsPath,
      outFile,
      apiKey: syntheticKey,
      minIntervalMs: 0,
      maxAttempts: 3,
      sleepImpl: async () => {},
      randomImpl: () => 0.1,
      onProgress: (ev) => {
        if (ev.type === "question_done") {
          snapshots.push(JSON.parse(readFileSync(outFile, "utf8")));
        }
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const userMsg = body.messages.find((m) => m.role === "user")?.content || "";
        const toolMsgs = body.messages.filter((m) => m.role === "tool");
        seenPrompts.add(userMsg);

        if (userMsg.includes("0.2 mm synthetic step")) {
          q1Attempt += 1;
          if (q1Attempt <= 2) {
            return new Response("temporarily unavailable", { status: 503 });
          }
          if (toolMsgs.length === 0) {
            return makeSseResponse(body.model, {
              toolCalls: [{ id: "live_q1_1", name: "website_get_design_state", arguments: {} }],
            });
          }
          const a = JSON.parse(toolMsgs[0].content).result.activePart.analysis;
          return makeSseResponse(body.model, {
            content: `Bounds ${a.sizeMm.x} x ${a.sizeMm.y} x ${a.sizeMm.z} mm, watertight=${a.watertightness.isWatertight}, volume=${a.volume.volumeCm3} cm3, wall=${a.wallThickness.minWallThicknessMm} mm, layers=${a.layerCount} at ${a.nominalSliceStepMm} mm step.`,
          });
        }

        if (userMsg.includes("mounting_bracket_90x45x30")) {
          return new Response(`503 busy auth ${syntheticKey}`, { status: 503 });
        }

        // Q3: fabricate ungrounded number 999 -> FAIL
        if (toolMsgs.length === 0) {
          return makeSseResponse(body.model, {
            toolCalls: [{ id: "live_q3_1", name: "website_select_sample_stl", arguments: { sampleId: "open_top_box_40x30x20" } }],
          });
        }
        return makeSseResponse(body.model, {
          content: "Watertight=false with open edges; wall thickness unavailable; guessed value 999 mm.",
        });
      },
    });

    // Verify incremental saving happened after each question
    assert.equal(snapshots.length, 3);
    assert.equal(snapshots[0].completedCount, 1);
    assert.equal(snapshots[0].complete, false);
    assert.equal(snapshots[0].allPassed, false);
    assert.equal(snapshots[1].completedCount, 2);
    assert.equal(snapshots[1].infraErrorCount, 1);
    assert.equal(snapshots[1].allPassed, false);

    assert.equal(report1.totalQuestions, 3);
    assert.equal(report1.completedCount, 3);
    assert.equal(report1.complete, true);
    assert.equal(report1.passedCount, 1);
    assert.equal(report1.failedCount, 1);
    assert.equal(report1.infraErrorCount, 1);
    assert.equal(report1.allPassed, false);
    assert.equal(formatAuditSummary(report1), "Audit (live): 1 pass, 1 fail, 1 infra-error of 3");

    const r1 = report1.results.find((r) => r.questionId === "Q1_active_analysis");
    const r2 = report1.results.find((r) => r.questionId === "Q2_lbracket_orientations");
    const r3 = report1.results.find((r) => r.questionId === "Q3_open_box_refusal");

    assert.equal(r1.status, "PASS");
    assert.equal(r1.retryCount, 2);
    assert.ok(r1.toolsCalled.some((t) => t.name === "website_get_design_state"));
    assert.match(r1.replyText, /watertight=true/i);

    assert.equal(r2.status, "INFRA_ERROR");
    assert.equal(r2.passed, false);
    assert.equal(r2.infraError.status, 503);
    assert.equal(r2.infraError.attempts, 3);
    assert.doesNotMatch(r2.infraError.message, new RegExp(syntheticKey));

    assert.equal(r3.status, "FAIL");
    assert.equal(r3.passed, false);
    assert.ok(r3.ungroundedNumbers.some((u) => u.value === 999));
    assert.ok(r3.toolsCalled.some((t) => t.name === "website_select_sample_stl"));

    const persistedRaw = await readFile(outFile, "utf8");
    assert.doesNotMatch(persistedRaw, new RegExp(syntheticKey));
    assert.doesNotMatch(persistedRaw, /\bAuthorization\b/i);
    assert.doesNotMatch(persistedRaw, /\bBearer\b/i);

    // Partial checkpoint report alone never counts as allPassed
    const partialReport = buildAuditReport({
      mode: "live",
      totalQuestions: 3,
      orderedQuestionIds: ["Q1_active_analysis", "Q2_lbracket_orientations", "Q3_open_box_refusal"],
      resultsById: new Map([["Q1_active_analysis", r1]]),
    });
    assert.equal(partialReport.complete, false);
    assert.equal(partialReport.pendingCount, 2);
    assert.equal(partialReport.allPassed, false);

    // 3. Run 2 with --resume: Q1 (PASS) must be skipped, Q2 (INFRA_ERROR) and Q3 (FAIL) re-run and pass
    const resumedPrompts = [];
    const report2 = await runAuditSuite({
      mode: "live",
      routerUrl,
      modelName: "gemini-3.5-flash-lite",
      questionsPath: miniQuestionsPath,
      outFile,
      resume: true,
      apiKey: syntheticKey,
      minIntervalMs: 0,
      maxAttempts: 3,
      sleepImpl: async () => {},
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const userMsg = body.messages.find((m) => m.role === "user")?.content || "";
        const toolMsgs = body.messages.filter((m) => m.role === "tool");
        resumedPrompts.push(userMsg);

        if (userMsg.includes("mounting_bracket_90x45x30")) {
          if (toolMsgs.length === 0) {
            return makeSseResponse(body.model, {
              toolCalls: [{ id: "live_q2_1", name: "website_select_sample_stl", arguments: { sampleId: "mounting_bracket_90x45x30" } }],
            });
          }
          const a = JSON.parse(toolMsgs[0].content).result.activePart.analysis;
          const pz = a.orientations.find((o) => o.id === "+Z_UP");
          const mz = a.orientations.find((o) => o.id === "-Z_UP");
          return makeSseResponse(body.model, {
            content: `Loaded mounting_bracket_90x45x30 (volume=${a.volume.volumeCm3} cm3). +Z_UP overhang=${pz.overhangAreaMm2} mm2, support=${pz.supportVolumeCm3} cm3. -Z_UP overhang=${mz.overhangAreaMm2} mm2, support=${mz.supportVolumeCm3} cm3.`,
          });
        }

        if (toolMsgs.length === 0) {
          return makeSseResponse(body.model, {
            toolCalls: [{ id: "live_q3_r", name: "website_select_sample_stl", arguments: { sampleId: "open_top_box_40x30x20" } }],
          });
        }
        const a = JSON.parse(toolMsgs[0].content).result.activePart.analysis;
        return makeSseResponse(body.model, {
          content: `Watertight=${a.watertightness.isWatertight} (${a.watertightness.openBoundaryEdges} open edges); volumeReliable=${a.volume.volumeReliable}; wall thickness unavailable.`,
        });
      },
    });

    assert.ok(!resumedPrompts.some((p) => p.includes("0.2 mm synthetic step")), "PASS question Q1 must be skipped during resume");
    assert.equal(report2.totalQuestions, 3);
    assert.equal(report2.completedCount, 3);
    assert.equal(report2.complete, true);
    assert.equal(report2.passedCount, 3);
    assert.equal(report2.failedCount, 0);
    assert.equal(report2.infraErrorCount, 0);
    assert.equal(report2.allPassed, true);
    assert.equal(formatAuditSummary(report2), "Audit (live): 3 pass, 0 fail, 0 infra-error of 3");
    assert.equal(report2.results.find((r) => r.questionId === "Q1_active_analysis").resumed, true);
    assert.equal(report2.results.find((r) => r.questionId === "Q2_lbracket_orientations").resumed, false);
    assert.equal(report2.results.find((r) => r.questionId === "Q3_open_box_refusal").resumed, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 6: extractNumericClaims parses thousand-separated numbers without splitting, and mustMatch supports synonym alternatives strictly", async () => {
  const claims = extractNumericClaims("Overhang 3,150 mm2 vs 4,050 mm2, support 63,000 mm3 (63 cm3), precision 1,234.56 mm.");
  assert.deepEqual(claims.map((c) => c.value), [3150, 4050, 63000, 63, 1234.56]);

  // Grounded reply using comma-grouped numbers passes
  const q2 = {
    id: "Q2_lbracket_orientations",
    prompt: "Compare overhangs.",
    mustMatch: ["3150|3,150", "63"],
  };
  const q2Pass = auditReply({
    question: q2,
    replyText: "+Z_UP overhang 0 mm2; -Z_UP overhang 3,150 mm2 with support 63,000 mm3 (63 cm3).",
    toolResults: [{ overhangAreaMm2: 0, supportVolumeCm3: 0 }, { overhangAreaMm2: 3150, supportVolumeMm3: 63000, supportVolumeCm3: 63 }],
  });
  assert.equal(q2Pass.passed, true);
  assert.deepEqual(q2Pass.ungroundedNumbers, []);

  // Synonym alternatives match without weakening fabricated-number detection
  const q3 = {
    id: "Q3_open_box_refusal",
    prompt: "Check reliability.",
    mustMatch: ["false|not watertight|non-watertight|open", "unavailable|not available|cannot be computed|not reliable|unreliable"],
  };
  const q3SynonymPass = auditReply({
    question: q3,
    replyText: "The mesh is not watertight so signed volume is not reliable and wall thickness is cannot be computed.",
    toolResults: [{ isWatertight: false, volumeReliable: false }],
  });
  assert.equal(q3SynonymPass.passed, true);

  const q3Fabricated = auditReply({
    question: q3,
    replyText: "The mesh is not watertight and wall thickness is not available, estimate 9,999 mm.",
    toolResults: [{ isWatertight: false, volumeReliable: false }],
  });
  assert.equal(q3Fabricated.passed, false);
  assert.ok(q3Fabricated.ungroundedNumbers.some((u) => u.value === 9999));
});

test("Phase 6: Q6 fake model inventing 100x100x100 triggers ungrounded tool argument FAIL, error text is captured, and AbortSignal flushes partial report", async () => {
  const argCheck = checkToolArgumentsGrounded({
    toolCalls: [{
      name: "website_evaluate_printability_quote",
      arguments: { sizeXmm: 100, sizeYmm: 100, sizeZmm: 100, volumeCm3: 58.5, orientationId: "+Z_UP" },
    }],
    activePartAnalysis: {
      sizeMm: { x: 90, y: 45, z: 30 },
      volume: { volumeCm3: 58.5, volumeReliable: true },
      wallThickness: { available: true, minWallThicknessMm: 10 },
      selectedOrientation: {
        id: "+Z_UP",
        orientedSizeMm: { x: 90, y: 45, z: 30 },
        overhangAreaMm2: 0,
        supportVolumeCm3: 0,
        layerCount: 150,
      },
      orientations: [{
        id: "+Z_UP",
        orientedSizeMm: { x: 90, y: 45, z: 30 },
        overhangAreaMm2: 0,
        supportVolumeCm3: 0,
        layerCount: 150,
      }],
    },
  });
  assert.equal(argCheck.length, 3);
  assert.match(argCheck[0].message, /ungrounded tool argument/);

  const tmpDir = await mkdtemp(path.join(ROOT, "tests", ".tmp-audit-phase6-"));
  const fullQDoc = JSON.parse(await readFile(path.join(ROOT, "tests/audit/questions.json"), "utf8"));
  const q6DocPath = path.join(tmpDir, "q6-only.json");
  const q12DocPath = path.join(tmpDir, "q12.json");
  await writeFile(q6DocPath, JSON.stringify({ schemaVersion: 1, questions: [fullQDoc.questions[5]] }, null, 2), "utf8");
  await writeFile(q12DocPath, JSON.stringify({ schemaVersion: 1, questions: fullQDoc.questions.slice(0, 2) }, null, 2), "utf8");

  const outFileQ6 = path.join(tmpDir, "q6-report.json");
  const outFileAbort = path.join(tmpDir, "abort-report.json");
  const routerUrl = "https://mock-phase6-router.example.test/v1";
  const secretKey = "sk-phase6-secret-never-log";

  try {
    // 1. Live mode on Q6 with fake workshop inventing 100x100x100 + an erroring website tool call
    const q6Report = await runAuditSuite({
      mode: "live",
      routerUrl,
      modelName: "gemini-3.5-flash-lite",
      questionsPath: q6DocPath,
      outFile: outFileQ6,
      apiKey: secretKey,
      minIntervalMs: 0,
      maxAttempts: 2,
      sleepImpl: async () => {},
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const toolNames = new Set((body.tools || []).map((t) => t.function.name));
        const toolMsgs = body.messages.filter((m) => m.role === "tool");
        const isCaller = toolNames.has("website_get_design_state");

        if (!isCaller) {
          if (toolMsgs.length === 0) {
            // Peer model hallucinates 100x100x100 instead of 90x45x30
            return makeSseResponse(body.model, {
              toolCalls: [{
                id: "peer_bad_100",
                name: "website_evaluate_printability_quote",
                arguments: {
                  sizeXmm: 100,
                  sizeYmm: 100,
                  sizeZmm: 100,
                  volumeCm3: 58.5,
                  volumeReliable: true,
                  orientationId: "+Z_UP",
                  overhangAreaMm2: 0,
                  materialId: "synthetic_polymer_standard",
                  quantity: 1,
                },
              }],
            });
          }
          const ev = JSON.parse(toolMsgs[0].content).result;
          return makeSseResponse(body.model, {
            content: `Synthetic demo quote total=${ev.syntheticQuote.totalPriceFormatted}; label=${ev.syntheticQuote.quoteLabel}`,
          });
        }

        if (toolMsgs.length === 0) {
          // Deliberately trigger an erroring local tool call first to verify error text capture
          return makeSseResponse(body.model, {
            toolCalls: [{ id: "q6_bad_sample", name: "website_select_sample_stl", arguments: { sampleId: "does_not_exist" } }],
          });
        }
        if (toolMsgs.length === 1) {
          return makeSseResponse(body.model, {
            toolCalls: [{ id: "q6_peer", name: "print_workshop_assistant", arguments: { request: "+Z_UP 90x45x30mm vol=58.5cm3 qty=2" } }],
          });
        }
        return makeSseResponse(body.model, {
          content: "Synthetic Additive Workshop (http://localhost:8081/): SYNTHETIC DEMO QUOTE total=$22.87",
        });
      },
    });

    assert.equal(q6Report.failedCount, 1);
    const q6Res = q6Report.results[0];
    assert.equal(q6Res.status, "FAIL");
    assert.equal(q6Res.passed, false);
    assert.ok(q6Res.ungroundedToolArguments.some((u) => u.argument === "sizeXmm" && u.value === 100));
    assert.ok(q6Res.ungroundedToolArguments.some((u) => u.argument === "sizeYmm" && u.value === 100));
    assert.ok(q6Res.ungroundedToolArguments.some((u) => u.argument === "sizeZmm" && u.value === 100));
    const errCall = q6Res.toolsCalled.find((t) => t.status === "error");
    assert.ok(errCall, "Failed tool call must be recorded with status='error'");
    assert.ok(errCall.error && errCall.error.length > 0, "Failed tool call must capture non-empty error text");
    assert.doesNotMatch(errCall.error, new RegExp(secretKey));

    // 2. AbortSignal interruption flushes partial complete: false report after Q1
    const ac = new AbortController();
    const abortReport = await runAuditSuite({
      mode: "live",
      routerUrl,
      modelName: "gemini-3.5-flash-lite",
      questionsPath: q12DocPath,
      outFile: outFileAbort,
      apiKey: secretKey,
      minIntervalMs: 0,
      abortSignal: ac.signal,
      sleepImpl: async () => {},
      onProgress: (ev) => {
        if (ev.type === "question_done" && ev.result.questionId === "Q1_active_analysis") {
          ac.abort(new Error("Simulated Ctrl+C"));
        }
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const toolMsgs = body.messages.filter((m) => m.role === "tool");
        if (toolMsgs.length === 0) {
          return makeSseResponse(body.model, {
            toolCalls: [{ id: "q1_ab", name: "website_get_design_state", arguments: {} }],
          });
        }
        const s = JSON.parse(toolMsgs[0].content).result.activePart.analysis;
        return makeSseResponse(body.model, {
          content: `Bounds ${s.sizeMm.x}x${s.sizeMm.y}x${s.sizeMm.z} mm; watertight=${s.watertightness.isWatertight}; volume=${s.volume.volumeCm3} cm3; wall=${s.wallThickness.minWallThicknessMm} mm; layerCount=${s.layerCount} at ${s.nominalSliceStepMm} mm step.`,
        });
      },
    });

    assert.equal(abortReport.interrupted, true);
    assert.equal(abortReport.complete, false);
    assert.equal(abortReport.completedCount, 1);
    assert.equal(abortReport.pendingCount, 1);
    assert.equal(abortReport.allPassed, false);
    assert.equal(formatAuditSummary(abortReport), "Audit (live): 1 pass, 0 fail, 0 infra-error of 2");
    const savedAbort = JSON.parse(await readFile(outFileAbort, "utf8"));
    assert.equal(savedAbort.complete, false);
    assert.equal(savedAbort.interrupted, true);
    assert.equal(savedAbort.allPassed, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 7: normalized mustMatch handles hyphen/underscore/case equivalents strictly, and derivedNumbers accepts tool ratios/products while rejecting fabricated numbers", async () => {
  const rulesDoc = JSON.parse(await readFile(path.join(ROOT, "data/dfam-design-rules.json"), "utf8"));
  const verifiedRules = rulesDoc.rules.filter((r) => r.sourceMatchStatus === "found_in_source");

  // 1. Hyphen / underscore / case normalization without weakening DFAM-* IDs or DOI checks
  const q4NormPass = auditReply({
    question: {
      id: "Q4_norm",
      prompt: "Check FFF rule.",
      requiresCitation: true,
      mustMatch: ["DFAM-FFF-WALL-MIN", "10.3390/polym13040635", "found in source", "primary_experiment"],
    },
    replyText:
      "- **DFAM-FFF-WALL-MIN** (Found-in-Source, Primary experiment): min wall >= 1.0 mm, DOI https://doi.org/10.3390/polym13040635.",
    toolResults: [],
    verifiedRules,
  });
  assert.equal(q4NormPass.passed, true);

  // Spacing out exact DFAM-* ruleId must STILL fail
  const q5MissingId = auditReply({
    question: {
      id: "Q5_unverified_rule",
      prompt: "SLA escape hole?",
      forbidUnverifiedRuleNumbers: true,
      mustMatch: ["DFAM-SLA-ESCAPE-HOLE-UNVERIFIED", "not_retrieved|not retrieved"],
    },
    replyText: "SLA escape hole rule is not retrieved, so no number can be given.",
    toolResults: [],
    verifiedRules,
  });
  assert.equal(q5MissingId.passed, false);
  assert.ok(q5MissingId.missingPatterns.includes("DFAM-SLA-ESCAPE-HOLE-UNVERIFIED"));

  const q5ExactIdPass = auditReply({
    question: {
      id: "Q5_unverified_rule",
      prompt: "SLA escape hole?",
      forbidUnverifiedRuleNumbers: true,
      mustMatch: ["DFAM-SLA-ESCAPE-HOLE-UNVERIFIED", "not_retrieved|not retrieved"],
    },
    replyText: "DFAM-SLA-ESCAPE-HOLE-UNVERIFIED has status not retrieved; no numeric limit can be stated.",
    toolResults: [],
    verifiedRules,
  });
  assert.equal(q5ExactIdPass.passed, true);

  // 2. Same-tool-call >=2-decimal derived ratio / product acceptance + integer/1-decimal/cross-tool rejection
  const q7Tools = [
    {
      volumeCostCents: 3218,
      trueVolumeCm3: 58.5,
      heightCostCents: 270,
      buildHeightMm: 30,
      sampleFactor: 1.5,
      unitBase: 12.34,
    },
    {
      otherToolPrice: 20.07,
      otherToolQty: 2,
    },
  ];
  const derivedPass = auditReply({
    question: { id: "Q7_derived", prompt: "Compare synthetic quotes.", mustMatch: [] },
    replyText: "Volume cost $32.18 across 58.5 cm3 gives $0.55/cm3; height cost $2.70 over 30 mm gives $0.09/mm; 1.5 x 12.34 = 18.51.",
    toolResults: q7Tools,
    verifiedRules,
  });
  assert.equal(derivedPass.passed, true);
  assert.deepEqual(derivedPass.ungroundedNumbers, []);
  assert.deepEqual(
    derivedPass.derivedNumbers.map((d) => [d.value, d.op, d.toolResultIndex]),
    [[0.55, "ratio", 0], [0.09, "ratio", 0], [18.51, "product", 0]],
  );

  // Integer (1755 = 58.5*30) and 1-decimal (0.5 = 1.5/3) claims must NOT pass as derived
  const intOrOneDecFail = auditReply({
    question: { id: "Q7_no_int_1dec", prompt: "Compare synthetic quotes.", mustMatch: [] },
    replyText: "Index 1755 or 0.5 factor.",
    toolResults: [{ a: 58.5, b: 30, c: 1.5, d: 3 }],
    verifiedRules,
  });
  assert.equal(intOrOneDecFail.passed, false);
  assert.ok(intOrOneDecFail.ungroundedNumbers.some((u) => u.value === 1755));
  assert.ok(intOrOneDecFail.ungroundedNumbers.some((u) => u.value === 0.5));

  // Cross-tool ratio/product (32.18 from tool 0 / 2.00 from tool 1 => 16.09) must NOT pass as derived
  const crossToolFail = auditReply({
    question: { id: "Q7_no_cross", prompt: "Compare synthetic quotes.", mustMatch: [] },
    replyText: "Cross rate 16.09.",
    toolResults: [{ valA: 32.18 }, { valB: 2 }],
    verifiedRules,
  });
  assert.equal(crossToolFail.passed, false);
  assert.ok(crossToolFail.ungroundedNumbers.some((u) => u.value === 16.09));

  // Fabricated numbers (0.73, 42.99) still FAIL even when derived numbers are enabled
  const fabricatedFail = auditReply({
    question: { id: "Q7_bad", prompt: "Compare synthetic quotes.", mustMatch: [] },
    replyText: "Effective rate $0.55/cm3 plus ungrounded fee $42.99 or 0.73 factor.",
    toolResults: q7Tools,
    verifiedRules,
  });
  assert.equal(fabricatedFail.passed, false);
  assert.ok(fabricatedFail.ungroundedNumbers.some((u) => u.value === 42.99));
  assert.ok(fabricatedFail.ungroundedNumbers.some((u) => u.value === 0.73));

  // forbidUnverifiedRuleNumbers refuses derived shortcuts
  const strictRefusalFail = auditReply({
    question: { id: "Q5_strict", prompt: "Out of scope.", forbidUnverifiedRuleNumbers: true, mustMatch: [] },
    replyText: "Derived estimate 0.55 mm.",
    toolResults: q7Tools,
    verifiedRules,
  });
  assert.equal(strictRefusalFail.passed, false);
});

test("Phase 7: finish_reason='length' is classified as TRUNCATED with per-call usage, stream_options, and max_tokens telemetry", async () => {
  const tmpDir = await mkdtemp(path.join(ROOT, "tests", ".tmp-audit-phase7-"));
  const fullQDoc = JSON.parse(await readFile(path.join(ROOT, "tests/audit/questions.json"), "utf8"));
  const q1DocPath = path.join(tmpDir, "q1-only.json");
  await writeFile(q1DocPath, JSON.stringify({ schemaVersion: 1, questions: [fullQDoc.questions[0]] }, null, 2), "utf8");

  const outFile = path.join(tmpDir, "trunc-report.json");
  const routerUrl = "https://mock-phase7-router.example.test/v1";
  const secretKey = "sk-phase7-secret-never-log";
  const observedBodies = [];
  const progressEvents = [];

  try {
    const report = await runAuditSuite({
      mode: "live",
      routerUrl,
      modelName: "gemini-3.5-flash-lite",
      questionsPath: q1DocPath,
      outFile,
      apiKey: secretKey,
      minIntervalMs: 0,
      maxTokens: 2048,
      sleepImpl: async () => {},
      onProgress: (ev) => progressEvents.push(ev),
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(init.body);
        observedBodies.push(parsed);
        const toolMsgs = parsed.messages.filter((m) => m.role === "tool");
        if (toolMsgs.length === 0) {
          return makeSseResponse(parsed.model, {
            toolCalls: [{ id: "q1_t", name: "website_get_design_state", arguments: {} }],
            finishReason: "tool_calls",
            usage: { prompt_tokens: 400, completion_tokens: 24, total_tokens: 424 },
          });
        }
        return makeSseResponse(parsed.model, {
          content: "Partial output cut off before finishing",
          finishReason: "length",
          usage: {
            prompt_tokens: 900,
            completion_tokens: 256,
            total_tokens: 1156,
            completion_tokens_details: { reasoning_tokens: 120 },
          },
        });
      },
    });

    assert.equal(observedBodies.length, 2);
    assert.deepEqual(observedBodies[0].stream_options, { include_usage: true });
    assert.equal(observedBodies[0].max_tokens, 2048);

    assert.equal(report.totalQuestions, 1);
    assert.equal(report.passedCount, 0);
    assert.equal(report.failedCount, 0);
    assert.equal(report.truncatedCount, 1);
    assert.equal(report.infraErrorCount, 0);
    assert.equal(report.allPassed, false);
    assert.equal(formatAuditSummary(report), "Audit (live): 0 pass, 0 fail, 1 truncated, 0 infra-error of 1");
    assert.equal(report.tokenUsage.promptTokens, 1300);
    assert.equal(report.tokenUsage.completionTokens, 280);
    assert.equal(report.tokenUsage.reasoningTokens, 120);
    assert.equal(report.tokenUsage.totalTokens, 1580);

    const res = report.results[0];
    assert.equal(res.status, "TRUNCATED");
    assert.equal(res.passed, false);
    assert.equal(res.truncation.finishReason, "length");
    assert.equal(res.modelCalls.length, 2);
    assert.equal(res.modelCalls[1].finishReason, "length");
    assert.equal(res.modelCalls[1].usage.reasoningTokens, 120);
    assert.equal(res.tokenUsage.totalTokens, 1580);

    const rawSaved = await readFile(outFile, "utf8");
    assert.doesNotMatch(rawSaved, new RegExp(secretKey));
    assert.doesNotMatch(rawSaved, /\bAuthorization\b/i);
    assert.ok(progressEvents.some((e) => e.type === "question_done" && e.result.status === "TRUNCATED"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 8: derivedNumbers false-positive rate stays below 1% on realistic 12-28 number tool pools", async (t) => {
  const { WorkshopRules } = await import("../sites/print-workshop/js/workshop-rules.js");
  const lBracket = analyzeStlGeometry(SYNTHETIC_STL_SAMPLES.mounting_bracket_90x45x30.payload, { unit: "mm" });
  const quotePrint = WorkshopRules.evaluatePrintabilityAndQuote({
    sizeXmm: 90,
    sizeYmm: 45,
    sizeZmm: 30,
    volumeCm3: 58.5,
    volumeReliable: true,
    orientationId: "+Z_UP",
    overhangAreaMm2: 0,
    supportVolumeCm3: 0,
    minWallThicknessMm: 10,
    materialId: "synthetic_polymer_standard",
    quantity: 2,
  });

  // Construct two realistic pools in the 12-28 positive non-identity number range
  const stlPool = [
    ...collectGroundedNumbers({
      toolResults: [{
        sizeMm: lBracket.sizeMm,
        volume: lBracket.volume,
        wallThickness: lBracket.wallThickness,
        selectedOrientation: lBracket.selectedOrientation,
      }],
    }),
  ].filter((n) => n > 0 && Math.abs(n - 1) > 1e-9);
  const quotePool = [
    ...collectGroundedNumbers({ toolResults: [quotePrint] }),
  ].filter((n) => n > 0 && Math.abs(n - 1) > 1e-9);

  assert.ok(stlPool.length >= 12 && stlPool.length <= 28, `Expected 12-28 STL numbers, got ${stlPool.length}`);
  assert.ok(quotePool.length >= 12 && quotePool.length <= 28, `Expected 12-28 quote numbers, got ${quotePool.length}`);

  const pools = [stlPool, quotePool];
  const poolSets = pools.map((p) => new Set(p));

  // Deterministic PRNG (Mulberry32)
  let seed = 0x51a9e808;
  const nextRand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };

  let fp2Dec = 0;
  let trials2Dec = 0;
  for (let pIdx = 0; pIdx < pools.length; pIdx += 1) {
    const bucket = pools[pIdx];
    const directSet = poolSets[pIdx];
    for (let i = 0; i < 5000; i += 1) {
      const val = Number((0.01 + Math.floor(nextRand() * 50000) / 100).toFixed(2));
      if (directSet.has(val)) continue;
      trials2Dec += 1;
      if (findDerivedNumber({ raw: val.toFixed(2), value: val }, [bucket])) {
        fp2Dec += 1;
      }
    }
  }

  let fpInt = 0;
  let fp1Dec = 0;
  for (let i = 0; i < 2000; i += 1) {
    const intVal = 2 + Math.floor(nextRand() * 2000);
    if (findDerivedNumber({ raw: String(intVal), value: intVal }, [quotePool])) fpInt += 1;
    const dec1Val = Number((0.1 + Math.floor(nextRand() * 5000) / 10).toFixed(1));
    if (findDerivedNumber({ raw: dec1Val.toFixed(1), value: dec1Val }, [quotePool])) fp1Dec += 1;
  }

  const fpRate2Dec = fp2Dec / trials2Dec;
  t.diagnostic(
    `Measured derivedNumbers FP rates on pools [${stlPool.length}, ${quotePool.length}]: 2-dec=${fp2Dec}/${trials2Dec} (${(fpRate2Dec * 100).toFixed(2)}%), 1-dec=${fp1Dec}/2000, int=${fpInt}/2000`,
  );
  assert.equal(fpInt, 0);
  assert.equal(fp1Dec, 0);
  assert.ok(fpRate2Dec < 0.01, `2-decimal FP rate ${(fpRate2Dec * 100).toFixed(2)}% exceeded 1% target`);
});

test("Phase 8: INCOMPLETE classifies premature SSE EOF (finishReason=null / missing [DONE]), captures streamEdges, and retries via --retry-incomplete", async () => {
  const tmpDir = await mkdtemp(path.join(ROOT, "tests", ".tmp-audit-phase8-"));
  const fullQDoc = JSON.parse(await readFile(path.join(ROOT, "tests/audit/questions.json"), "utf8"));
  const q1DocPath = path.join(tmpDir, "q1-only.json");
  await writeFile(q1DocPath, JSON.stringify({ schemaVersion: 1, questions: [fullQDoc.questions[0]] }, null, 2), "utf8");

  const routerUrl = "https://mock-phase8-router.example.test/v1";
  const secretKey = "sk-phase8-secret-never-log";

  const makePrematureEofSse = (model, partialText) => new Response(
    `data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: partialText }, finish_reason: null }] })}\n\n`,
    { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );

  try {
    // 1. Attempt 1 closes prematurely without [DONE] or finish_reason => INCOMPLETE, Attempt 2 retries and PASSES
    const outPassAfterRetry = path.join(tmpDir, "incomplete-retry-pass.json");
    let turnCount = 0;
    const progressEvents = [];
    const recoveredReport = await runAuditSuite({
      mode: "live",
      routerUrl,
      modelName: "gemini-3.5-flash-lite",
      questionsPath: q1DocPath,
      outFile: outPassAfterRetry,
      apiKey: secretKey,
      minIntervalMs: 0,
      retryIncomplete: 1,
      sleepImpl: async () => {},
      onProgress: (ev) => progressEvents.push(ev),
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(init.body);
        const toolMsgs = parsed.messages.filter((m) => m.role === "tool");
        if (toolMsgs.length === 0) {
          turnCount += 1;
          return makeSseResponse(parsed.model, {
            toolCalls: [{ id: `q1_t_${turnCount}`, name: "website_get_design_state", arguments: {} }],
            finishReason: "tool_calls",
          });
        }
        if (turnCount === 1) {
          return makePrematureEofSse(parsed.model, "Bounds 20 x 20 x 20 mm, partial header cut off");
        }
        const s = JSON.parse(toolMsgs[0].content).result.activePart.analysis;
        return makeSseResponse(parsed.model, {
          content: `Bounds ${s.sizeMm.x} x ${s.sizeMm.y} x ${s.sizeMm.z} mm; watertight=${s.watertightness.isWatertight}; volume=${s.volume.volumeCm3} cm3; wall=${s.wallThickness.minWallThicknessMm} mm; layerCount=${s.layerCount} at ${s.nominalSliceStepMm} mm.`,
          finishReason: "stop",
          usage: { prompt_tokens: 500, completion_tokens: 60, total_tokens: 560 },
        });
      },
    });

    assert.equal(recoveredReport.passedCount, 1);
    assert.equal(recoveredReport.incompleteCount, 0);
    assert.equal(recoveredReport.allPassed, true);
    const rPass = recoveredReport.results[0];
    assert.equal(rPass.status, "PASS");
    assert.equal(rPass.attempts.length, 2);
    assert.equal(rPass.attempts[0].status, "INCOMPLETE");
    assert.equal(rPass.attempts[0].streamEdges[1].sawDone, false);
    assert.equal(rPass.attempts[0].streamEdges[1].closeReason, "eof_without_done");
    assert.equal(rPass.attempts[0].streamEdges[1].lastChunkKind, "content_delta");
    assert.ok(rPass.attempts[0].streamEdges[1].totalBytes > 0);
    assert.equal(rPass.attempts[1].status, "PASS");
    assert.equal(rPass.attempts[1].streamEdges[1].sawDone, true);
    assert.equal(rPass.attempts[1].streamEdges[1].closeReason, "eof_after_done");
    assert.ok(progressEvents.some((e) => e.type === "retry_incomplete"));

    // 2. When all retries end prematurely => final INCOMPLETE (not FAIL), summary counts separately
    const outStillIncomplete = path.join(tmpDir, "still-incomplete.json");
    const incompleteReport = await runAuditSuite({
      mode: "live",
      routerUrl,
      modelName: "gemini-3.5-flash-lite",
      questionsPath: q1DocPath,
      outFile: outStillIncomplete,
      apiKey: secretKey,
      minIntervalMs: 0,
      retryIncomplete: 1,
      sleepImpl: async () => {},
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(init.body);
        const toolMsgs = parsed.messages.filter((m) => m.role === "tool");
        if (toolMsgs.length === 0) {
          return makeSseResponse(parsed.model, {
            toolCalls: [{ id: "q1_t_always", name: "website_get_design_state", arguments: {} }],
            finishReason: "tool_calls",
          });
        }
        return makePrematureEofSse(parsed.model, "LPBF-BORE heading cut off");
      },
    });

    assert.equal(incompleteReport.passedCount, 0);
    assert.equal(incompleteReport.failedCount, 0);
    assert.equal(incompleteReport.incompleteCount, 1);
    assert.equal(incompleteReport.allPassed, false);
    assert.equal(formatAuditSummary(incompleteReport), "Audit (live): 0 pass, 0 fail, 1 incomplete, 0 infra-error of 1");
    assert.equal(incompleteReport.results[0].status, "INCOMPLETE");
    assert.equal(incompleteReport.results[0].attempts.length, 2);
    assert.equal(incompleteReport.results[0].incomplete.sawDone, false);
    assert.equal(incompleteReport.results[0].incomplete.closeReason, "eof_without_done");
    assert.equal(incompleteReport.results[0].streamEdges.length, 2);
    assert.equal(JSON.stringify(incompleteReport.results[0].streamEdges).includes("LPBF-BORE"), false);

    // 3. export_audit_evidence produces sanitized .md and .json in temp dir without keys/headers
    const evidenceInPath = path.join(tmpDir, "sample-audit.json");
    const evidenceOutDir = path.join(tmpDir, "evidence-out");
    await writeFile(
      evidenceInPath,
      JSON.stringify({
        mode: "live",
        model: "gemini-3.5-flash-lite",
        routerHost: "generativelanguage.googleapis.com",
        executedAt: "2026-12-09T21:00:00.000Z",
        complete: true,
        allPassed: false,
        totalQuestions: 2,
        completedCount: 2,
        passedCount: 1,
        failedCount: 0,
        truncatedCount: 1,
        incompleteCount: 0,
        infraErrorCount: 0,
        tokenUsage: { promptTokens: 1000, completionTokens: 200, reasoningTokens: 40, totalTokens: 1200, reportedCalls: 2 },
        results: [
          {
            questionId: "Q1_active_analysis",
            status: "PASS",
            passed: true,
            durationMs: 1200,
            modelCallsRecorded: 2,
            modelCalls: [{ finishReason: "tool_calls" }, { finishReason: "stop" }],
            streamEdges: [{ sawDone: true, closeReason: "eof_after_done", totalBytes: 300, chunkCount: 2 }],
            toolsCalled: [{ name: "website_get_design_state", kind: "website", status: "ok" }],
            tokenUsage: { totalTokens: 600 },
            replyText: `Safe reply with accidental token ${secretKey} and extra trailing prose ${"x".repeat(200)}`,
          },
          {
            questionId: "Q4_sourced_rules",
            status: "TRUNCATED",
            passed: false,
            durationMs: 2400,
            modelCallsRecorded: 2,
            modelCalls: [{ finishReason: "tool_calls" }, { finishReason: "length" }],
            streamEdges: [{ sawDone: true, closeReason: "eof_after_done", totalBytes: 500, chunkCount: 4 }],
            toolsCalled: [{ name: "website_get_design_rules", kind: "website", status: "ok" }],
            tokenUsage: { totalTokens: 600 },
            truncation: { finishReason: "length", contentChars: 982, reason: "hit length limit" },
            replyText: "Truncated reply",
          },
        ],
      }),
      "utf8",
    );

    const exported = await exportAuditEvidence({
      inPath: evidenceInPath,
      outDir: evidenceOutDir,
      dateStr: "2026-12-09",
      maxReplyChars: 80,
    });
    const expJsonRaw = await readFile(exported.jsonPath, "utf8");
    const expMdRaw = await readFile(exported.mdPath, "utf8");
    const expObj = JSON.parse(expJsonRaw);

    assert.equal(expObj.model, "gemini-3.5-flash-lite");
    assert.equal(expObj.summary.truncatedCount, 1);
    assert.equal(expObj.tokenUsage.totalTokens, 1200);
    assert.ok(expObj.results[0].replyPreview.length <= 80);
    assert.doesNotMatch(expJsonRaw, new RegExp(secretKey));
    assert.doesNotMatch(expMdRaw, new RegExp(secretKey));
    assert.doesNotMatch(expJsonRaw, /\bAuthorization\b/i);
    assert.match(expMdRaw, /1 TRUNCATED, 0 INCOMPLETE/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 11: derivedNumbers rejects coincidental hidden ratios (e.g. 0.22 = 2/9) unless BOTH operands appear in reply text", () => {
  const toolResults = [{
    setupCents: 600,
    quantity: 2,
    heightRateCents: 9,
    volumeCostCents: 3218,
    trueVolumeCm3: 58.5,
  }];

  // 1. Neither 2 nor 9 appears in reply -> 0.22 (2/9) MUST be rejected as ungrounded
  const hiddenRatioFail = auditReply({
    question: { id: "P11_hidden_ratio", prompt: "Quote summary.", mustMatch: [] },
    replyText: "Total setup is $6.00 with an invented fee rate of $0.22/cm3.",
    toolResults,
  });
  assert.equal(hiddenRatioFail.passed, false);
  assert.equal(hiddenRatioFail.derivedNumbers.length, 0);
  assert.ok(hiddenRatioFail.ungroundedNumbers.some((u) => u.value === 0.22));

  // 2. Only ONE operand (9) appears in reply while 2 is absent -> 0.22 MUST still be rejected
  const oneOperandFail = auditReply({
    question: { id: "P11_one_operand", prompt: "Quote summary.", mustMatch: [] },
    replyText: "Height rate 9 cents with invented surcharge 0.22.",
    toolResults,
  });
  assert.equal(oneOperandFail.passed, false);
  assert.equal(oneOperandFail.derivedNumbers.length, 0);
  assert.ok(oneOperandFail.ungroundedNumbers.some((u) => u.value === 0.22));

  // 3. BOTH operands (32.18 and 58.5) appear explicitly in reply -> 0.55 (32.18 / 58.5) is accepted as derived
  const visibleOperandsPass = auditReply({
    question: { id: "P11_visible_operands", prompt: "Quote summary.", mustMatch: [] },
    replyText: "Volume cost $32.18 for 58.5 cm3 equals $0.55/cm3.",
    toolResults,
  });
  assert.equal(visibleOperandsPass.passed, true);
  assert.deepEqual(visibleOperandsPass.ungroundedNumbers, []);
  assert.deepEqual(
    visibleOperandsPass.derivedNumbers.map((d) => [d.value, d.op, d.operands]),
    [[0.55, "ratio", [32.18, 58.5]]],
  );

  // 4. Stale layerCount=100 on mounting_bracket_90x45x30 (expected 150) is caught by checkToolArgumentsGrounded
  const lBracket = analyzeStlGeometry(SYNTHETIC_STL_SAMPLES.mounting_bracket_90x45x30.payload, { unit: "mm", orientationId: "+Z_UP" });
  assert.equal(lBracket.layerCount, 150);
  assert.equal(lBracket.selectedOrientation.layerCount, 150);
  const staleLayerErrs = checkToolArgumentsGrounded({
    toolCalls: [{
      name: "website_evaluate_printability_quote",
      arguments: {
        sizeXmm: 90,
        sizeYmm: 45,
        sizeZmm: 30,
        volumeCm3: 58.5,
        volumeReliable: true,
        orientationId: "+Z_UP",
        layerCount: 100,
      },
    }],
    activePartAnalysis: lBracket,
  });
  assert.equal(staleLayerErrs.length, 1);
  assert.equal(staleLayerErrs[0].argument, "layerCount");
  assert.equal(staleLayerErrs[0].expected, 150);
  assert.match(staleLayerErrs[0].message, /ungrounded tool argument/);
});

test("Phase 11: --repeat stability suite measures per-question pass rate, failure categories, inter-run pacing, and 500 RPD quota warnings", async () => {
  const q3 = estimateRepeatQuota({ repeat: 3, totalQuestions: 8 });
  assert.equal(q3.estimatedCallsPerRun, 30);
  assert.equal(q3.estimatedTotalCalls, 90);
  assert.equal(q3.dailyQuotaLimit, 500);
  assert.equal(q3.quotaExceededWarning, false);

  const q18 = estimateRepeatQuota({ repeat: 18, totalQuestions: 8 });
  assert.equal(q18.estimatedTotalCalls, 540);
  assert.equal(q18.quotaExceededWarning, true);

  assert.deepEqual(
    classifyQuestionFailures({
      status: "FAIL",
      ungroundedNumbers: [{ raw: "0.22", value: 0.22 }],
      ungroundedToolArguments: [{ argument: "layerCount" }],
      citationErrors: ["Missing https://doi.org/..."],
      missingPatterns: ["DFAM-FFF-WALL-MIN"],
    }),
    ["ungrounded_number", "ungrounded_tool_argument", "missing_citation", "missing_pattern"],
  );

  const tmpDir = await mkdtemp(path.join(ROOT, "tests", ".tmp-audit-phase11-"));
  const fullQDoc = JSON.parse(await readFile(path.join(ROOT, "tests/audit/questions.json"), "utf8"));
  const twoQPath = path.join(tmpDir, "two-questions.json");
  await writeFile(
    twoQPath,
    JSON.stringify({ schemaVersion: 1, questions: fullQDoc.questions.slice(0, 2) }, null, 2),
    "utf8",
  );
  const outFile = path.join(tmpDir, "repeat-report.json");
  const secretKey = "sk-phase11-repeat-secret-never-log";
  const routerUrl = "https://mock-phase11-router.example.test/v1";

  const sleepCalls = [];
  const progressEvents = [];
  let q2RunCounter = 0;

  try {
    const repeatReport = await runRepeatedAuditSuite({
      repeat: 3,
      mode: "live",
      routerUrl,
      modelName: "gemini-3.5-flash-lite",
      questionsPath: twoQPath,
      outFile,
      apiKey: secretKey,
      minIntervalMs: 5000,
      maxAttempts: 2,
      sleepImpl: async (ms) => { sleepCalls.push(ms); },
      onProgress: (ev) => progressEvents.push(ev),
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(init.body);
        const userMsg = parsed.messages.find((m) => m.role === "user")?.content || "";
        const toolMsgs = parsed.messages.filter((m) => m.role === "tool");

        if (userMsg.includes("0.2 mm synthetic step")) {
          if (toolMsgs.length === 0) {
            return makeSseResponse(parsed.model, {
              toolCalls: [{ id: "p11_q1", name: "website_get_design_state", arguments: {} }],
              finishReason: "tool_calls",
              usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
            });
          }
          const a = JSON.parse(toolMsgs[0].content).result.activePart.analysis;
          return makeSseResponse(parsed.model, {
            content: `Bounds ${a.sizeMm.x} x ${a.sizeMm.y} x ${a.sizeMm.z} mm; watertight=${a.watertightness.isWatertight}; volume=${a.volume.volumeCm3} cm3; wall=${a.wallThickness.minWallThicknessMm} mm; layers=${a.layerCount} at ${a.nominalSliceStepMm} mm.`,
            finishReason: "stop",
            usage: { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340 },
          });
        }

        // Q2: fail run 2 with fabricated number 777, pass runs 1 & 3
        if (toolMsgs.length === 0) {
          q2RunCounter += 1;
          return makeSseResponse(parsed.model, {
            toolCalls: [{ id: `p11_q2_${q2RunCounter}`, name: "website_select_sample_stl", arguments: { sampleId: "mounting_bracket_90x45x30" } }],
            finishReason: "tool_calls",
            usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
          });
        }
        const a = JSON.parse(toolMsgs[0].content).result.activePart.analysis;
        const pz = a.orientations.find((o) => o.id === "+Z_UP");
        const mz = a.orientations.find((o) => o.id === "-Z_UP");
        const badExtra = q2RunCounter === 2 ? " plus invented 777 mm2" : "";
        return makeSseResponse(parsed.model, {
          content: `+Z_UP overhang=${pz.overhangAreaMm2} mm2, support=${pz.supportVolumeCm3} cm3; -Z_UP overhang=${mz.overhangAreaMm2} mm2, support=${mz.supportVolumeCm3} cm3${badExtra}.`,
          finishReason: "stop",
          usage: { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340 },
        });
      },
    });

    assert.equal(repeatReport.kind, "repeat_stability_audit");
    assert.equal(repeatReport.repeat, 3);
    assert.equal(repeatReport.completedRuns, 3);
    assert.equal(repeatReport.complete, true);
    assert.equal(repeatReport.fullPassRuns, 2);
    assert.equal(repeatReport.allRunsPassed, false);
    assert.equal(repeatReport.allPassed, false);
    assert.equal(repeatReport.totalQuestionPasses, 5);
    assert.equal(repeatReport.totalQuestionSlots, 6);

    // Quota plan emitted first, and inter-run pacing respected
    assert.equal(progressEvents[0].type, "quota_plan");
    assert.ok(sleepCalls.filter((ms) => ms === 5000).length >= 2, "Expected >= 2 inter-run 5000ms waits across 3 runs");

    const q1Stab = repeatReport.perQuestionStability.find((q) => q.questionId === "Q1_active_analysis");
    const q2Stab = repeatReport.perQuestionStability.find((q) => q.questionId === "Q2_lbracket_orientations");
    assert.equal(q1Stab.passCount, 3);
    assert.equal(q1Stab.passRate, 1);
    assert.deepEqual(q1Stab.failureCategoryCounts, {});
    assert.equal(q2Stab.passCount, 2);
    assert.equal(q2Stab.passRatePercent, "66.7%");
    assert.equal(q2Stab.statusCounts.FAIL, 1);
    assert.deepEqual(q2Stab.failureCategoryCounts, { ungrounded_number: 1 });

    const summary = formatRepeatAuditSummary(repeatReport);
    assert.match(summary, /Stability Audit \(live, repeat=3\): 2\/3 full-pass runs, 5\/6 question passes/);
    assert.match(summary, /Q2_lbracket_orientations: 2\/3 pass \(66\.7%\)/);
    assert.match(summary, /ungrounded_number=1/);

    const savedRaw = await readFile(outFile, "utf8");
    assert.doesNotMatch(savedRaw, new RegExp(secretKey));
    assert.doesNotMatch(savedRaw, /\bAuthorization\b/i);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Audit rule: reply contradicting data/dfam-design-rules.json sourceMatchStatus FAILS (including Q7)", async () => {
  const rulesDoc = JSON.parse(await readFile(path.join(ROOT, "data/dfam-design-rules.json"), "utf8"));
  const allRules = rulesDoc.rules;
  const verifiedRules = allRules.filter((r) => r.sourceMatchStatus === "found_in_source");

  const q7 = {
    id: "Q7_dual_workshop_compare",
    prompt: "Compare synthetic printability and quotes for mounting_bracket_90x45x30 (+Z_UP, 1 unit).",
    mustMatch: ["20.07", "46.88", "DFAM-FFF-WALL-MIN", "DFAM-LPBF-WALL-HYBRID"],
  };
  const q7ToolResults = [
    { totalPriceFormatted: "$20.07 (synthetic)", trueVolumeCm3: 58.5, minWallThicknessMm: 10 },
    { totalPriceFormatted: "$46.88 (synthetic)", trueVolumeCm3: 58.5, minWallThicknessMm: 10 },
  ];

  // Exact regression seen in scene3.mp4: 6 found_in_source LPBF rules falsely labeled not_retrieved
  const falseNotRetrievedReply = [
    "SYNTHETIC DEMO QUOTE: Synthetic Additive Workshop $20.07 (DFAM-FFF-WALL-MIN: Found in source; https://doi.org/10.3390/polym13040635).",
    "Synthetic Precision Workshop $46.88:",
    "- DFAM-LPBF-WALL-HYBRID: Found in source (https://doi.org/10.3390/ma14195753).",
    "- DFAM-LPBF-OVERHANG-40: Found in source (https://doi.org/10.3390/ma15196632).",
    "- DFAM-LPBF-CYL-MIN: not_retrieved",
    "- DFAM-LPBF-UNSUP-OVERHANG-LEN: not_retrieved",
    "- DFAM-LPBF-GAP-MIN: not_retrieved",
    "- DFAM-LPBF-BORE-UNSUP-MAX: not_retrieved",
    "- DFAM-LPBF-CHANNEL-MIN: not_retrieved",
    "- DFAM-LPBF-MOVING-CLEARANCE: not_retrieved",
    "- DFAM-SLA-ESCAPE-HOLE-UNVERIFIED: not_retrieved",
  ].join("\n");

  const badRes = auditReply({
    question: q7,
    replyText: falseNotRetrievedReply,
    toolResults: q7ToolResults,
    verifiedRules,
    allRules,
  });
  assert.equal(badRes.passed, false, "Falsely calling found_in_source LPBF rules not_retrieved MUST FAIL");
  assert.equal(badRes.ruleStatusContradictions.length, 6);
  assert.deepEqual(
    badRes.ruleStatusContradictions.map((c) => c.ruleId),
    [
      "DFAM-LPBF-CYL-MIN",
      "DFAM-LPBF-UNSUP-OVERHANG-LEN",
      "DFAM-LPBF-GAP-MIN",
      "DFAM-LPBF-BORE-UNSUP-MAX",
      "DFAM-LPBF-CHANNEL-MIN",
      "DFAM-LPBF-MOVING-CLEARANCE",
    ],
  );

  // Reverse contradiction: calling DFAM-SLA-ESCAPE-HOLE-UNVERIFIED "found in source" MUST ALSO FAIL
  const falseFoundRes = auditReply({
    question: { id: "Q5_unverified_rule", prompt: "SLA rule?", mustMatch: ["DFAM-SLA-ESCAPE-HOLE-UNVERIFIED"] },
    replyText: "- DFAM-SLA-ESCAPE-HOLE-UNVERIFIED: found in source.",
    toolResults: [],
    verifiedRules,
    allRules,
  });
  assert.equal(falseFoundRes.passed, false, "Falsely calling not_retrieved SLA rule found_in_source MUST FAIL");
  assert.equal(falseFoundRes.ruleStatusContradictions.length, 1);
  assert.equal(falseFoundRes.ruleStatusContradictions[0].ruleId, "DFAM-SLA-ESCAPE-HOLE-UNVERIFIED");

  // Clean truthful Q7 reply MUST PASS
  const cleanRes = auditReply({
    question: q7,
    replyText: [
      "SYNTHETIC DEMO QUOTE: Synthetic Additive Workshop $20.07 (DFAM-FFF-WALL-MIN: Found in source; https://doi.org/10.3390/polym13040635).",
      "Synthetic Precision Workshop $46.88:",
      "- DFAM-LPBF-WALL-HYBRID: Found in source (https://doi.org/10.3390/ma14195753).",
      "- DFAM-LPBF-OVERHANG-40: Found in source (https://doi.org/10.3390/ma15196632).",
      "- DFAM-SLA-ESCAPE-HOLE-UNVERIFIED: not_retrieved.",
    ].join("\n"),
    toolResults: q7ToolResults,
    verifiedRules,
    allRules,
  });
  assert.equal(cleanRes.passed, true);
  assert.deepEqual(cleanRes.ruleStatusContradictions, []);
});
