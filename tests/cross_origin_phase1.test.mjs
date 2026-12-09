// End-to-end Phase 2 cross-origin verification using the unmodified copied runtime,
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
const CHECK_PARTNER_SCRIPT = path.join(ROOT, "vendor/agentic-web/skills/agentify-website/scripts/check_partner.mjs");

async function findFreePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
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
let portC;
let portBadPeer;
let portLlm;
let dirA;
let dirB;
let dirC;
let dirBadPeer;
let logB;
let logC;
let procA;
let procB;
let procC;
let procBadPeer;
let llmServer;
let llmRequests = [];
let llmMode = "printable";
let activeBridgeArgs = null;

before(async () => {
  await mkdir(path.join(ROOT, "tests"), { recursive: true });
  tmpRoot = await mkdtemp(path.join(ROOT, "tests", ".tmp-phase2-"));
  portA = await findFreePort("127.0.0.1");
  portB = await findFreePort("127.0.0.1");
  portC = await findFreePort("::1");
  portBadPeer = await findFreePort("127.0.0.1");
  portLlm = await findFreePort("127.0.0.1");

  dirA = path.join(tmpRoot, "design-studio");
  dirB = path.join(tmpRoot, "print-workshop");
  dirC = path.join(tmpRoot, "precision-workshop");
  dirBadPeer = path.join(tmpRoot, "bad-peer");
  logB = path.join(tmpRoot, "workshop-b-requests.jsonl");
  logC = path.join(tmpRoot, "workshop-c-requests.jsonl");

  await cp(path.join(ROOT, "sites/design-studio"), dirA, { recursive: true });
  await cp(path.join(ROOT, "sites/print-workshop"), dirB, { recursive: true });
  await cp(path.join(ROOT, "sites/precision-workshop"), dirC, { recursive: true });

  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://localhost:${portB}`;
  const originC = `http://[::1]:${portC}`;

  for (const rel of ["agent-manifest.json", "design_studio_assistant.hocon", "index.html", "partner-workshops.json"]) {
    const file = path.join(dirA, rel);
    const content = (await readFile(file, "utf8"))
      .replaceAll("http://localhost:8081", originB)
      .replaceAll("http://[::1]:8083", originC)
      .replaceAll("http://127.0.0.1:8080", originA);
    await writeFile(file, content, "utf8");
  }
  for (const rel of ["workshop-config.json", "bridge/bridge-actions.js", "tests/agentified.test.mjs"]) {
    const fileB = path.join(dirB, rel);
    await writeFile(
      fileB,
      (await readFile(fileB, "utf8")).replaceAll("http://localhost:8081", originB).replaceAll("http://127.0.0.1:8080", originA),
      "utf8",
    );
    const fileC = path.join(dirC, rel);
    await writeFile(
      fileC,
      (await readFile(fileC, "utf8")).replaceAll("http://[::1]:8083", originC).replaceAll("http://127.0.0.1:8080", originA),
      "utf8",
    );
  }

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

  for (const [hocon, manifest] of [
    [path.join(dirB, "print_workshop_assistant.hocon"), path.join(dirB, "agent-manifest.json")],
    [path.join(dirC, "precision_workshop_assistant.hocon"), path.join(dirC, "agent-manifest.json")],
    [path.join(dirA, "design_studio_assistant.hocon"), path.join(dirA, "agent-manifest.json")],
  ]) {
    await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [BUILD_SCRIPT, hocon, "--manifest", manifest], { cwd: ROOT });
      let err = "";
      p.stderr.on("data", (d) => { err += d.toString(); });
      p.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`build failed: ${err}`))));
    });
  }

  llmServer = http.createServer(async (req, res) => {
    try {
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
      const textOf = (raw) => {
        try {
          const parsed = JSON.parse(raw);
          return parsed.text ?? raw;
        } catch {
          return raw;
        }
      };

      const isCaller = toolNames.has("print_workshop_assistant");
      if (isCaller) {
        if (llmMode === "decline" && toolMsgs.length === 0) {
          return sendSse(res, body.model, {
            toolCalls: [{
              id: "call_partner_1",
              name: "print_workshop_assistant",
              arguments: { request: "Quote 90x45x30 mm, 58.5 cm3, reliable=true, +Z_UP, overhang 0, qty 2." },
            }],
          });
        }
        if (llmMode === "decline" && toolMsgs.length > 0) {
          return sendSse(res, body.model, {
            content: `Partner check cancelled: ${toolMsgs[0].content}`,
          });
        }
        if (llmMode === "budget" && toolMsgs.length === 0) {
          return sendSse(res, body.model, {
            toolCalls: [
              { id: "call_p1", name: "print_workshop_assistant", arguments: { request: "First check 20x20x20 mm, 8 cm3." } },
              { id: "call_p2", name: "print_workshop_assistant", arguments: { request: "Second check 30x30x30 mm, 27 cm3." } },
            ],
          });
        }
        if (llmMode === "budget" && toolMsgs.length > 0) {
          return sendSse(res, body.model, {
            content: toolMsgs.map((m) => m.content).join(" | "),
          });
        }
        if (llmMode === "compare") {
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
            const a = state.activePart.analysis;
            const sel = a.selectedOrientation;
            const vol = a.volume;
            const reqCommon = `${sel.id} ${sel.orientedSizeMm.x}x${sel.orientedSizeMm.y}x${sel.orientedSizeMm.z}mm, vol=${vol.volumeCm3}cm3 wall=${a.wallThickness.minWallThicknessMm}mm ovh=${sel.overhangAreaMm2}mm2 qty=1`;
            assert.ok(reqCommon.length <= 140);
            return sendSse(res, body.model, {
              toolCalls: [
                { id: "call_w1", name: "print_workshop_assistant", arguments: { request: reqCommon } },
                { id: "call_w2", name: "precision_workshop_assistant", arguments: { request: reqCommon } },
              ],
            });
          }
          return sendSse(res, body.model, {
            content: `Workshop1=${textOf(toolMsgs[1].content)} || Workshop2=${textOf(toolMsgs[2].content)}`,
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
          const a = state.activePart.analysis;
          const sel = a.selectedOrientation;
          const vol = a.volume;
          activeBridgeArgs = {
            sizeXmm: sel.orientedSizeMm.x,
            sizeYmm: sel.orientedSizeMm.y,
            sizeZmm: sel.orientedSizeMm.z,
            volumeCm3: vol.volumeReliable ? vol.volumeCm3 : 0,
            volumeReliable: vol.volumeReliable,
            orientationId: sel.id,
            overhangAreaMm2: sel.overhangAreaMm2,
            materialId: "synthetic_polymer_standard",
            quantity: llmMode === "minusZ" || llmMode === "printable" ? 2 : 1,
          };
          const reqText = `${sel.id} ${sel.orientedSizeMm.x}x${sel.orientedSizeMm.y}x${sel.orientedSizeMm.z}mm, vol=${activeBridgeArgs.volumeCm3}cm3 reliable=${vol.volumeReliable} ovh=${sel.overhangAreaMm2}mm2 qty=${activeBridgeArgs.quantity}`;
          assert.ok(reqText.length <= 140, `Partner request exceeded 140 chars: ${reqText.length}`);
          return sendSse(res, body.model, {
            toolCalls: [{
              id: "call_partner",
              name: "print_workshop_assistant",
              arguments: { request: reqText },
            }],
          });
        }
        const partnerReply = JSON.parse(toolMsgs[1].content);
        return sendSse(res, body.model, {
          content: `Synthetic Additive Workshop result: ${partnerReply.text}`,
        });
      }

      // Peer workshop agent execution (runs in caller's browser, uses bridge tools only)
      const evalArgs = activeBridgeArgs || (() => {
        const isPrecision = body.messages.some((m) => /Precision Workshop/i.test(String(m.content || "")));
        return {
          sizeXmm: 90,
          sizeYmm: 45,
          sizeZmm: 30,
          volumeCm3: 58.5,
          volumeReliable: true,
          orientationId: "+Z_UP",
          overhangAreaMm2: 0,
          minWallThicknessMm: 10,
          materialId: isPrecision ? "synthetic_fine_polymer_hf" : "synthetic_polymer_standard",
          quantity: 1,
        };
      })();
      if (llmMode === "compare") {
        const isPrecision = body.messages.some((m) => /Precision Workshop/i.test(String(m.content || "")));
        evalArgs.materialId = isPrecision ? "synthetic_fine_polymer_hf" : "synthetic_polymer_standard";
      }
      if (toolMsgs.length === 0) {
        return sendSse(res, body.model, {
          toolCalls: [{
            id: "call_ws_eval",
            name: "website_evaluate_printability_quote",
            arguments: evalArgs,
          }],
        });
      }
      const evalReceipt = JSON.parse(toolMsgs[0].content).result;
      if (evalReceipt.printable) {
        const ruleId = evalReceipt.designRuleChecks?.minWallRule?.ruleId || "";
        return sendSse(res, body.model, {
          content: `Printable=true; orient=${evalReceipt.orientationId}; trueVol=${evalReceipt.trueVolumeCm3}; wallRule=${ruleId}; total=${evalReceipt.syntheticQuote.totalPriceFormatted}; label=${evalReceipt.syntheticQuote.quoteLabel}`,
        });
      }
      return sendSse(res, body.model, {
        content: `Printable=false; quote=null; issues=${evalReceipt.issues.join("; ")}`,
      });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(String(err?.stack || err));
      }
    }
  });

  await new Promise((resolve) => llmServer.listen(portLlm, "127.0.0.1", resolve));

  procA = spawn(process.execPath, [SERVE_SCRIPT, dirA, "--port", String(portA), "--open-as", "127.0.0.1"], { cwd: ROOT });
  procB = spawn(process.execPath, [SERVE_SCRIPT, dirB, "--port", String(portB), "--open-as", "localhost", "--log", logB], { cwd: ROOT });
  procC = spawn(process.execPath, [SERVE_SCRIPT, dirC, "--host", "::1", "--port", String(portC), "--open-as", "::1", "--log", logC], { cwd: ROOT });
  procBadPeer = spawn(process.execPath, [SERVE_SCRIPT, dirBadPeer, "--port", String(portBadPeer), "--open-as", "127.0.0.1"], { cwd: ROOT });

  await Promise.all([waitForServer(procA), waitForServer(procB), waitForServer(procC), waitForServer(procBadPeer)]);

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
  await Promise.all([stopProcess(procA), stopProcess(procB), stopProcess(procC), stopProcess(procBadPeer)]);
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
        if (bridgeOrigin === `http://[::1]:${portC}`) {
          return path.resolve(dirC, "bridge", modRel);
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

test("allowed cross-origin peer computes deterministic true-volume and orientation quotes with zero key or sly_data leak", async () => {
  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://localhost:${portB}`;
  const { engine, harness } = await setupEngine(originA);
  try {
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
    const { App } = await import(`${new URL(`file:///${path.join(dirA, "script.js").replace(/\\/g, "/")}`).href}`);

    // 1. Printable watertight L-bracket in +Z_UP (58.5 cm3, qty 2 -> 2007 * 2 = $40.14)
    App.page.selectSample("mounting_bracket_90x45x30");
    llmMode = "printable";
    llmRequests = [];
    engine.onConsent = async () => "allow";

    const resPlusZ = await engine.runTurn("Quote this L-bracket in +Z_UP for qty 2", {
      slyData: { secret_visitor_token: "must-never-reach-peer" },
    });
    assert.match(resPlusZ.text, /Printable=true/);
    assert.match(resPlusZ.text, /orient=\+Z_UP/);
    assert.match(resPlusZ.text, /trueVol=58\.5/);
    assert.match(resPlusZ.text, /\$40\.14 \(synthetic\)/);
    assert.match(resPlusZ.text, /SYNTHETIC DEMO QUOTE/);

    // 2. Same L-bracket rotated to -Z_UP (3150 mm2 overhang, qty 2 -> 2196 * 2 = $43.92)
    App.page.setInspectionOptions({ orientationId: "-Z_UP" });
    llmMode = "minusZ";
    const resMinusZ = await engine.runTurn("Quote this L-bracket in -Z_UP for qty 2");
    assert.match(resMinusZ.text, /Printable=true/);
    assert.match(resMinusZ.text, /orient=-Z_UP/);
    assert.match(resMinusZ.text, /\$43\.92 \(synthetic\)/);

    // 3. Non-watertight open-top box (volumeReliable=false -> rejected cleanly, quote=null)
    App.page.selectSample("open_top_box_40x30x20");
    llmMode = "openBox";
    const resOpenBox = await engine.runTurn("Check if open-top box can be quoted.");
    assert.match(resOpenBox.text, /Printable=false/);
    assert.match(resOpenBox.text, /quote=null/);
    assert.match(resOpenBox.text, /volumeReliable=false/);

    // 4. Oversized beam (320x80x60 -> exceeds 250 mm envelope)
    App.page.selectSample("oversized_beam_320x80x60");
    llmMode = "oversized";
    const resOversized = await engine.runTurn("Check if oversized beam fits.");
    assert.match(resOversized.text, /Printable=false/);
    assert.match(resOversized.text, /quote=null/);
    assert.match(resOversized.text, /exceeds the synthetic envelope limit of 250 mm/);

    // Verify BYOK key went ONLY to LLM router, NEVER to workshop server
    assert.ok(llmRequests.length >= 8);
    for (const req of llmRequests) {
      assert.equal(req.authorization, "Bearer test-byok-secret-never-leaks");
    }
    const logLines = (await readFile(logB, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(logLines.length >= 4);
    for (const entry of logLines) {
      assert.equal(entry.authorization, false, `BYOK Authorization header leaked to ${entry.path}`);
    }

    // Verify private sly_data redacted in all remote_call trace events
    const remoteEvents = engine.trace.events.filter((e) => e.kind === "remote_call" && e.phase === "start");
    assert.equal(remoteEvents.length, 4);
    for (const ev of remoteEvents) {
      assert.deepEqual(ev.requestPayload.sly_data, {});
    }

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

    await assert.rejects(
      engine.resolveRemote(`http://127.0.0.1:${portBadPeer}/broken_net`, [`${originA}::design_studio_assistant`], null),
      /is not in design_studio_assistant's allowed_peers/,
    );

    engine.runtimeAllowedPeers.add(`http://127.0.0.1:${portBadPeer}`);
    await assert.rejects(
      engine.resolveRemote(`http://127.0.0.1:${portBadPeer}/broken_net`, [`${originA}::design_studio_assistant`], null),
      /failed validation/,
    );

    await assert.rejects(
      engine.resolveRemote(
        `http://localhost:${portB}/print_workshop_assistant`,
        [`http://localhost:${portB}::print_workshop_assistant`],
        null,
      ),
      (err) => err.code === "COMPOSITION_CYCLE",
    );

    llmMode = "budget";
    const budgetRes = await engine.runTurn("Run two workshop calls in one turn");
    assert.match(budgetRes.text, /Skipped Synthetic Additive Workshop:/);
  } finally {
    harness.restore();
  }
});

test("Stage 4: check_partner.mjs passes both workshops (including IPv6 [::1]) and dual-workshop comparison triggers two separate consent cards", async () => {
  const originA = `http://127.0.0.1:${portA}`;
  const runCheckPartner = (partnerUrl) => new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [CHECK_PARTNER_SCRIPT, partnerUrl, "--origin", originA],
      { cwd: ROOT },
    );
    let out = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { out += d.toString(); });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, out }));
  });

  for (const partnerUrl of [
    `http://localhost:${portB}/print_workshop_assistant`,
    `http://[::1]:${portC}/precision_workshop_assistant`,
  ]) {
    const chk = await runCheckPartner(partnerUrl);
    assert.equal(chk.code, 0, `check_partner.mjs failed for ${partnerUrl}:\n${chk.out}`);
  }

  const { engine, harness } = await setupEngine(originA);
  try {
    await engine.loadTop();
    const { App } = await import(`${new URL(`file:///${path.join(dirA, "script.js").replace(/\\/g, "/")}`).href}`);
    App.page.selectSample("mounting_bracket_90x45x30");
    activeBridgeArgs = null;
    llmMode = "compare";

    const consents = [];
    engine.onConsent = async (info) => {
      consents.push(info);
      assert.ok(info.requestText.length <= 140);
      return "allow";
    };

    const resBoth = await engine.runTurn("Compare both workshops for this L-bracket");
    assert.equal(consents.length, 2);
    assert.equal(consents[0].peerOrigin, `localhost:${portB}`);
    assert.equal(consents[1].peerOrigin, `[::1]:${portC}`);
    assert.match(resBoth.text, /wallRule=DFAM-FFF-WALL-MIN/);
    assert.match(resBoth.text, /wallRule=DFAM-LPBF-WALL-HYBRID/);
    assert.match(resBoth.text, /Workshop1=.*\$20\.07/);
    assert.match(resBoth.text, /Workshop2=.*\$46\.88/);

    // Declining only Precision Workshop still completes with Synthetic Additive Workshop result
    engine.consentDecisions = new Map();
    const partialConsents = [];
    engine.onConsent = async (info) => {
      partialConsents.push(info.peerOrigin);
      return info.peerOrigin.includes("[::1]") ? "decline" : "allow";
    };
    const resPartial = await engine.runTurn("Compare again");
    assert.equal(partialConsents.length, 2);
    assert.match(resPartial.text, /Workshop1=.*\$20\.07/);
    assert.match(resPartial.text, /The user declined to contact \[::1\]:/);
  } finally {
    harness.restore();
  }
});
