import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { createDevStubRouter } from "../scripts/dev_stub_router.mjs";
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

test("Phase 4 Step 1: dev_stub_router sets CORS + mock headers and explicitly labels STUB replies", async () => {
  const stub = await createDevStubRouter({ host: "127.0.0.1", port: 0 });
  try {
    const rootOrigin = stub.baseUrl.replace(/\/v1$/, "");
    const preflight = await fetch(`${stub.baseUrl}/chat/completions`, { method: "OPTIONS" });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.equal(preflight.headers.get("x-nsdeploy-llm-route"), "mock");

    const modelsResp = await fetch(`${stub.baseUrl}/models`);
    assert.equal(modelsResp.status, 200);
    assert.equal(modelsResp.headers.get("x-nsdeploy-llm-route"), "mock");
    const modelsJson = await modelsResp.json();
    assert.ok(modelsJson.data.some((m) => m.id === "neuro-san-mock-dev-stub"));

    const sseResp = await fetch(`${stub.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer stub-local-only" },
      body: JSON.stringify({
        model: "alibaba/qwen3.8-flash",
        tools: [{ type: "function", function: { name: "website_get_design_state" } }],
        messages: [
          { role: "user", content: "Report active part" },
          { role: "tool", content: JSON.stringify({ result: { activePart: { id: "calibration_cube_20mm", analysis: { sizeMm: { x: 20, y: 20, z: 20 }, boundsInSelectedUnit: { unit: "mm" }, watertightness: { isWatertight: true }, volume: { volumeReliable: true, volumeCm3: 8 }, wallThickness: { minWallThicknessMm: 20 }, selectedOrientationId: "+Z_UP", layerCount: 100, nominalSliceStepMm: 0.2 } } } }) },
        ],
      }),
    });
    assert.equal(sseResp.headers.get("x-nsdeploy-llm-route"), "mock");
    const sseBody = await sseResp.text();
    assert.match(sseBody, /neuro-san-mock-dev-stub/);
    assert.match(sseBody, /\[STUB — scripted local replies, NOT a real AI model\]/);

    const infoResp = await fetch(`${rootOrigin}/`);
    assert.equal(infoResp.status, 200);
  } finally {
    await stub.close();
  }
});

test("Phase 4 Step 1: Engine with dev_stub_router triggers real consent cards, flags trace mock=true, and returns synthetic quotes", async () => {
  const stub = await createDevStubRouter({ host: "127.0.0.1", port: 0 });
  const tmpRoot = await mkdtemp(path.join(ROOT, "tests", ".tmp-stub-router-"));
  const portA = await findFreePort("127.0.0.1");
  const portB = await findFreePort("127.0.0.1");
  const portC = await findFreePort("::1");
  const originA = `http://127.0.0.1:${portA}`;
  const originB = `http://localhost:${portB}`;
  const originC = `http://[::1]:${portC}`;
  const dirA = path.join(tmpRoot, "design-studio");
  const dirB = path.join(tmpRoot, "print-workshop");
  const dirC = path.join(tmpRoot, "precision-workshop");
  let procA;
  let procB;
  let procC;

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

    procA = spawn(process.execPath, [SERVE_SCRIPT, dirA, "--port", String(portA), "--open-as", "127.0.0.1"], { cwd: ROOT });
    procB = spawn(process.execPath, [SERVE_SCRIPT, dirB, "--port", String(portB), "--open-as", "localhost"], { cwd: ROOT });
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
            const mod = await import(`${new URL(`file:///${path.join(targetDir, "bridge/bridge-actions.js").replace(/\\/g, "/")}`).href}?devstub=${Date.now()}`);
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

    const { Engine } = await import(`../sites/design-studio/runtime/engine.js?devstub=${Date.now()}`);
    const engine = new Engine({
      originUrl: originA,
      byokKey: "stub-local-only",
      routerOverride: stub.baseUrl,
    });
    await engine.loadTop();
    const { App } = await import(`${new URL(`file:///${path.join(dirA, "script.js").replace(/\\/g, "/")}`).href}`);
    App.page.selectSample("mounting_bracket_90x45x30");

    const consents = [];
    engine.onConsent = async (info) => {
      consents.push(info);
      assert.ok(info.requestText.length <= 140);
      return "allow";
    };

    const res = await engine.runTurn("Compare synthetic printability and quotes for this L-bracket across both workshops");
    assert.equal(consents.length, 2);
    assert.match(res.text, /\[STUB — scripted local replies, NOT a real AI model\]/);
    assert.match(res.text, /\$20\.07 \(synthetic\)/);
    assert.match(res.text, /\$46\.88 \(synthetic\)/);

    const modelEnds = engine.trace.events.filter((e) => e.kind === "model_call" && e.phase === "end");
    assert.ok(modelEnds.length >= 4);
    for (const ev of modelEnds) {
      assert.equal(ev.mock, true);
      assert.equal(ev.verifiedReal, false);
    }
  } finally {
    globalThis.window = origWin;
    globalThis.location = origLoc;
    await Promise.all([stopProcess(procA), stopProcess(procB), stopProcess(procC)]);
    await stub.close();
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
