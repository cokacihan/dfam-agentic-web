/**
 * Local keyless OpenAI-compatible STUB router for manual browser testing of consent cards,
 * cross-origin bridges, and tool-call wiring without any external AI API key.
 *
 * WARNING: Returns scripted deterministic STUB replies ONLY — NOT an AI model.
 * Sets `X-Nsdeploy-LLM-Route: mock` and `"model": "neuro-san-mock-dev-stub"` so the
 * unmodified official runtime shows its amber "MOCK LLM — no real model" badge.
 *
 * Usage:
 *   node scripts/dev_stub_router.mjs [--host 127.0.0.1] [--port 8787]
 */

import http from "node:http";
import path from "node:path";

const STUB_PREFIX = "[STUB — scripted local replies, NOT a real AI model]";
const MOCK_MODEL_ID = "neuro-san-mock-dev-stub";

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Expose-Headers": "X-Nsdeploy-LLM-Route",
    "X-Nsdeploy-LLM-Route": "mock",
    "Cache-Control": "no-store",
    ...extra,
  };
}

function sendJson(res, status, payload) {
  res.writeHead(status, corsHeaders({ "Content-Type": "application/json; charset=utf-8" }));
  res.end(JSON.stringify(payload));
}

function sendSse(res, { content = "", toolCalls = [] } = {}) {
  res.writeHead(200, corsHeaders({ "Content-Type": "text/event-stream; charset=utf-8" }));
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
  res.write(`data: ${JSON.stringify({ model: MOCK_MODEL_ID, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ model: MOCK_MODEL_ID, choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length ? "tool_calls" : "stop" }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function extractCurrentTurnMessages(messages = []) {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const userText = lastUserIdx >= 0 ? String(messages[lastUserIdx]?.content || "") : "";
  const turnToolMsgs = (lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages).filter((m) => m?.role === "tool");
  return { userText, turnToolMsgs };
}

function safeParseJson(raw) {
  try {
    return JSON.parse(String(raw || "{}"));
  } catch {
    return null;
  }
}

function compactPartnerRequest(state, qty) {
  const a = state?.activePart?.analysis;
  const s = a?.selectedOrientation;
  const v = a?.volume;
  if (!a || !s || !v) return `Quote synthetic active part qty=${qty}`;
  const wall = a.wallThickness?.available && typeof a.wallThickness.minWallThicknessMm === "number"
    ? ` wall=${a.wallThickness.minWallThicknessMm}`
    : "";
  const req = `${s.id} ${s.orientedSizeMm.x}x${s.orientedSizeMm.y}x${s.orientedSizeMm.z}mm vol=${v.volumeReliable ? v.volumeCm3 : 0} reliable=${Boolean(v.volumeReliable)} ovh=${s.overhangAreaMm2} sup=${s.supportVolumeCm3 ?? 0}${wall} qty=${qty}`;
  return req.length <= 138 ? req : req.slice(0, 138);
}

function pickSampleId(userText) {
  const t = userText.toLowerCase();
  if (/bracket|l-bracket|mounting/.test(t)) return "mounting_bracket_90x45x30";
  if (/open[- ]?box|open[- ]?top/.test(t)) return "open_top_box_40x30x20";
  if (/beam|oversized|320/.test(t)) return "oversized_beam_320x80x60";
  if (/cylinder|hollow/.test(t)) return "hollow_cylinder_40x30";
  if (/plate|perforated/.test(t)) return "perforated_plate_80x50x10";
  if (/cube|calibration/.test(t)) return "calibration_cube_20mm";
  return null;
}

function parsePeerQuoteArgs(requestText, tools = []) {
  const evalTool = tools.find((t) => t?.function?.name === "website_evaluate_printability_quote");
  const materialEnum = evalTool?.function?.parameters?.properties?.materialId?.enum || [];
  const defaultMaterial = materialEnum[0];

  const orientMatch = requestText.match(/([+-]?[XYZ]_UP)/);
  const dimsMatch = requestText.match(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)/i);
  const volMatch = requestText.match(/vol\s*=\s*(\d+(?:\.\d+)?)/i);
  const relMatch = requestText.match(/reliable\s*=\s*(true|false)/i);
  const ovhMatch = requestText.match(/ovh\s*=\s*(\d+(?:\.\d+)?)/i);
  const supMatch = requestText.match(/sup\s*=\s*(\d+(?:\.\d+)?)/i);
  const wallMatch = requestText.match(/wall\s*=\s*(\d+(?:\.\d+)?)/i);
  const qtyMatch = requestText.match(/qty\s*=\s*(\d+)/i);

  const args = {
    sizeXmm: dimsMatch ? Number(dimsMatch[1]) : 20,
    sizeYmm: dimsMatch ? Number(dimsMatch[2]) : 20,
    sizeZmm: dimsMatch ? Number(dimsMatch[3]) : 20,
    volumeCm3: volMatch ? Number(volMatch[1]) : 8,
    volumeReliable: relMatch ? relMatch[1].toLowerCase() === "true" : true,
    orientationId: orientMatch ? orientMatch[1] : "+Z_UP",
    overhangAreaMm2: ovhMatch ? Number(ovhMatch[1]) : 0,
    supportVolumeCm3: supMatch ? Number(supMatch[1]) : 0,
    quantity: qtyMatch ? Math.max(1, Math.min(100, Number(qtyMatch[1]))) : 1,
  };
  if (wallMatch) args.minWallThicknessMm = Number(wallMatch[1]);
  if (defaultMaterial) args.materialId = defaultMaterial;
  return args;
}

function chooseStubResponse(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const toolNames = new Set(tools.map((t) => t?.function?.name).filter(Boolean));
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const { userText, turnToolMsgs } = extractCurrentTurnMessages(messages);
  const lower = userText.toLowerCase();

  // Peer workshop agent
  if (!toolNames.has("website_get_design_state") && toolNames.has("website_evaluate_printability_quote")) {
    if (turnToolMsgs.length === 0) {
      return {
        toolCalls: [{
          id: "stub_ws_eval",
          name: "website_evaluate_printability_quote",
          arguments: parsePeerQuoteArgs(userText, tools),
        }],
      };
    }
    const ev = safeParseJson(turnToolMsgs[0].content)?.result;
    if (!ev) {
      return { content: `${STUB_PREFIX} Peer tool error: ${turnToolMsgs[0].content}` };
    }
    const wr = ev.designRuleChecks?.minWallRule;
    return {
      content: `${STUB_PREFIX} ${ev.workshopName} — printable=${ev.printable}, envelope=${ev.envelopeLimitMm.x}x${ev.envelopeLimitMm.y}x${ev.envelopeLimitMm.z} mm, trueVolumeCm3=${ev.trueVolumeCm3}, orientation=${ev.orientationId}, wallRule=${wr?.ruleId || ""} (${wr?.sourceMatchLabel || ""}; evidence=${wr?.evidenceType || ""}; scope=${wr?.scope || ""}), total=${ev.syntheticQuote?.totalPriceFormatted || "null"}, label=${ev.syntheticQuote?.quoteLabel || "NO QUOTE"}${ev.issues?.length ? `, issues=[${ev.issues.join("; ")}]` : ""}`,
    };
  }

  // Design Studio caller agent
  const isOutOfScope = /\b(g-?code|toolpath|laser|watt|scan speed|hatch|temperature|real.*order|shipping|repair.*mesh)\b/i.test(lower);
  const sampleSwitch = /\b(load|switch|select|choose)\b/i.test(lower) ? pickSampleId(lower) : null;
  const isRulesQuery = /\b(dfam|rule|sla|drainage|escape|bore|bridge|clearance|channel|groove)\b/i.test(lower);
  const isWorkshopQuery = /\b(compare|quote|workshop|printable|printability|both|precision)\b/i.test(lower);

  if (isOutOfScope) {
    if (turnToolMsgs.length === 0) {
      return { toolCalls: [{ id: "stub_state", name: "website_get_design_state", arguments: {} }] };
    }
    const state = safeParseJson(turnToolMsgs[0].content)?.result;
    const links = (state?.partnerWorkshops || []).map((w) => `${w.name}: ${w.url}`).join(" | ");
    return {
      content: `${STUB_PREFIX} This site cannot generate G-code, recommend laser power or scan speed, repair meshes, or place real manufacturing orders. Deterministic browser geometry inspection and synthetic partner quote estimates are available at: ${links}`,
    };
  }

  if (sampleSwitch && toolNames.has("website_select_sample_stl")) {
    if (turnToolMsgs.length === 0) {
      return { toolCalls: [{ id: "stub_sample", name: "website_select_sample_stl", arguments: { sampleId: sampleSwitch } }] };
    }
    const part = safeParseJson(turnToolMsgs[0].content)?.result?.activePart;
    const a = part?.analysis;
    return {
      content: a
        ? `${STUB_PREFIX} Loaded ${part.id}: size=${a.sizeMm.x}x${a.sizeMm.y}x${a.sizeMm.z} mm, watertight=${a.watertightness.isWatertight}, volumeReliable=${a.volume.volumeReliable}, volumeCm3=${a.volume.volumeCm3}, minWallThicknessMm=${a.wallThickness.minWallThicknessMm}, recommended=${a.recommendedOrientationId}.`
        : `${STUB_PREFIX} ${turnToolMsgs[0].content}`,
    };
  }

  if (isRulesQuery && toolNames.has("website_get_design_rules")) {
    if (turnToolMsgs.length === 0) {
      return { toolCalls: [{ id: "stub_rules", name: "website_get_design_rules", arguments: {} }] };
    }
    const rules = safeParseJson(turnToolMsgs[0].content)?.result?.rules || [];
    if (/\b(sla|dlp|drainage|escape)\b/i.test(lower)) {
      const unv = rules.find((r) => r.id === "DFAM-SLA-ESCAPE-HOLE-UNVERIFIED");
      return {
        content: `${STUB_PREFIX} ${unv?.id || "DFAM-SLA-ESCAPE-HOLE-UNVERIFIED"} has sourceMatchStatus=${unv?.sourceMatchStatus || "not_retrieved"} (value=${unv?.value ?? "null"}): no open-access SLA drainage hole source was retrieved, so no numeric limit can be provided.`,
      };
    }
    const matched = rules
      .filter((r) => r.sourceMatchStatus === "found_in_source")
      .slice(0, 3)
      .map((r) => `${r.id} (${r.operator} ${r.value} ${r.unit}, evidenceType=${r.evidenceType}, scope=${r.scope}, ${r.doiOrUrl})`);
    return {
      content: `${STUB_PREFIX} Found in source rules sample: ${matched.join("; ")}.`,
    };
  }

  if (isWorkshopQuery) {
    if (turnToolMsgs.length === 0) {
      return { toolCalls: [{ id: "stub_state", name: "website_get_design_state", arguments: {} }] };
    }
    if (turnToolMsgs.length === 1) {
      const state = safeParseJson(turnToolMsgs[0].content)?.result;
      const qtyMatch = lower.match(/\b(\d+)\s*(?:units?|qty|pcs?|pieces?)\b/);
      const qty = qtyMatch ? Math.max(1, Math.min(100, Number(qtyMatch[1]))) : 1;
      const reqStr = compactPartnerRequest(state, qty);
      const calls = [];
      const wantCompare = /\b(compare|both|all)\b/i.test(lower);
      if ((wantCompare || !/\bprecision\b/i.test(lower)) && toolNames.has("print_workshop_assistant")) {
        calls.push({ id: "stub_print_ws", name: "print_workshop_assistant", arguments: { request: reqStr } });
      }
      if ((wantCompare || /\bprecision\b/i.test(lower)) && toolNames.has("precision_workshop_assistant")) {
        calls.push({ id: "stub_precision_ws", name: "precision_workshop_assistant", arguments: { request: reqStr } });
      }
      if (calls.length > 0) return { toolCalls: calls };
    }
    const state = safeParseJson(turnToolMsgs[0].content)?.result;
    const links = Object.fromEntries((state?.partnerWorkshops || []).map((w) => [w.name, w.url]));
    const peerSummaries = turnToolMsgs.slice(1).map((m) => {
      const parsed = safeParseJson(m.content);
      return parsed?.text || m.content;
    });
    return {
      content: `${STUB_PREFIX}\n${peerSummaries.join("\n")}\nLinks: ${JSON.stringify(links)}`,
    };
  }

  if (turnToolMsgs.length === 0) {
    return { toolCalls: [{ id: "stub_state", name: "website_get_design_state", arguments: {} }] };
  }
  const state = safeParseJson(turnToolMsgs[0].content)?.result;
  const part = state?.activePart;
  const a = part?.analysis;
  if (!a) return { content: `${STUB_PREFIX} Active state: ${turnToolMsgs[0].content.slice(0, 400)}` };
  return {
    content: `${STUB_PREFIX} Active part "${part.id}": size=${a.sizeMm.x}x${a.sizeMm.y}x${a.sizeMm.z} mm (${a.boundsInSelectedUnit.unit}), watertight=${a.watertightness.isWatertight}, volumeReliable=${a.volume.volumeReliable}, volumeCm3=${a.volume.volumeCm3}, minWallThicknessMm=${a.wallThickness.minWallThicknessMm}, selectedOrientation=${a.selectedOrientationId}, layerCount=${a.layerCount} at ${a.nominalSliceStepMm} mm synthetic step.`,
  };
}

/**
 * Create and start the local CORS-enabled STUB OpenAI-compatible router.
 */
export async function createDevStubRouter({ host = "127.0.0.1", port = 8787 } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders());
        res.end();
        return;
      }
      const pathname = new URL(req.url || "/", `http://${host}`).pathname;
      if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
        sendJson(res, 200, {
          object: "list",
          data: [
            { id: MOCK_MODEL_ID, object: "model" },
            { id: "alibaba/qwen3.8-flash", object: "model" },
          ],
        });
        return;
      }
      if (req.method === "GET" && pathname === "/") {
        sendJson(res, 200, {
          warning: STUB_PREFIX,
          endpoints: ["/v1/models", "/v1/chat/completions"],
          dummyApiKey: "stub-local-only",
        });
        return;
      }
      if (req.method === "POST" && /\/chat\/completions\/?$/.test(pathname)) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = safeParseJson(Buffer.concat(chunks).toString("utf8"));
        if (!body) {
          sendJson(res, 400, { error: { message: "Invalid JSON body." } });
          return;
        }
        const reply = chooseStubResponse(body);
        sendSse(res, reply);
        return;
      }
      sendJson(res, 404, { error: { message: `Not found: ${pathname}` } });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: { message: String(err?.message || err) } });
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const shownHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const baseUrl = `http://${shownHost}:${actualPort}/v1`;
  return {
    server,
    baseUrl,
    port: actualPort,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  let host = "127.0.0.1";
  let port = 8787;
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (a === "--host") host = process.argv[++i];
    else if (a === "--port") port = Number(process.argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  const srv = await createDevStubRouter({ host, port });
  console.log("========================================================================");
  console.log("WARNING: DEV STUB ROUTER — SCRIPTED REPLIES ONLY (NOT AN AI MODEL)");
  console.log(`Provider URL : ${srv.baseUrl}`);
  console.log("Dummy API Key: stub-local-only");
  console.log("Header       : X-Nsdeploy-LLM-Route: mock (shows MOCK LLM badge in UI)");
  console.log("========================================================================");
}
