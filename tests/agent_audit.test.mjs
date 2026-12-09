import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  auditReply,
  buildAuditReport,
  computeBackoffDelayMs,
  createResilientLlmFetch,
  extractNumericClaims,
  formatAuditSummary,
  loadOptionalEnvFile,
  parseRetryAfterMs,
  runAuditSuite,
} from "../scripts/audit_agent_behavior.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function makeSseResponse(model, { content = "", toolCalls = [], status = 200, headers = {} } = {}) {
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
  const sseText =
    `data: ${JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length ? "tool_calls" : "stop" }] })}\n\n`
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
