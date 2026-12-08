// End-to-end Phase 1 cross-origin verification using the unmodified copied runtime,
// two real serve_site.mjs HTTP servers on distinct loopback hostnames, a real MessageChannel
// bridge harness, and a local OpenAI-compatible SSE stub router (no external API key needed).
// Run: node --test "tests/*.test.mjs"
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import path from "node:path";
import test, { after, before } from "node:test";
import { StubDocument } from "../sites/design-studio/tests/stub_document.mjs";
import { StubElement } from "../sites/design-studio/tests/stub_element.mjs";
import { StubOption } from "../sites/design-studio/tests/stub_option.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const BUILD_SCRIPT = path.join(ROOT, "vendor/agentic-web/skills/agentify-website/scripts/build_network.mjs");
const SERVE_SCRIPT = path.join(ROOT, "vendor/agentic-web/skills/agentify-website/scripts/serve_site.mjs");

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForServer(child) {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Server startup timeout. Output: ${output}`)), 10000);
    const onData = (chunk) => {
      output += chunk.toString();
      if (/http:\/\//.test(output)) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with code ${code}: ${output}`));
    });
  });
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) {
    return;
  }
  child.kill();
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 2000);
    child.once("exit", () => { clearTimeout(t); resolve(); });
  });
}

function sendSse(res, model, { content = "", toolCalls = [] } = {}) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Access-Control-Allow-Origin": "*",
  });
  const firstDelta = {};
  if (content) {
    firstDelta.content = content;
  }
  if (toolCalls.length) {
    firstDelta.tool_calls = toolCalls.map((tc, index) => ({
      index,
      id: tc.id,
      type: "function",
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
    }));
  }
  res.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: firstDelta, finish_reason: null }] })}\n\n`);
  const finishReason = toolCalls.length ? "tool_calls" : "stop";
  res.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

/**
 * Create an in-process MessageChannel bridge responder that simulates the hidden iframe
 * loading <origin>/bridge/action-bridge.html and running bridge-actions.js on its own origin.
 */
function installBridgeWindowHarness(callerOrigin) {
  const listeners = new Set();
  const originalWindow = globalThis.window;
  const originalLocation = globalThis.location;

  globalThis.location = new URL(`${callerOrigin}/`);
  globalThis.window = {
    addEventListener(type, fn) {
      if (type === "message") listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "message") listeners.delete(fn);
    },
  };

  function dispatchMessage(event) {
    for (const fn of [...listeners]) {
      fn(event);
    }
  }

  function mountBridgeFrame(frame) {
    const bridgeUrl = new URL(frame.src);
    let allowed = [];
    let connected = false;

    const frameWindow = {
      postMessage(data, _targetOrigin, ports = []) {
        if (connected || data?.protocol !== "nsdeploy-actions-v1" || data?.type !== "connect" || !ports[0]) {
          return;
        }
        connected = true;
        const port = ports[0];
        port.onmessage = async ({ data: req }) => {
          const id = req?.id;
          try {
            if (req.type === "catalog") {
              port.postMessage({
                id,
                ok: true,
                value: allowed.map(({ name, description, inputSchema, outputSchema, effect, availability }) => ({
                  name, description, inputSchema, outputSchema, effect, availability,
                })),
              });
              return;
            }
            if (req.type === "execute") {
              const entry = allowed.find((item) => item.name === req.name);
              if (!entry) throw new Error("Action is not exposed to this caller.");
              const value = await entry.execute(req.args, { requestId: req.requestId, callerOrigin });
              port.postMessage({ id, ok: true, value });
              return;
            }
            throw new Error("Unsupported bridge message.");
          } catch (err) {
            port.postMessage({ id, ok: false, error: err.message });
          }
        };
        port.start();
      },
    };

    // Must be set synchronously before ActionBridgeClient reads this.frame.contentWindow
    frame.contentWindow = frameWindow;

    void (async () => {
      const bridgeDirUrl = new URL("./", bridgeUrl).href;
      const manifestResp = await fetch(`${bridgeDirUrl}agent-manifest.json`);
      const manifest = await manifestResp.json();
      const modulePath = manifest.actions?.module;

      const definitions = [];
      if (modulePath) {
        const modUrl = new URL(modulePath, bridgeDirUrl).href;
        const modResp = await fetch(modUrl);
        assert.equal(modResp.status, 200);
        const localModulePath = frame._resolveLocalBridgeModule(modulePath, bridgeUrl.origin);
        const mod = await import(`${new URL(`file:///${localModulePath.replace(/\\/g, "/")}`).href}?t=${Date.now()}`);
        await mod.registerActions({ register: (d) => definitions.push(d) });
      }

      allowed = definitions.filter((def) => {
        const avail = def.availability || "local-only";
        const origins = def.callerOrigins || [];
        return avail !== "local-only" && (origins.includes(callerOrigin) || origins.includes("*"));
      });

      if (!connected && !frame.removed) {
        dispatchMessage({
          source: frameWindow,
          origin: bridgeUrl.origin,
          data: { protocol: "nsdeploy-actions-v1", type: "ready" },
        });
      }
    })();
  }

  return {
    mountBridgeFrame,
    restore() {
      globalThis.window = originalWindow;
      globalThis.location = originalLocation;
    },
  };
}

let tmpRoot;
let portA;
let portB;
let portBadPeer;
let portLlm;
let dirA;
let dirB;
let dirBadPeer;
let logB;
let procA;
let procB;
let procBadPeer;
let llmServer;
let llmRequests = [];
let llmMode = "printable";

before(async () => {
  await mkdir(path.join(ROOT, "tests"), { recursive: true });
  tmpRoot = await mkdtemp(path.join(ROOT, "tests", ".tmp-phase1-"));
  portA = await findFreePort();
  portB = await findFreePort();
  portBadPeer = await findFreePort();
  portLlm = await findFreePort();

  dirA = path.join(tmpRoot, "design-studio");
  dirB = path.join(tmpRoot, "print-workshop");
  dirBadPeer = path.join(tmpRoot, "bad-peer");
  logB = path.join(tmpRoot, "workshop-requests.jsonl");

  await cp(path.join(ROOT, "sites/design-studio"), dirA, { recursive: true });
  await cp(path.join(ROOT, "sites/print-workshop"), dirB, { recursive: true });

  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://localhost:${portB}`;

  // Retarget ephemeral ports in temp copies only, then rebuild networks with official script
  for (const rel of ["agent-manifest.json", "design_studio_assistant.hocon", "index.html"]) {
    const file = path.join(dirA, rel);
    const content = (await readFile(file, "utf8"))
      .replaceAll("http://localhost:8081", originB)
      .replaceAll("http://127.0.0.1:8080", originA);
    await writeFile(file, content, "utf8");
  }
  for (const rel of ["js/workshop-rules.js", "bridge/bridge-actions.js", "tests/agentified.test.mjs"]) {
    const file = path.join(dirB, rel);
    const content = (await readFile(file, "utf8"))
      .replaceAll("http://localhost:8081", originB)
      .replaceAll("http://127.0.0.1:8080", originA);
    await writeFile(file, content, "utf8");
  }

  // Create an invalid peer site for spec §6 invalid-network check
  await mkdir(dirBadPeer, { recursive: true });
  await writeFile(path.join(dirBadPeer, "agent-manifest.json"), JSON.stringify({
    networks: [{ name: "broken_net", front_man: "missing_agent", hocon: "./broken_net.network.json" }],
    llm_router: { base_url: "https://api.otari.ai/api/v1", mock: false, byok_router: "https://api.otari.ai/api/v1" },
    allowed_peers: [],
    peer_policy: { mode: "closed" },
  }), "utf8");
  await writeFile(path.join(dirBadPeer, "broken_net.network.json"), JSON.stringify({
    metadata: { description: "Broken" },
    tools: [{ name: "other_agent", instructions: "Hello", tools: ["nonexistent_subagent"] }],
  }), "utf8");

  // Rebuild both temp networks
  for (const [hocon, manifest] of [
    [path.join(dirB, "print_workshop_assistant.hocon"), path.join(dirB, "agent-manifest.json")],
    [path.join(dirA, "design_studio_assistant.hocon"), path.join(dirA, "agent-manifest.json")],
  ]) {
    await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [BUILD_SCRIPT, hocon, "--manifest", manifest], { cwd: ROOT });
      let err = "";
      p.stderr.on("data", (d) => { err += d.toString(); });
      p.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`build failed: ${err}`))));
    });
  }

  // Start local OpenAI-compatible SSE stub router
  llmServer = http.createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    llmRequests.push({
      url: req.url,
      authorization: req.headers.authorization || null,
      model: body.model,
      toolNames: (body.tools || []).map((t) => t.function.name),
      messages: body.messages,
    });

    const toolNames = new Set((body.tools || []).map((t) => t.function.name));
    const toolMsgs = body.messages.filter((m) => m.role === "tool");

    // Detect whether this LLM call is running inside Design Studio (caller) or Print Workshop (peer)
    const isCaller = toolNames.has("print_workshop_assistant");
    if (isCaller) {
      if (llmMode === "decline" && toolMsgs.length === 0) {
        return sendSse(res, body.model, {
          toolCalls: [{
            id: "call_partner_1",
            name: "print_workshop_assistant",
            arguments: { request: "Check 90x45x30 mm printability and synthetic quote for qty 2." },
          }],
        });
      }
      if (llmMode === "decline" && toolMsgs.length > 0) {
        return sendSse(res, body.model, {
          content: `Partner check cancelled: ${toolMsgs[0].content}`,
        });
      }
      if (llmMode === "budget" && toolMsgs.length === 0) {
        // Propose two calls to the same partner in one turn to test maxCallsPerPeer=1
        return sendSse(res, body.model, {
          toolCalls: [
            { id: "call_p1", name: "print_workshop_assistant", arguments: { request: "First check 20x20x20 mm." } },
            { id: "call_p2", name: "print_workshop_assistant", arguments: { request: "Second check 30x30x30 mm." } },
          ],
        });
      }
      if (llmMode === "budget" && toolMsgs.length > 0) {
        return sendSse(res, body.model, {
          content: toolMsgs.map((m) => m.content).join(" | "),
        });
      }
      if (toolMsgs.length === 0) {
        return sendSse(res, body.model, {
          toolCalls: [{
            id: "call_read_design",
            name: "website_get_design_state",
            arguments: {},
          }],
        });
      }
      if (toolMsgs.length === 1) {
        const state = JSON.parse(toolMsgs[0].content).result;
        const s = state.activePart.boundingBox.sizeMm;
        return sendSse(res, body.model, {
          toolCalls: [{
            id: "call_partner",
            name: "print_workshop_assistant",
            arguments: {
              request: `Check ${s.x}x${s.y}x${s.z} mm in synthetic_polymer_standard qty 2.`,
            },
          }],
        });
      }
      const partnerReply = JSON.parse(toolMsgs[1].content);
      return sendSse(res, body.model, {
        content: `Synthetic Additive Workshop result: ${partnerReply.text}`,
      });
    }

    // Peer workshop agent execution (runs in caller's browser, uses bridge tools only)
    if (toolMsgs.length === 0) {
      const dims = llmMode === "oversized"
        ? { sizeXmm: 320, sizeYmm: 80, sizeZmm: 60, materialId: "synthetic_polymer_standard", quantity: 1 }
        : { sizeXmm: 90, sizeYmm: 45, sizeZmm: 30, materialId: "synthetic_polymer_standard", quantity: 2 };
      return sendSse(res, body.model, {
        toolCalls: [{
          id: "call_ws_eval",
          name: "website_evaluate_printability_quote",
          arguments: dims,
        }],
      });
    }
    const evalReceipt = JSON.parse(toolMsgs[0].content).result;
    if (evalReceipt.printable) {
      return sendSse(res, body.model, {
        content: `Printable=true; total=${evalReceipt.syntheticQuote.totalPriceFormatted}; label=${evalReceipt.syntheticQuote.quoteLabel}`,
      });
    }
    return sendSse(res, body.model, {
      content: `Printable=false; quote=null; issues=${evalReceipt.issues.join("; ")}`,
    });
  });

  await new Promise((resolve) => llmServer.listen(portLlm, "127.0.0.1", resolve));

  procA = spawn(process.execPath, [SERVE_SCRIPT, dirA, "--port", String(portA), "--open-as", "127.0.0.1"], { cwd: ROOT });
  procB = spawn(process.execPath, [SERVE_SCRIPT, dirB, "--port", String(portB), "--open-as", "localhost", "--log", logB], { cwd: ROOT });
  procBadPeer = spawn(process.execPath, [SERVE_SCRIPT, dirBadPeer, "--port", String(portBadPeer), "--open-as", "127.0.0.1"], { cwd: ROOT });

  await Promise.all([waitForServer(procA), waitForServer(procB), waitForServer(procBadPeer)]);

  // Map http://<originA>/... ES module imports to temp dirA so Node's loadActionModule works
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const prefix = `http://127.0.0.1:${portA}/`;
      if (specifier.startsWith(prefix)) {
        const rel = specifier.slice(prefix.length);
        const fileUrl = new URL(`file:///${path.join(dirA, rel).replace(/\\/g, "/")}`).href;
        return nextResolve(fileUrl, context);
      }
      return nextResolve(specifier, context);
    },
  });
});

after(async () => {
  await Promise.all([stopProcess(procA), stopProcess(procB), stopProcess(procBadPeer)]);
  if (llmServer) {
    await new Promise((resolve) => llmServer.close(resolve));
  }
  if (tmpRoot) {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

async function setupEngine(originA) {
  const html = await readFile(path.join(dirA, "index.html"), "utf8");
  const doc = StubDocument.fromHtml(html, `${originA}/`);
  const harness = installBridgeWindowHarness(originA);

  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = origCreateElement(tag);
    if (tag === "iframe") {
      el.remove = () => { el.removed = true; };
      el._resolveLocalBridgeModule = (modRel, bridgeOrigin) => {
        if (bridgeOrigin === `http://localhost:${portB}`) {
          return path.resolve(dirB, "bridge", modRel);
        }
        return path.resolve(dirA, "bridge", modRel);
      };
    }
    return el;
  };
  doc.body.append = (...nodes) => {
    for (const node of nodes) {
      doc.body.children.push(node);
      if (node instanceof StubElement && node.tag === "iframe" && node.src) {
        harness.mountBridgeFrame(node);
      }
    }
  };

  globalThis.document = doc;
  globalThis.Option = StubOption;

  const { Engine } = await import(`../sites/design-studio/runtime/engine.js?t=${Date.now()}`);
  const engine = new Engine({
    originUrl: originA,
    byokKey: "test-byok-secret-never-leaks",
    routerOverride: `http://127.0.0.1:${portLlm}/v1`,
  });
  return { engine, harness };
}

test("consent gate fires before any HTTP contact and decline leaves workshop server untouched", async () => {
  const originA = `http://127.0.0.1:${portA}`;
  const { engine, harness } = await setupEngine(originA);
  try {
    await engine.loadTop();
    llmMode = "decline";
    llmRequests = [];

    const consentEvents = [];
    let workshopLogAtConsent = null;
    engine.onConsent = async (info) => {
      consentEvents.push(info);
      try {
        workshopLogAtConsent = await readFile(logB, "utf8");
      } catch {
        workshopLogAtConsent = "";
      }
      return "decline";
    };

    const result = await engine.runTurn("Check printability at the workshop");
    assert.equal(consentEvents.length, 1);
    assert.equal(consentEvents[0].peerLabel, "Synthetic Additive Workshop");
    assert.equal(consentEvents[0].peerOrigin, `localhost:${portB}`);
    assert.ok(consentEvents[0].requestText.length <= 140);
    assert.equal(workshopLogAtConsent, "", "No HTTP request may reach partner before consent decision.");

    let workshopLogAfterDecline = "";
    try {
      workshopLogAfterDecline = await readFile(logB, "utf8");
    } catch {
      workshopLogAfterDecline = "";
    }
    assert.equal(workshopLogAfterDecline, "", "Declining consent must send zero requests to partner.");
    assert.match(result.text, /The user declined to contact localhost:/);
  } finally {
    harness.restore();
  }
});

test("allowed cross-origin peer runs locally via bridge with CORS, zero key leak, zero sly_data leak, and deterministic responses", async () => {
  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://localhost:${portB}`;
  const { engine, harness } = await setupEngine(originA);
  try {
    // Verify CORS headers on public artifacts served by serve_site.mjs
    for (const p of [
      "/agent-manifest.json",
      "/print_workshop_assistant.network.json",
      "/links.json",
      "/agent-mcp.json",
      "/.well-known/nsdeploy.json",
      "/.well-known/nsdeploy-agent.json",
    ]) {
      const resp = await fetch(`${originB}${p}`, { headers: { Origin: originA } });
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get("access-control-allow-origin"), "*");
    }

    await engine.loadTop();
    // Switch active sample on Design Studio to mounting_bracket_90x45x30 before turn
    const { App } = await import(`${new URL(`file:///${path.join(dirA, "script.js").replace(/\\/g, "/")}`).href}`);
    App.page.selectSample("mounting_bracket_90x45x30");

    llmMode = "printable";
    llmRequests = [];
    engine.onConsent = async () => "allow";

    const resPrintable = await engine.runTurn("Is this bracket printable and what is the synthetic quote for 2?", {
      slyData: { secret_visitor_token: "must-never-reach-peer" },
    });
    assert.match(resPrintable.text, /Printable=true/);
    // 90*45*30/1000 = 121.5 cm3; 600 + ceil(121.5 * 18 = 2187) = 2787 cents; * 2 = 5574 cents ($55.74)
    assert.match(resPrintable.text, /\$55\.74 \(synthetic\)/);
    assert.match(resPrintable.text, /SYNTHETIC DEMO QUOTE/);

    // Switch to oversized beam (320x80x60 mm) and verify deterministic non-printable response
    App.page.selectSample("oversized_beam_320x80x60");
    llmMode = "oversized";
    const resOversized = await engine.runTurn("Check if the oversized beam fits the workshop envelope.");
    assert.match(resOversized.text, /Printable=false/);
    assert.match(resOversized.text, /quote=null/);
    assert.match(resOversized.text, /exceeds the synthetic envelope limit of 250 mm/);

    // Verify BYOK key was sent ONLY to LLM router, NEVER to workshop HTTP server
    assert.ok(llmRequests.length >= 4);
    for (const req of llmRequests) {
      assert.equal(req.authorization, "Bearer test-byok-secret-never-leaks");
    }
    const logLines = (await readFile(logB, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(logLines.length >= 4);
    for (const entry of logLines) {
      assert.equal(entry.authorization, false, `BYOK Authorization header leaked to ${entry.path}`);
    }

    // Verify private sly_data was redacted / absent in remote_call trace event
    const remoteEvents = engine.trace.events.filter((e) => e.kind === "remote_call" && e.phase === "start");
    assert.equal(remoteEvents.length, 2);
    for (const ev of remoteEvents) {
      assert.deepEqual(ev.requestPayload.sly_data, {});
    }

    // Verify workshop peer ran on caller's model (alibaba/qwen3.8-flash)
    const peerLlmCall = llmRequests.find((r) => r.toolNames.includes("website_evaluate_printability_quote"));
    assert.ok(peerLlmCall);
    assert.equal(peerLlmCall.model, "alibaba/qwen3.8-flash");
  } finally {
    harness.restore();
  }
});

test("bridge enforces callerOrigins and rejects unauthorized callers", async () => {
  const { ActionRegistry } = await import("../sites/print-workshop/runtime/actions.js");
  const { registerActions } = await import(`${new URL(`file:///${path.join(dirB, "bridge/bridge-actions.js").replace(/\\/g, "/")}`).href}`);
  const registry = new ActionRegistry();
  await registerActions({
    register: (def) => registry.register({ base: `http://localhost:${portB}`, network: "print_workshop_assistant" }, def),
  });
  const evilAllowed = [...registry.entries.values()].filter(
    (e) => e.availability !== "local-only" && (e.callerOrigins.includes("https://evil.example") || e.callerOrigins.includes("*")),
  );
  assert.equal(evilAllowed.length, 0);
});

test("spec section 6 fail-closed checks: invalid network, cycle, budget limit, and denied origin", async () => {
  const originA = `http://127.0.0.1:${portA}`;
  const { engine, harness } = await setupEngine(originA);
  try {
    await engine.loadTop();
    engine.onConsent = async () => "allow";

    // 1. Denied origin not in allowed_peers
    await assert.rejects(
      engine.resolveRemote(`http://127.0.0.1:${portBadPeer}/broken_net`, [`${originA}::design_studio_assistant`], null),
      /is not in design_studio_assistant's allowed_peers/,
    );

    // 2. Invalid peer network fails validation when origin is allowed
    engine.runtimeAllowedPeers.add(`http://127.0.0.1:${portBadPeer}`);
    await assert.rejects(
      engine.resolveRemote(`http://127.0.0.1:${portBadPeer}/broken_net`, [`${originA}::design_studio_assistant`], null),
      /failed validation/,
    );

    // 3. Composition cycle detection
    await assert.rejects(
      engine.resolveRemote(
        `http://localhost:${portB}/print_workshop_assistant`,
        [`http://localhost:${portB}::print_workshop_assistant`],
        null,
      ),
      (err) => err.code === "COMPOSITION_CYCLE",
    );

    // 4. Over-budget second call to the same peer in one turn is skipped
    llmMode = "budget";
    const budgetRes = await engine.runTurn("Run two workshop calls in one turn");
    assert.match(budgetRes.text, /Skipped Synthetic Additive Workshop:/);
  } finally {
    harness.restore();
  }
});
