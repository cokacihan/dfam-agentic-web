/**
 * Automated 1920x1080 real-Chrome screen recorder for the Cognizant Open Agentic Web demo video.
 *
 * - Runs all 3 independent local origins (127.0.0.1:8090, localhost:8091, [::1]:8093) from a
 *   temporary configured copy of sites/ so tracked sites/ remain untouched.
 * - For Scene 3 (live agent + 2 consent cards + real synthetic quotes), starts an in-memory local
 *   CORS auth-injecting proxy reading .env via Node 24 process.loadEnvFile(). The real API key NEVER
 *   enters Chrome, localStorage, DOM, video frames, logs, or output files.
 * - Produces ONLY silent scene MP4s (video/scene1.mp4 .. scene5.mp4), a silent merged preview
 *   (video/preview-silent.mp4), video/scenes.json, video/teleprompter.md, and video/subtitles.srt.
 *   NO synthetic/TTS speech is generated — record your own voice in video/voice/scene1.m4a .. scene5.m4a
 *   and merge via `node scripts/merge_voice.mjs`.
 *
 * Usage:
 *   node scripts/record_demo_video.mjs [--out video] [--model gemini-3.5-flash-lite]
 *                                      [--router https://generativelanguage.googleapis.com/v1beta/openai]
 */

import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { applyDeploymentConfig } from "./configure_deployment.mjs";
import { auditReply, checkRuleStatusConsistency } from "./audit_agent_behavior.mjs";
import {
  buildSrtContent,
  findFfmpeg,
  probeMediaDuration,
  selectH264Encoder,
} from "./merge_voice.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, "video");
const DEFAULT_ROUTER = "https://generativelanguage.googleapis.com/v1beta/openai";
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const WIDTH = 1920;
const HEIGHT = 1080;

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

export const DEMO_SCENES = [
  {
    id: "scene1",
    title: "Three Independent Sites & Local-First Privacy",
    targetSeconds: 16,
    narration:
      "Hi! This is Synthetic STL Design Studio, built for the Cognizant Open Agentic Web Challenge. It connects three independent static websites right inside your browser. Your CAD file never leaves this tab, and every quote is clearly synthetic.",
  },
  {
    id: "scene2",
    title: "Keyless Local STL Analysis & Sourced DfAM Rules",
    targetSeconds: 24,
    narration:
      "Without any API key, a Web Worker analyzes ASCII or binary STL meshes up to one hundred thousand triangles. Here on the L-bracket, it checks watertightness, signed volume of fifty-eight point five cubic centimeters, ten-millimeter minimum wall thickness, and six build orientations. Below, seventeen DfAM rules link directly to open-access papers with their exact evidence types.",
  },
  {
    id: "scene3",
    title: "Live Agent & Two Separate Consent Cards",
    targetSeconds: 30,
    narration:
      "Now I ask the assistant to compare quotes from both partner workshops. Before contacting any other origin, the runtime stops and shows a consent card with the exact short request. I approve Synthetic Additive Workshop, then approve Synthetic Precision Workshop separately. Both peer agents run inside my browser and return grounded synthetic demo quotes: twenty dollars seven cents versus forty-six eighty-eight.",
  },
  {
    id: "scene4",
    title: "Fail-Closed Open Mesh & Honest Boundaries",
    targetSeconds: 18,
    narration:
      "Honesty matters when geometry is broken or data is missing. On an open-top box with four open edges, volume and wall thickness fail closed so no false quote is issued. Unretrieved rules like SLA drainage holes stay empty with zero guessed numbers.",
  },
  {
    id: "scene5",
    title: "Two Workshop Origins, Validation & Live Audit",
    targetSeconds: 15,
    narration:
      "Both workshops are built from JSON with our Desk Kit. Everything is backed by seventy-one automated tests, analytical geometry validation, and twenty-one out of twenty-four live audit passes with zero fabricated numbers. All three static sites are live today. Thank you.",
  },
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

async function findBrowser() {
  const { access } = await import("node:fs/promises");
  for (const p of CHROME_CANDIDATES) {
    try {
      await access(p);
      return p;
    } catch {
      // try next
    }
  }
  throw new Error("Could not find Chrome or Edge executable.");
}

function startStaticServer(rootDir, host, port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
        const rel = urlPath === "/" ? "/index.html" : urlPath;
        const abs = path.resolve(rootDir, "." + rel);
        if (!abs.startsWith(path.resolve(rootDir))) {
          res.writeHead(403);
          res.end("Forbidden");
          return;
        }
        const data = await readFile(abs);
        const ext = path.extname(abs).toLowerCase();
        const headers = {
          "Content-Type": MIME[ext] || "application/octet-stream",
          "Cache-Control": "no-store",
        };
        if (
          rel === "/agent-manifest.json"
          || rel === "/links.json"
          || rel.endsWith(".network.json")
          || rel.startsWith("/.well-known/")
        ) {
          headers["Access-Control-Allow-Origin"] = "*";
        }
        if (rel === "/runtime/sandbox-worker.js") {
          headers["Content-Security-Policy"] = "default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'";
        }
        res.writeHead(200, headers);
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end("Not found");
      }
    });
    server.on("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

/**
 * In-memory CORS auth-injecting proxy so the real API key from .env NEVER enters
 * the browser, DOM, localStorage, logs, or recorded frames.
 */
function startAuthInjectingProxy(upstreamBaseUrl, apiKey) {
  const upstreamClean = upstreamBaseUrl.replace(/\/+$/, "");
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const cors = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Cache-Control": "no-store",
      };
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        let bodyStr = Buffer.concat(chunks).toString("utf8");
        if (req.method === "POST" && bodyStr) {
          try {
            const parsed = JSON.parse(bodyStr);
            if (!parsed.max_tokens) parsed.max_tokens = 4096;
            if (parsed.stream === true && !parsed.stream_options) {
              parsed.stream_options = { include_usage: true };
            }
            bodyStr = JSON.stringify(parsed);
          } catch {
            // pass raw
          }
        }

        const relPath = (req.url || "/").replace(/^\/v1(?=\/|$)/, "");
        const targetUrl = `${upstreamClean}${relPath}`;
        let upstreamResp = null;
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          upstreamResp = await fetch(targetUrl, {
            method: req.method,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: req.method === "POST" ? bodyStr : undefined,
          });
          if (![429, 500, 502, 503, 504].includes(upstreamResp.status) || attempt === 5) {
            break;
          }
          await new Promise((r) => setTimeout(r, 1500 * attempt));
        }

        const outHeaders = {
          ...cors,
          "Content-Type": upstreamResp.headers.get("content-type") || "application/json",
        };
        res.writeHead(upstreamResp.status, outHeaders);
        if (upstreamResp.body) {
          const reader = upstreamResp.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(value);
          }
        }
        res.end();
      } catch (err) {
        res.writeHead(502, { ...cors, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Upstream proxy request failed." } }));
      }
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1` });
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", reject);
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JS eval error");
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function waitForHttp(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return r;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

/**
 * Records a scene into real-time timestamped PNG/JPEG frames at 1920x1080 and encodes
 * a clean silent H.264 MP4 using ffmpeg.
 */
async function recordScene({ cdp, scene, outDir, workDir, ffmpegBin, h264, actionFn }) {
  const sceneWork = path.join(workDir, scene.id);
  await rm(sceneWork, { recursive: true, force: true });
  await mkdir(sceneWork, { recursive: true });

  const frames = [];
  let frameSeq = 0;
  let active = true;
  const startedMs = Date.now();

  const captureOne = async () => {
    if (!active) return;
    const tMs = Date.now() - startedMs;
    const shot = await cdp.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: 92,
      captureBeyondViewport: false,
    });
    if (!active) return;
    frameSeq += 1;
    const filePath = path.join(sceneWork, `f_${String(frameSeq).padStart(5, "0")}.jpg`);
    await writeFile(filePath, Buffer.from(shot.data, "base64"));
    frames.push({ filePath, tMs });
  };

  // Start background capture loop (~10-12 real screenshots/sec, then resampled cleanly to 24 fps)
  const loopPromise = (async () => {
    while (active) {
      try {
        await captureOne();
      } catch {
        // ignore transient frame error during navigation
      }
      await new Promise((r) => setTimeout(r, 65));
    }
  })();

  await actionFn();

  // Pad cleanly until targetSeconds is reached so narration fits comfortably
  const elapsedSec = (Date.now() - startedMs) / 1000;
  const remainingMs = Math.max(400, (scene.targetSeconds - elapsedSec) * 1000);
  await new Promise((r) => setTimeout(r, remainingMs));

  active = false;
  await loopPromise;
  const totalElapsedMs = Date.now() - startedMs;

  if (frames.length < 2) {
    throw new Error(`Too few frames captured for ${scene.id} (${frames.length}).`);
  }

  // Build ffmpeg concat manifest with exact per-frame durations
  const lines = [];
  for (let i = 0; i < frames.length; i += 1) {
    const cur = frames[i];
    const nextT = i + 1 < frames.length ? frames[i + 1].tMs : totalElapsedMs;
    const durSec = Math.max(0.04, (nextT - cur.tMs) / 1000);
    const normPath = cur.filePath.replace(/\\/g, "/");
    lines.push(`file '${normPath}'`);
    lines.push(`duration ${durSec.toFixed(4)}`);
  }
  lines.push(`file '${frames[frames.length - 1].filePath.replace(/\\/g, "/")}'`);
  const listPath = path.join(sceneWork, "frames.txt");
  await writeFile(listPath, lines.join("\n") + "\n", "utf8");

  const mp4Path = path.join(outDir, `${scene.id}.mp4`);
  const enc = spawnSync(
    ffmpegBin,
    [
      "-y",
      "-hide_banner",
      "-f", "concat",
      "-safe", "0",
      "-i", listPath,
      "-vf", `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2,fps=24,format=yuv420p`,
      ...h264.args,
      "-an",
      "-movflags", "+faststart",
      mp4Path,
    ],
    { encoding: "utf8" },
  );
  if (enc.status !== 0) {
    throw new Error(`ffmpeg encode failed for ${scene.id}:\n${enc.stderr}`);
  }

  const measuredDurationSec = probeMediaDuration(ffmpegBin, mp4Path);
  const screenText = await cdp.eval(`document.body.innerText`).catch(() => "");
  return { mp4Path, measuredDurationSec, frameCount: frames.length, screenText };
}

function buildTeleprompterMd(scenesWithMeasured) {
  const totalSec = scenesWithMeasured.reduce((acc, s) => acc + s.durationSec, 0);
  const totalWords = scenesWithMeasured.reduce(
    (acc, s) => acc + s.narration.split(/\s+/).filter(Boolean).length,
    0,
  );
  const lines = [
    "# Demo Video Teleprompter (Own Voice Recording)",
    "",
    `- **Total silent video length:** \`${totalSec.toFixed(1)} s\` (\`${Math.floor(totalSec / 60)}:${String(Math.round(totalSec % 60)).padStart(2, "0")}\`, limit 2:00)`,
    `- **Total narration length:** ${totalWords} words (~${Math.round((totalWords / totalSec) * 60)} WPM — calm B2 pacing)`,
    "- **Where to save your voice clips:** `video/voice/scene1.m4a` .. `video/voice/scene5.m4a`",
    "- **Merge command:** `node scripts/merge_voice.mjs`",
    "",
    "---",
    "",
  ];
  let cursor = 0;
  for (const s of scenesWithMeasured) {
    const start = cursor;
    const end = cursor + s.durationSec;
    cursor = end;
    const words = s.narration.split(/\s+/).filter(Boolean).length;
    lines.push(
      `## ${s.id.toUpperCase()} — ${s.title}`,
      `- **Window:** \`${start.toFixed(1)}s – ${end.toFixed(1)}s\` (**${s.durationSec.toFixed(1)} s**, ${words} words) · Save as \`video/voice/${s.id}.m4a\``,
      "",
      `> ${s.narration}`,
      "",
    );
  }
  return lines.join("\n");
}

async function main() {
  let outDir = DEFAULT_OUT_DIR;
  let routerUrl = DEFAULT_ROUTER;
  let modelName = DEFAULT_MODEL;
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (a === "--out") outDir = path.resolve(process.argv[++i]);
    else if (a === "--router") routerUrl = process.argv[++i];
    else if (a === "--model") modelName = process.argv[++i];
    else throw new Error(`Unknown flag: ${a}`);
  }

  // Load .env strictly in memory (never log, print, or write key anywhere)
  try {
    process.loadEnvFile(path.join(REPO_ROOT, ".env"));
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const apiKey = process.env.OPENAI_API_KEY || process.env.LLM_API_KEY || process.env.GEMINI_API_KEY || "";
  if (!apiKey) {
    throw new Error(
      "Live model recording requires OPENAI_API_KEY / LLM_API_KEY / GEMINI_API_KEY in .env (loaded strictly in memory; never exposed to browser or files).",
    );
  }

  const ffmpegBin = await findFfmpeg();
  const h264 = selectH264Encoder(ffmpegBin);
  const browserBin = await findBrowser();

  await mkdir(outDir, { recursive: true });
  await mkdir(path.join(outDir, "voice"), { recursive: true });
  const workDir = path.join(outDir, ".record-tmp");
  await rm(workDir, { recursive: true, force: true });
  await mkdir(path.join(workDir, "sites"), { recursive: true });

  const servers = [];
  let proxy = null;
  let chromeProc = null;

  try {
    for (const s of ["design-studio", "print-workshop", "precision-workshop"]) {
      await cp(path.join(REPO_ROOT, "sites", s), path.join(workDir, "sites", s), { recursive: true });
    }
    const tmpCfgPath = path.join(workDir, "deployment.8090.json");
    await writeFile(
      tmpCfgPath,
      JSON.stringify({
        environment: "local",
        designStudioUrl: "http://127.0.0.1:8090",
        printWorkshopUrl: "http://localhost:8091",
        precisionWorkshopUrl: "http://[::1]:8093",
      }, null, 2),
      "utf8",
    );
    await applyDeploymentConfig({
      configPath: tmpCfgPath,
      sitesDir: path.join(workDir, "sites"),
      dryRun: false,
    });

    servers.push(await startStaticServer(path.join(workDir, "sites/design-studio"), "127.0.0.1", 8090));
    servers.push(await startStaticServer(path.join(workDir, "sites/print-workshop"), "127.0.0.1", 8091));
    servers.push(await startStaticServer(path.join(workDir, "sites/precision-workshop"), "::1", 8093));

    proxy = await startAuthInjectingProxy(routerUrl, apiKey);

    const profileDir = path.join(workDir, "chrome-profile");
    await mkdir(profileDir, { recursive: true });
    chromeProc = spawn(browserBin, [
      "--headless=new",
      "--lang=en-US",
      "--accept-lang=en-US",
      "--disable-gpu-sandbox",
      "--enable-unsafe-swiftshader",
      `--window-size=${WIDTH},${HEIGHT}`,
      "--force-device-scale-factor=1",
      "--remote-debugging-port=9234",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ], { stdio: "pipe" });

    const targetsResp = await waitForHttp("http://127.0.0.1:9234/json");
    const targets = await targetsResp.json();
    const pageTarget = targets.find((t) => t.type === "page") || targets[0];
    const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setLocaleOverride", { locale: "en-US" });
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    });

    // Pre-configure local proxy in browser BEFORE any recording starts (real key never enters browser!)
    await cdp.send("Page.navigate", { url: "http://127.0.0.1:8090/" });
    await new Promise((r) => setTimeout(r, 1500));
    await cdp.eval(`(() => {
      for (const det of document.querySelectorAll("#agent-app details")) det.open = true;
      const routerInput = document.querySelector("#agent-app #ns-router");
      const keyInput = document.querySelector("#agent-app #ns-key");
      const modelInput = document.querySelector("#agent-app #ns-model");
      const applyBtn = document.querySelector("#agent-app #ns-apply");
      if (!routerInput || !keyInput || !modelInput || !applyBtn) {
        throw new Error("Missing BYOK settings controls (#ns-router/#ns-key/#ns-model/#ns-apply)");
      }
      routerInput.value = ${JSON.stringify(proxy.baseUrl)};
      routerInput.dispatchEvent(new Event("input", { bubbles: true }));
      routerInput.dispatchEvent(new Event("change", { bubbles: true }));
      keyInput.value = "proxy-session-no-secret";
      keyInput.dispatchEvent(new Event("input", { bubbles: true }));
      keyInput.dispatchEvent(new Event("change", { bubbles: true }));
      modelInput.value = ${JSON.stringify(modelName)};
      modelInput.dispatchEvent(new Event("input", { bubbles: true }));
      modelInput.dispatchEvent(new Event("change", { bubbles: true }));
      setTimeout(() => applyBtn.click(), 60);
    })()`);
    await new Promise((r) => setTimeout(r, 3500));
    const configuredBadge = await cdp.eval(`(() => {
      const badge = document.querySelector("#agent-app .ns-llmbadge")?.textContent?.trim() || "";
      const inUse = document.querySelector("#agent-app #ns-in-use")?.textContent?.trim() || "";
      const hint = document.querySelector("#agent-app #ns-profile-hint")?.textContent?.trim() || "";
      return { badge, inUse, hint };
    })()`);
    console.log("Pre-configured BYOK state (via local proxy):", JSON.stringify(configuredBadge));
    if (!configuredBadge.inUse.includes(modelName) && !configuredBadge.badge.includes(modelName)) {
      throw new Error(`BYOK pre-configuration did not apply model ${modelName}: ${JSON.stringify(configuredBadge)}`);
    }

    // Helper for smooth scroll inside Chrome
    const smoothScrollTo = async (selectorOrY, steps = 18, stepMs = 45) => {
      await cdp.eval(`(async () => {
        const target = typeof ${JSON.stringify(selectorOrY)} === "number"
          ? ${JSON.stringify(selectorOrY)}
          : Math.max(0, (document.querySelector(${JSON.stringify(selectorOrY)})?.getBoundingClientRect().top || 0) + window.scrollY - 64);
        const start = window.scrollY;
        for (let i = 1; i <= ${steps}; i += 1) {
          const t = i / ${steps};
          const ease = 1 - Math.pow(1 - t, 3);
          window.scrollTo({ top: Math.round(start + (target - start) * ease), behavior: "instant" });
          await new Promise((r) => setTimeout(r, ${stepMs}));
        }
      })()`);
    };

    const recorded = [];
    const allScreenTexts = [];

    // ---- SCENE 1 (18s): Hero, 3D orbit, Vision statement, Bento grid ----
    console.log("Recording scene1 (Hero, 3D viewer, Vision, Bento)...");
    const r1 = await recordScene({
      cdp,
      scene: DEMO_SCENES[0],
      outDir,
      workDir,
      ffmpegBin,
      h264,
      actionFn: async () => {
        await cdp.eval(`window.scrollTo({ top: 0, behavior: "instant" });`);
        await new Promise((r) => setTimeout(r, 2200));
        // Gentle real 3D camera orbit via keyboard ArrowRight on canvas
        await cdp.eval(`(async () => {
          const canvas = document.querySelector("#viewer-canvas-wrap canvas");
          if (!canvas) return;
          for (let i = 0; i < 14; i += 1) {
            canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
            await new Promise((r) => setTimeout(r, 140));
          }
        })()`);
        await smoothScrollTo("#how-it-works", 18, 40);
        await new Promise((r) => setTimeout(r, 2500));
        await smoothScrollTo("#bento-heading", 18, 40);
        await new Promise((r) => setTimeout(r, 3200));
      },
    });
    recorded.push({ ...DEMO_SCENES[0], durationSec: r1.measuredDurationSec });
    allScreenTexts.push(r1.screenText);
    console.log(`  scene1 done: ${r1.measuredDurationSec.toFixed(2)}s (${r1.frameCount} frames)`);

    // ---- SCENE 2 (26s): L-Bracket analysis, -Z_UP overhangs in 3D, 4-col DfAM Details ----
    console.log("Recording scene2 (L-Bracket analysis, -Z_UP overhang, DfAM rules)...");
    const r2 = await recordScene({
      cdp,
      scene: DEMO_SCENES[1],
      outDir,
      workDir,
      ffmpegBin,
      h264,
      actionFn: async () => {
        await smoothScrollTo("#workspace", 18, 40);
        await new Promise((r) => setTimeout(r, 1200));
        await cdp.eval(`(() => {
          const sel = document.getElementById("sample-select");
          sel.value = "mounting_bracket_90x45x30";
          document.getElementById("load-sample-btn").click();
        })()`);
        await new Promise((r) => setTimeout(r, 2600));
        // Switch orientation to -Z_UP to show 3,150 mm2 overhang & 63 cm3 support
        await cdp.eval(`(() => {
          const o = document.getElementById("orientation-select");
          o.value = "-Z_UP";
          o.dispatchEvent(new Event("change", { bubbles: true }));
        })()`);
        await new Promise((r) => setTimeout(r, 2600));
        // Scroll briefly up to hero 3D viewer and tilt slightly down to show amber overhangs on -Z_UP L-bracket!
        await smoothScrollTo("#hero", 18, 40);
        await cdp.eval(`(async () => {
          const canvas = document.querySelector("#viewer-canvas-wrap canvas");
          if (!canvas) return;
          for (let i = 0; i < 6; i += 1) {
            canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
            await new Promise((r) => setTimeout(r, 110));
          }
          for (let i = 0; i < 10; i += 1) {
            canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
            await new Promise((r) => setTimeout(r, 120));
          }
        })()`);
        await new Promise((r) => setTimeout(r, 1400));
        // Switch back to +Z_UP for clean quote comparison in Scene 3 and open 4-col DfAM Details
        await smoothScrollTo("#orientations-heading", 18, 40);
        await cdp.eval(`(() => {
          const o = document.getElementById("orientation-select");
          o.value = "+Z_UP";
          o.dispatchEvent(new Event("change", { bubbles: true }));
        })()`);
        await new Promise((r) => setTimeout(r, 1800));
        await smoothScrollTo("#rules-section", 18, 40);
        await cdp.eval(`(() => {
          const d = document.getElementById("rules-details");
          if (d) d.open = true;
          const firstRule = document.querySelector("#design-rules-body details.rule-row-expand");
          if (firstRule) firstRule.open = true;
        })()`);
        await new Promise((r) => setTimeout(r, 3000));
      },
    });
    recorded.push({ ...DEMO_SCENES[1], durationSec: r2.measuredDurationSec });
    allScreenTexts.push(r2.screenText);
    console.log(`  scene2 done: ${r2.measuredDurationSec.toFixed(2)}s (${r2.frameCount} frames)`);

    // ---- SCENE 3 (30s): Real live gemini-3.5-flash-lite + 2 separate Consent Cards + Quotes ----
    console.log("Recording scene3 (Live Agent, 2 Consent Cards, Real Quotes)...");
    const r3 = await recordScene({
      cdp,
      scene: DEMO_SCENES[2],
      outDir,
      workDir,
      ffmpegBin,
      h264,
      actionFn: async () => {
        // Close rules & AI settings, scroll cleanly to black Assistant band
        await cdp.eval(`(() => {
          const d = document.getElementById("rules-details");
          if (d) d.open = false;
          for (const det of document.querySelectorAll("#agent-app .ns-settings, #agent-app details")) det.open = false;
        })()`);
        await smoothScrollTo("#assistant", 18, 40);
        await new Promise((r) => setTimeout(r, 1400));

        // Click 3rd prompt chip ("Get quotes from both workshops")
        await cdp.eval(`(() => {
          const chips = document.querySelectorAll(".prompt-chip[data-prompt]");
          chips[2]?.click();
        })()`);

        // Wait for Consent Card #1, pause visibly, click Allow; then Consent Card #2, pause visibly, click Allow
        const flow = await cdp.eval(`(async () => {
          const start = Date.now();
          let approvals = 0;
          const seenTitles = [];
          while (Date.now() - start < 55000) {
            const allowBtn = [...document.querySelectorAll("#ns-msgs .ns-consent-actions button")]
              .find((b) => /^Allow$/i.test(b.textContent.trim()) && !b.disabled);
            if (allowBtn) {
              const card = allowBtn.closest(".ns-consent");
              const title = card?.querySelector(".ns-consent-title")?.textContent?.trim() || "";
              seenTitles.push(title);
              card?.scrollIntoView({ behavior: "instant", block: "center" });
              const msgsBox = document.getElementById("ns-msgs");
              if (msgsBox) msgsBox.scrollTop = msgsBox.scrollHeight;
              await new Promise((r) => setTimeout(r, 2600));
              allowBtn.click();
              approvals += 1;
              await new Promise((r) => setTimeout(r, 700));
              continue;
            }
            const turnActive = document.querySelector('.ns-inputbar')?.dataset.turnActive === "true";
            const botMsgs = [...document.querySelectorAll("#ns-msgs .ns-msg.bot:not(.ns-turn-status):not(.ns-consent)")];
            const lastText = (botMsgs[botMsgs.length - 1]?.innerText || botMsgs[botMsgs.length - 1]?.textContent || "").trim();
            if (approvals >= 2 && !turnActive && lastText.length > 80) {
              const lastBotEl = botMsgs[botMsgs.length - 1];
              const msgsBox = document.getElementById("ns-msgs");
              if (msgsBox && lastBotEl) {
                const delta = lastBotEl.getBoundingClientRect().top - msgsBox.getBoundingClientRect().top;
                msgsBox.scrollTop = Math.max(0, msgsBox.scrollTop + delta - 12);
              }
              return { ok: true, approvals, seenTitles, fullReply: lastText, replyPreview: lastText.slice(0, 260) };
            }
            await new Promise((r) => setTimeout(r, 300));
          }
          const botMsgs = [...document.querySelectorAll("#ns-msgs .ns-msg.bot:not(.ns-turn-status):not(.ns-consent)")];
          const fallbackText = (botMsgs[botMsgs.length - 1]?.innerText || botMsgs[botMsgs.length - 1]?.textContent || "").trim();
          return {
            ok: approvals >= 2 && fallbackText.length > 80,
            approvals,
            seenTitles,
            fullReply: fallbackText,
            replyPreview: fallbackText.slice(0, 260),
          };
        })()`);
        console.log("  scene3 live consent flow:", JSON.stringify({
          ok: flow.ok,
          approvals: flow.approvals,
          seenTitles: flow.seenTitles,
          replyLength: (flow.fullReply || "").length,
          replyPreview: flow.replyPreview,
        }));
        if (!flow.ok || flow.approvals < 2) {
          throw new Error(`Scene 3 live consent flow incomplete: ${JSON.stringify(flow)}`);
        }
        // Re-align scroll after UI settles so BOTH $20.07 and $46.88 quotes stay clearly readable in frame
        await new Promise((r) => setTimeout(r, 400));
        await cdp.eval(`(() => {
          const botMsgs = [...document.querySelectorAll("#ns-msgs .ns-msg.bot:not(.ns-turn-status):not(.ns-consent)")];
          const lastBotEl = botMsgs[botMsgs.length - 1];
          const msgsBox = document.getElementById("ns-msgs");
          if (msgsBox && lastBotEl) {
            const delta = lastBotEl.getBoundingClientRect().top - msgsBox.getBoundingClientRect().top;
            msgsBox.scrollTop = Math.max(0, msgsBox.scrollTop + delta - 12);
          }
        })()`);
        await new Promise((r) => setTimeout(r, 4800));

        // Strict verification of the FULL unmodified Scene 3 reply against ground-truth rules & deterministic quotes
        const allRules = JSON.parse(await readFile(path.join(REPO_ROOT, "data/dfam-design-rules.json"), "utf8")).rules;
        const verifiedRules = allRules.filter((r) => r.sourceMatchStatus === "found_in_source");
        const { WorkshopRules: PrintRules } = await import("../sites/print-workshop/js/workshop-rules.js");
        const { WorkshopRules: PrecisionRules } = await import("../sites/precision-workshop/js/workshop-rules.js");
        const { analyzeStlGeometry, SYNTHETIC_STL_SAMPLES } = await import("../sites/design-studio/js/stl-bounding-box.js");
        const lBracket = analyzeStlGeometry(SYNTHETIC_STL_SAMPLES.mounting_bracket_90x45x30.payload, { unit: "mm", orientationId: "+Z_UP" });
        const expectedPrintQuote = PrintRules.evaluatePrintabilityAndQuote({
          sizeXmm: 90, sizeYmm: 45, sizeZmm: 30, volumeCm3: 58.5, volumeReliable: true,
          orientationId: "+Z_UP", overhangAreaMm2: 0, supportVolumeCm3: 0, minWallThicknessMm: 10,
          materialId: "synthetic_polymer_standard", quantity: 1,
        });
        const expectedPrecisionQuote = PrecisionRules.evaluatePrintabilityAndQuote({
          sizeXmm: 90, sizeYmm: 45, sizeZmm: 30, volumeCm3: 58.5, volumeReliable: true,
          orientationId: "+Z_UP", overhangAreaMm2: 0, supportVolumeCm3: 0, minWallThicknessMm: 10,
          materialId: "synthetic_fine_polymer_hf", quantity: 1,
        });
        const statusContradictions = checkRuleStatusConsistency(flow.fullReply, allRules);
        const scene3Audit = auditReply({
          question: {
            id: "SCENE3_VIDEO_VERIFY",
            prompt: "Get synthetic printability quotes for the active part from both partner workshops and compare them.",
            mustMatch: ["20.07", "46.88", "SYNTHETIC DEMO QUOTE", "DFAM-FFF-WALL-MIN", "DFAM-LPBF-WALL-HYBRID"],
          },
          replyText: flow.fullReply,
          toolResults: [lBracket, expectedPrintQuote, expectedPrecisionQuote],
          verifiedRules,
          allRules,
        });
        await writeFile(
          path.join(outDir, "scene3-reply-audit.json"),
          JSON.stringify({
            expectedPrintTotal: expectedPrintQuote.syntheticQuote.totalPriceFormatted,
            expectedPrecisionTotal: expectedPrecisionQuote.syntheticQuote.totalPriceFormatted,
            audit: scene3Audit,
            statusContradictions,
            fullReply: flow.fullReply,
          }, null, 2) + "\n",
          "utf8",
        );
        if (!scene3Audit.passed || statusContradictions.length > 0) {
          throw new Error(
            `Scene 3 reply FAILED strict ground-truth audit (refusing to accept flawed recording): ${JSON.stringify({
              missingPatterns: scene3Audit.missingPatterns,
              ungroundedNumbers: scene3Audit.ungroundedNumbers,
              ruleStatusContradictions: statusContradictions,
            })}`,
          );
        }
      },
    });
    recorded.push({ ...DEMO_SCENES[2], durationSec: r3.measuredDurationSec });
    allScreenTexts.push(r3.screenText);
    console.log(`  scene3 done: ${r3.measuredDurationSec.toFixed(2)}s (${r3.frameCount} frames)`);

    // ---- SCENE 4 (20s): Open-Top Box fail-closed & Not retrieved SLA rule ----
    console.log("Recording scene4 (Open-Top Box fail-closed & Not retrieved rule)...");
    const r4 = await recordScene({
      cdp,
      scene: DEMO_SCENES[3],
      outDir,
      workDir,
      ffmpegBin,
      h264,
      actionFn: async () => {
        await smoothScrollTo("#workspace", 18, 40);
        await new Promise((r) => setTimeout(r, 1000));
        await cdp.eval(`(() => {
          const sel = document.getElementById("sample-select");
          sel.value = "open_top_box_40x30x20";
          document.getElementById("load-sample-btn").click();
        })()`);
        await new Promise((r) => setTimeout(r, 3800));
        // Scroll to DfAM Details and reveal DFAM-SLA-ESCAPE-HOLE-UNVERIFIED (Not retrieved)
        await cdp.eval(`(() => {
          const d = document.getElementById("rules-details");
          if (d) d.open = true;
          const rows = [...document.querySelectorAll("#design-rules-body tr")];
          const slaRow = rows.find((r) => r.textContent.includes("DFAM-SLA-ESCAPE-HOLE-UNVERIFIED"));
          if (slaRow) {
            const det = slaRow.querySelector("details");
            if (det) det.open = true;
            slaRow.scrollIntoView({ behavior: "instant", block: "center" });
          }
        })()`);
        await new Promise((r) => setTimeout(r, 4200));
      },
    });
    recorded.push({ ...DEMO_SCENES[3], durationSec: r4.measuredDurationSec });
    allScreenTexts.push(r4.screenText);
    console.log(`  scene4 done: ${r4.measuredDurationSec.toFixed(2)}s (${r4.frameCount} frames)`);

    // ---- SCENE 5 (16s): Additive Workshop, Precision Workshop, and Verified Facts Summary ----
    console.log("Recording scene5 (Two Workshop Origins & Verified Evidence Summary)...");
    const r5 = await recordScene({
      cdp,
      scene: DEMO_SCENES[4],
      outDir,
      workDir,
      ffmpegBin,
      h264,
      actionFn: async () => {
        await cdp.send("Page.navigate", { url: "http://localhost:8091/" });
        await new Promise((r) => setTimeout(r, 3400));
        await cdp.send("Page.navigate", { url: "http://[::1]:8093/" });
        await new Promise((r) => setTimeout(r, 3600));
        // Clean Cupertino closing evidence slide with ONLY verified repository numbers
        await cdp.eval(`(() => {
          document.body.innerHTML = \`
            <div style="min-height:100vh;background:#000;color:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display','Segoe UI',Roboto,sans-serif;display:flex;align-items:center;justify-content:center;padding:64px;">
              <div style="max-width:1280px;width:100%;">
                <p style="margin:0 0 14px;font-size:18px;font-weight:600;color:#2997ff;">Cognizant Open Agentic Web Challenge · Verified Evidence</p>
                <h1 style="margin:0 0 42px;font-size:56px;line-height:1.06;letter-spacing:-0.025em;font-weight:700;">Measured locally. Audited live.</h1>
                <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:24px;margin-bottom:40px;">
                  <div style="background:#161617;border:1px solid rgba(255,255,255,.14);border-radius:26px;padding:32px;">
                    <div style="font-size:15px;color:#a1a1a6;margin-bottom:10px;">Automated test suite</div>
                    <div style="font-size:48px;font-weight:700;margin-bottom:8px;">71 / 71</div>
                    <div style="font-size:16px;color:#a1a1a6;">Pass locally &amp; in clean clone · 100k triangles in 556 ms median</div>
                  </div>
                  <div style="background:#161617;border:1px solid rgba(255,255,255,.14);border-radius:26px;padding:32px;">
                    <div style="font-size:15px;color:#a1a1a6;margin-bottom:10px;">Live model audit (gemini-3.5-flash-lite)</div>
                    <div style="font-size:48px;font-weight:700;color:#30d158;margin-bottom:8px;">21 / 24</div>
                    <div style="font-size:16px;color:#a1a1a6;">3 runs · 0/24 status contradictions · 0/24 ungrounded numbers · live-audit-2026-12-10.md</div>
                  </div>
                  <div style="background:#161617;border:1px solid rgba(255,255,255,.14);border-radius:26px;padding:32px;">
                    <div style="font-size:15px;color:#a1a1a6;margin-bottom:10px;">Sourced open-access DfAM rules</div>
                    <div style="font-size:48px;font-weight:700;margin-bottom:8px;">17 + 1</div>
                    <div style="font-size:16px;color:#a1a1a6;">17 verbatim DOI matches · 1 honest not_retrieved entry</div>
                  </div>
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;border-top:1px solid rgba(255,255,255,.14);padding-top:24px;font-size:17px;color:#a1a1a6;">
                  <span>dfam-design-studio.pages.dev &nbsp;·&nbsp; dfam-print-workshop.pages.dev &nbsp;·&nbsp; dfam-precision-workshop.pages.dev</span>
                  <span style="color:#f5f5f7;font-weight:600;">MIT License · SYNTHETIC DEMO</span>
                </div>
              </div>
            </div>
          \`;
        })()`);
        await new Promise((r) => setTimeout(r, 7500));
      },
    });
    recorded.push({ ...DEMO_SCENES[4], durationSec: r5.measuredDurationSec });
    allScreenTexts.push(r5.screenText);
    console.log(`  scene5 done: ${r5.measuredDurationSec.toFixed(2)}s (${r5.frameCount} frames)`);

    // Security check: ensure real API key never appeared in any captured screen text!
    for (const txt of allScreenTexts) {
      if (apiKey && txt.includes(apiKey)) {
        throw new Error("SECURITY VIOLATION: API key appeared in captured DOM text!");
      }
    }

    // Concatenate silent preview MP4
    const concatPath = path.join(workDir, "preview-concat.txt");
    await writeFile(
      concatPath,
      recorded.map((s) => `file '${path.join(outDir, `${s.id}.mp4`).replace(/\\/g, "/")}'`).join("\n") + "\n",
      "utf8",
    );
    const previewMp4 = path.join(outDir, "preview-silent.mp4");
    const concatRes = spawnSync(
      ffmpegBin,
      ["-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", concatPath, "-c", "copy", "-movflags", "+faststart", previewMp4],
      { encoding: "utf8" },
    );
    if (concatRes.status !== 0) {
      throw new Error(`ffmpeg preview concat failed:\n${concatRes.stderr}`);
    }

    const totalSec = probeMediaDuration(ffmpegBin, previewMp4);
    const srtContent = buildSrtContent(recorded);
    const teleprompterMd = buildTeleprompterMd(recorded);
    const scenesJson = {
      schemaVersion: 1,
      resolution: `${WIDTH}x${HEIGHT}`,
      fps: 24,
      audio: "silent (record your own voice in video/voice/scene1.m4a .. scene5.m4a)",
      totalDurationSec: totalSec,
      underTwoMinutes: totalSec <= 120,
      scenes: recorded,
    };

    await writeFile(path.join(outDir, "subtitles.srt"), srtContent, "utf8");
    await writeFile(path.join(outDir, "teleprompter.md"), teleprompterMd, "utf8");
    await writeFile(path.join(outDir, "scenes.json"), JSON.stringify(scenesJson, null, 2) + "\n", "utf8");
    await writeFile(
      path.join(outDir, "voice/README.txt"),
      [
        "Place your own voiceover recordings here (no TTS):",
        "  scene1.m4a",
        "  scene2.m4a",
        "  scene3.m4a",
        "  scene4.m4a",
        "  scene5.m4a",
        "",
        "Read video/teleprompter.md while recording, then run:",
        "  node scripts/merge_voice.mjs",
        "",
      ].join("\n"),
      "utf8",
    );

    console.log("\n=== Silent Demo Video Pack Ready ===");
    console.log(`Directory     : ${outDir}`);
    console.log(`Silent preview: ${previewMp4} (${totalSec.toFixed(2)} s, ${totalSec <= 120 ? "OK <= 120s" : "EXCEEDS 120s"})`);
    for (const s of recorded) {
      console.log(`  ${s.id}.mp4: ${s.durationSec.toFixed(2)} s — ${s.title}`);
    }
    cdp.close();
  } finally {
    for (const s of servers) {
      try { s.close(); } catch {}
    }
    try { proxy?.server.close(); } catch {}
    try { chromeProc?.kill(); } catch {}
    await new Promise((r) => setTimeout(r, 800));
    try { await rm(workDir, { recursive: true, force: true }); } catch {}
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  await main();
}
