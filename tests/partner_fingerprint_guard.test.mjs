import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { PartnerFingerprintGuard } from "../sites/design-studio/js/partner-fingerprint-guard.js";
import { StubDocument } from "../sites/design-studio/tests/stub_document.mjs";
import { StubElement } from "../sites/design-studio/tests/stub_element.mjs";
import { StubOption } from "../sites/design-studio/tests/stub_option.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const BUILD_SCRIPT = path.join(ROOT, "vendor/agentic-web/skills/agentify-website/scripts/build_network.mjs");
const SERVE_SCRIPT = path.join(ROOT, "vendor/agentic-web/skills/agentify-website/scripts/serve_site.mjs");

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
    const timer = setTimeout(() => reject(new Error(`Server timeout: ${buf}`)), 10000);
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

test("Phase 4 Step 2: PartnerFingerprintGuard detects partner SHA-256 changes, revokes Always Allow, and requires explicit re-approval without altering runtime/", async () => {
  const tmpRoot = await mkdtemp(path.join(ROOT, "tests", ".tmp-fp-guard-"));
  const portA = await findFreePort("127.0.0.1");
  const portB = await findFreePort("127.0.0.1");
  const portC = await findFreePort("::1");
  const portLlm = await findFreePort("127.0.0.1");
  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://localhost:${portB}`;
  const originC = `http://[::1]:${portC}`;
  const dirA = path.join(tmpRoot, "design-studio");
  const dirB = path.join(tmpRoot, "print-workshop");
  const dirC = path.join(tmpRoot, "precision-workshop");
  const logB = path.join(tmpRoot, "workshop-b.jsonl");

  let procA;
  let procB;
  let procC;
  let llmServer;

  const origWin = globalThis.window;
  const origLoc = globalThis.location;

  try {
    await cp(path.join(ROOT, "sites/design-studio"), dirA, { recursive: true });
    await cp(path.join(ROOT, "sites/print-workshop"), dirB, { recursive: true });
    await cp(path.join(ROOT, "sites/precision-workshop"), dirC, { recursive: true });

    for (const rel of ["agent-manifest.json", "design_studio_assistant.hocon", "index.html", "partner-workshops.json"]) {
      const f = path.join(dirA, rel);
      let txt = await readFile(f, "utf8");
      txt = txt
        .replaceAll("http://localhost:8081", originB)
        .replaceAll("http://[::1]:8083", originC)
        .replaceAll("http://127.0.0.1:8080", originA);
      await writeFile(f, txt, "utf8");
    }
    for (const [dir, orig] of [[dirB, originB], [dirC, originC]]) {
      const prev = dir === dirB ? "http://localhost:8081" : "http://[::1]:8083";
      for (const rel of ["workshop-config.json", "bridge/bridge-actions.js"]) {
        const f = path.join(dir, rel);
        await writeFile(f, (await readFile(f, "utf8")).replaceAll(prev, orig).replaceAll("http://127.0.0.1:8080", originA), "utf8");
      }
    }

    for (const [h, m] of [
      [path.join(dirB, "print_workshop_assistant.hocon"), path.join(dirB, "agent-manifest.json")],
      [path.join(dirC, "precision_workshop_assistant.hocon"), path.join(dirC, "agent-manifest.json")],
      [path.join(dirA, "design_studio_assistant.hocon"), path.join(dirA, "agent-manifest.json")],
    ]) {
      await new Promise((resolve, reject) => {
        const p = spawn(process.execPath, [BUILD_SCRIPT, h, "--manifest", m], { cwd: ROOT });
        let err = "";
        p.stderr.on("data", (d) => { err += d.toString(); });
        p.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(err))));
      });
    }

    llmServer = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const toolNames = new Set((body.tools || []).map((t) => t.function.name));
        let lastUserIdx = -1;
        for (let i = body.messages.length - 1; i >= 0; i -= 1) {
          if (body.messages[i]?.role === "user") { lastUserIdx = i; break; }
        }
        const turnToolMsgs = body.messages.slice(lastUserIdx + 1).filter((m) => m.role === "tool");
        if (toolNames.has("print_workshop_assistant")) {
          if (turnToolMsgs.length === 0) {
            sendSse(res, body.model, {
              toolCalls: [{ id: "tc_p", name: "print_workshop_assistant", arguments: { request: "+Z_UP 20x20x20mm vol=8 reliable=true qty=1" } }],
            });
          } else {
            const raw = turnToolMsgs[0].content;
            try {
              const p = JSON.parse(raw);
              sendSse(res, body.model, { content: p.text ?? raw });
            } catch {
              sendSse(res, body.model, { content: raw });
            }
          }
        } else {
          if (turnToolMsgs.length === 0) {
            sendSse(res, body.model, {
              toolCalls: [{
                id: "tc_w",
                name: "website_evaluate_printability_quote",
                arguments: { sizeXmm: 20, sizeYmm: 20, sizeZmm: 20, volumeCm3: 8, volumeReliable: true, orientationId: "+Z_UP", overhangAreaMm2: 0, materialId: "synthetic_polymer_standard", quantity: 1 },
              }],
            });
          } else {
            const ev = JSON.parse(turnToolMsgs[0].content).result;
            sendSse(res, body.model, { content: `Printable=${ev.printable}; quote=${ev.syntheticQuote?.totalPriceFormatted}` });
          }
        }
      } catch (err) {
        if (!res.headersSent) { res.writeHead(500); res.end(String(err)); }
      }
    });
    await new Promise((resolve) => llmServer.listen(portLlm, "127.0.0.1", resolve));

    procA = spawn(process.execPath, [SERVE_SCRIPT, dirA, "--port", String(portA), "--open-as", "127.0.0.1"], { cwd: ROOT });
    procB = spawn(process.execPath, [SERVE_SCRIPT, dirB, "--port", String(portB), "--open-as", "localhost", "--log", logB], { cwd: ROOT });
    procC = spawn(process.execPath, [SERVE_SCRIPT, dirC, "--host", "::1", "--port", String(portC), "--open-as", "::1"], { cwd: ROOT });
    await Promise.all([waitForServer(procA), waitForServer(procB), waitForServer(procC)]);

    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.startsWith(`${originA}/`)) {
          const rel = specifier.slice(originA.length + 1);
          return nextResolve(new URL(`file:///${path.join(dirA, rel).replace(/\\/g, "/")}`).href, context);
        }
        return nextResolve(specifier, context);
      },
    });

    const html = await readFile(path.join(dirA, "index.html"), "utf8");
    const doc = StubDocument.fromHtml(html, `${originA}/`);
    const listeners = new Set();
    globalThis.location = new URL(`${originA}/`);
    globalThis.window = {
      addEventListener(type, fn) { if (type === "message") listeners.add(fn); },
      removeEventListener(type, fn) { if (type === "message") listeners.delete(fn); },
    };
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const el = origCreate(tag);
      if (tag === "iframe") el.remove = () => { el.removed = true; };
      return el;
    };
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
            const mod = await import(`${new URL(`file:///${path.join(targetDir, "bridge/bridge-actions.js").replace(/\\/g, "/")}`).href}?fp=${Date.now()}`);
            const defs = [];
            await mod.registerActions({ register: (d) => defs.push(d) });
            allowed = defs.filter((d) => (d.callerOrigins || []).includes(originA));
            for (const fn of [...listeners]) {
              fn({ source: fw, origin: bUrl.origin, data: { protocol: "nsdeploy-actions-v1", type: "ready" } });
            }
          })();
        }
      }
    };
    globalThis.document = doc;
    globalThis.Option = StubOption;

    const { Engine } = await import(`../sites/design-studio/runtime/engine.js?fp=${Date.now()}`);
    const engine = new Engine({
      originUrl: originA,
      byokKey: "test-key",
      routerOverride: `http://127.0.0.1:${portLlm}/v1`,
    });

    const memStore = new Map();
    const storage = {
      getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
      setItem: (k, v) => { memStore.set(k, v); },
    };
    const fpEvents = [];
    let nextFpDecision = false;

    await engine.loadTop();
    PartnerFingerprintGuard.install(engine, {
      storage,
      onFingerprintChanged: async (info) => {
        fpEvents.push(info);
        return nextFpDecision;
      },
    });

    // Unlisted origin fails closed BEFORE any fetch
    await assert.rejects(
      engine.resolveRemote(`http://127.0.0.1:1/unlisted`, [`${originA}::design_studio_assistant`], null),
      /is not in design_studio_assistant's allowed_peers/,
    );

    // 1. First contact with "always": zero HTTP log before consent decision, stores SHA-256
    let consentCount = 0;
    let logBeforeConsent = null;
    engine.onConsent = async () => {
      consentCount += 1;
      try { logBeforeConsent = await readFile(logB, "utf8"); } catch { logBeforeConsent = ""; }
      return "always";
    };
    const turn1 = await engine.runTurn("Quote 1");
    assert.equal(logBeforeConsent, "", "Zero HTTP traffic may touch workshop before initial Consent Card");
    assert.equal(consentCount, 1);
    assert.equal(fpEvents.length, 0);
    assert.match(turn1.text, /Printable=true/);
    assert.equal(engine.consent.get(`localhost:${portB}`), "always");

    const storedRecord = JSON.parse(storage.getItem(PartnerFingerprintGuard.STORAGE_KEY));
    const netKey = `${originB}::print_workshop_assistant`;
    const initialSha = storedRecord[netKey].bundleSha256;
    assert.match(initialSha, /^[0-9a-f]{64}$/);

    // 2. Unchanged partner + "always": no consent prompt and no fingerprint prompt
    const turn2 = await engine.runTurn("Quote 2 unchanged");
    assert.equal(consentCount, 1);
    assert.equal(fpEvents.length, 0);
    assert.match(turn2.text, /Printable=true/);

    // 3. Mutate print_workshop_assistant.network.json on disk -> fingerprint changes -> decline revokes Always Allow
    const netPath = path.join(dirB, "print_workshop_assistant.network.json");
    const netJson = JSON.parse(await readFile(netPath, "utf8"));
    netJson.metadata.description = `${netJson.metadata.description} [mutated-for-hash-test]`;
    await writeFile(netPath, JSON.stringify(netJson, null, 2), "utf8");

    nextFpDecision = false;
    const turn3 = await engine.runTurn("Quote 3 after tamper (decline)");
    assert.equal(fpEvents.length, 1);
    assert.deepEqual(fpEvents[0].changedFiles, ["print_workshop_assistant.network.json"]);
    assert.equal(fpEvents[0].previousSha256, initialSha);
    assert.notEqual(fpEvents[0].currentSha256, initialSha);
    assert.equal(engine.consent.has(`localhost:${portB}`), false, "Fingerprint change must revoke Always allow");
    assert.match(turn3.text, /declined/i);
    // Stored fingerprint remains previous SHA-256 after decline
    assert.equal(JSON.parse(storage.getItem(PartnerFingerprintGuard.STORAGE_KEY))[netKey].bundleSha256, initialSha);

    // 4. Retry now asks normal Consent Card again AND fingerprint dialog -> allow both -> updates stored SHA-256
    nextFpDecision = true;
    const turn4 = await engine.runTurn("Quote 4 approve new fingerprint");
    assert.equal(consentCount, 2, "Revoked Always allow must trigger normal Consent Card again");
    assert.equal(fpEvents.length, 2);
    assert.match(turn4.text, /Printable=true/);
    assert.equal(
      JSON.parse(storage.getItem(PartnerFingerprintGuard.STORAGE_KEY))[netKey].bundleSha256,
      fpEvents[1].currentSha256,
    );
  } finally {
    globalThis.window = origWin;
    globalThis.location = origLoc;
    await Promise.all([stopProcess(procA), stopProcess(procB), stopProcess(procC)]);
    if (llmServer) await new Promise((res) => llmServer.close(res));
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
