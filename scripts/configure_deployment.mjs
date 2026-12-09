/**
 * Configures local HTTP or production HTTPS origins consistently across all three
 * static agentic sites (design-studio, print-workshop, precision-workshop) and
 * rebuilds + validates every .network.json bundle via build_network.mjs.
 *
 * Fails closed BEFORE modifying any file if any URL is missing, a placeholder,
 * non-HTTPS in production mode, loopback in production mode, or duplicated.
 *
 * Usage:
 *   node scripts/configure_deployment.mjs --config config/deployment.local.json [--sites-dir sites] [--dry-run]
 */

import { readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "vendor/agentic-web/skills/agentify-website/scripts/build_network.mjs");
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isPlaceholder(str) {
  return /REPLACE_WITH|TODO|<|>|example\.com|example\.org|your-domain/i.test(str);
}

/**
 * Validate deployment config before touching any file on disk.
 *
 * @param {object} cfg
 * @returns {{environment: string, sites: Record<string, {origin: string, baseUrl: string}>}}
 */
export function validateDeploymentConfig(cfg) {
  if (!cfg || typeof cfg !== "object") {
    throw new Error("Deployment config must be a JSON object.");
  }
  const env = cfg.environment;
  if (env !== "local" && env !== "production") {
    throw new Error(`Deployment config 'environment' must be "local" or "production", got "${env}".`);
  }

  const fields = [
    ["designStudioUrl", "Design Studio"],
    ["printWorkshopUrl", "Print Workshop"],
    ["precisionWorkshopUrl", "Precision Workshop"],
  ];

  const seenOrigins = new Set();
  const parsed = {};

  for (const [key, label] of fields) {
    const raw = cfg[key];
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error(`Missing required deployment URL '${key}' (${label}).`);
    }
    if (isPlaceholder(raw)) {
      throw new Error(`Deployment URL '${key}' still contains a placeholder ("${raw}"). Replace it with a real origin before running.`);
    }
    let url;
    try {
      url = new URL(raw.trim());
    } catch {
      throw new Error(`Invalid URL for '${key}': "${raw}".`);
    }
    if (url.search || url.hash) {
      throw new Error(`Deployment URL '${key}' must not include query string or hash fragment.`);
    }
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error(`Deployment URL '${key}' must use http:// or https://.`);
    }
    if (env === "production") {
      if (url.protocol !== "https:") {
        throw new Error(`Production deployment requires https:// for '${key}', got "${raw}".`);
      }
      if (LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
        throw new Error(`Production deployment cannot use loopback host '${url.hostname}' in '${key}'.`);
      }
    }
    if (seenOrigins.has(url.origin)) {
      throw new Error(`Each site must occupy a distinct origin; duplicate origin "${url.origin}" in '${key}'.`);
    }
    seenOrigins.add(url.origin);
    const cleanPath = url.pathname.replace(/\/+$/, "");
    const baseUrl = `${url.origin}${cleanPath}`;
    parsed[key] = { origin: url.origin, baseUrl };
  }

  return { environment: env, sites: parsed };
}

/**
 * Apply validated deployment configuration across sitesDir and rebuild all three networks.
 */
export async function applyDeploymentConfig({ configPath, sitesDir = path.join(REPO_ROOT, "sites"), dryRun = false }) {
  const rawCfg = JSON.parse(await readFile(configPath, "utf8"));
  const validated = validateDeploymentConfig(rawCfg);

  const studio = validated.sites.designStudioUrl;
  const printWs = validated.sites.printWorkshopUrl;
  const precisionWs = validated.sites.precisionWorkshopUrl;

  const printNetworkUrl = `${printWs.baseUrl}/print_workshop_assistant`;
  const precisionNetworkUrl = `${precisionWs.baseUrl}/precision_workshop_assistant`;

  const plannedWrites = [];
  const queueWrite = (filePath, content) => plannedWrites.push({ filePath, content });

  const studioDir = path.join(sitesDir, "design-studio");
  const printDir = path.join(sitesDir, "print-workshop");
  const precisionDir = path.join(sitesDir, "precision-workshop");

  // 1. Update Design Studio manifest, HOCON, links.json, partner-workshops.json, index.html
  const studioManifestPath = path.join(studioDir, "agent-manifest.json");
  const studioManifest = JSON.parse(await readFile(studioManifestPath, "utf8"));
  studioManifest.allowed_peers = [printWs.origin, precisionWs.origin];
  queueWrite(studioManifestPath, JSON.stringify(studioManifest, null, 2) + "\n");

  const studioHoconPath = path.join(studioDir, "design_studio_assistant.hocon");
  let studioHocon = await readFile(studioHoconPath, "utf8");
  studioHocon = studioHocon.replace(
    /"link_labels":\s*\{[\s\S]*?\}/,
    `"link_labels": {\n        ${JSON.stringify(printNetworkUrl)}: "Synthetic Additive Workshop",\n        ${JSON.stringify(precisionNetworkUrl)}: "Synthetic Precision Workshop"\n    }`,
  );
  studioHocon = studioHocon.replace(
    /"tools":\s*\[\s*\n\s*"https?:\/\/[^"\n]+",\s*\n\s*"https?:\/\/[^"\n]+"\s*\n\s*\]/,
    `"tools": [\n                ${JSON.stringify(printNetworkUrl)},\n                ${JSON.stringify(precisionNetworkUrl)}\n            ]`,
  );
  queueWrite(studioHoconPath, studioHocon);

  const studioLinksPath = path.join(studioDir, "links.json");
  const studioLinks = { version: 1, networks: { design_studio_assistant: {} } };
  queueWrite(studioLinksPath, JSON.stringify(studioLinks, null, 2) + "\n");

  const partnersJsonPath = path.join(studioDir, "partner-workshops.json");
  const partnersJson = JSON.parse(await readFile(partnersJsonPath, "utf8"));
  for (const ws of partnersJson.workshops || []) {
    if (ws.id === "print-workshop") {
      ws.siteUrl = `${printWs.baseUrl}/`;
      ws.networkUrl = printNetworkUrl;
    } else if (ws.id === "precision-workshop") {
      ws.siteUrl = `${precisionWs.baseUrl}/`;
      ws.networkUrl = precisionNetworkUrl;
    }
  }
  queueWrite(partnersJsonPath, JSON.stringify(partnersJson, null, 2) + "\n");

  const studioHtmlPath = path.join(studioDir, "index.html");
  let studioHtml = await readFile(studioHtmlPath, "utf8");
  studioHtml = studioHtml
    .replace(/(<a\s+id="workshop-link"\s+href=")[^"]*(")/, `$1${printWs.baseUrl}/$2`)
    .replace(/(<a\s+id="precision-workshop-link"\s+href=")[^"]*(")/, `$1${precisionWs.baseUrl}/$2`);
  queueWrite(studioHtmlPath, studioHtml);

  // 2. Update both workshops (bridge CALLERS, workshop-config.json, links.json)
  for (const [wsDir, netName, wsTarget] of [
    [printDir, "print_workshop_assistant", printWs],
    [precisionDir, "precision_workshop_assistant", precisionWs],
  ]) {
    const bridgePath = path.join(wsDir, "bridge/bridge-actions.js");
    let bridgeSrc = await readFile(bridgePath, "utf8");
    bridgeSrc = bridgeSrc.replace(
      /static CALLERS = \[[\s\S]*?\];/,
      `static CALLERS = ${JSON.stringify([studio.origin], null, 2).replace(/\n/g, "\n  ")};`,
    );
    queueWrite(bridgePath, bridgeSrc);

    const cfgPath = path.join(wsDir, "workshop-config.json");
    const wsCfg = JSON.parse(await readFile(cfgPath, "utf8"));
    wsCfg.workshopUrl = `${wsTarget.baseUrl}/`;
    queueWrite(cfgPath, JSON.stringify(wsCfg, null, 2) + "\n");

    const wsLinksPath = path.join(wsDir, "links.json");
    queueWrite(wsLinksPath, JSON.stringify({ version: 1, networks: { [netName]: {} } }, null, 2) + "\n");
  }

  if (dryRun) {
    return {
      environment: validated.environment,
      dryRun: true,
      filesToUpdate: plannedWrites.map((w) => path.relative(REPO_ROOT, w.filePath)),
    };
  }

  for (const { filePath, content } of plannedWrites) {
    await writeFile(filePath, content, "utf8");
  }

  // 3. Rebuild and --check all three sites
  const targets = [
    [path.join(printDir, "print_workshop_assistant.hocon"), path.join(printDir, "agent-manifest.json")],
    [path.join(precisionDir, "precision_workshop_assistant.hocon"), path.join(precisionDir, "agent-manifest.json")],
    [path.join(studioDir, "design_studio_assistant.hocon"), studioManifestPath],
  ];

  const checks = [];
  for (const [hocon, manifest] of targets) {
    const bRes = spawnSync(process.execPath, [BUILD_SCRIPT, hocon, "--manifest", manifest], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    if (bRes.status !== 0) {
      throw new Error(`build_network.mjs failed for ${hocon}:\n${bRes.stdout}\n${bRes.stderr}`);
    }
    if (/WARNING:/i.test(bRes.stdout + bRes.stderr)) {
      throw new Error(`build_network.mjs warning for ${hocon}:\n${bRes.stdout}\n${bRes.stderr}`);
    }
    const cRes = spawnSync(process.execPath, [BUILD_SCRIPT, hocon, "--manifest", manifest, "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    if (cRes.status !== 0) {
      throw new Error(`build_network.mjs --check failed for ${hocon}:\n${cRes.stdout}\n${cRes.stderr}`);
    }
    if (/WARNING:/i.test(cRes.stdout + cRes.stderr)) {
      throw new Error(`build_network.mjs --check warning for ${hocon}:\n${cRes.stdout}\n${cRes.stderr}`);
    }
    checks.push({
      site: path.basename(path.dirname(hocon)),
      status: cRes.status,
      stdout: cRes.stdout.trim(),
    });
  }

  return {
    environment: validated.environment,
    dryRun: false,
    updatedFiles: plannedWrites.map((w) => path.relative(REPO_ROOT, w.filePath)),
    checks,
    origins: {
      designStudio: studio.origin,
      printWorkshop: printWs.origin,
      precisionWorkshop: precisionWs.origin,
    },
  };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  let configPath = null;
  let sitesDir = path.join(REPO_ROOT, "sites");
  let dryRun = false;
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (a === "--config") configPath = path.resolve(process.argv[++i]);
    else if (a === "--sites-dir") sitesDir = path.resolve(process.argv[++i]);
    else if (a === "--dry-run") dryRun = true;
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!configPath) {
    throw new Error("Usage: configure_deployment.mjs --config <path> [--sites-dir sites] [--dry-run]");
  }
  const summary = await applyDeploymentConfig({ configPath, sitesDir, dryRun });
  console.log(`Configured (${summary.environment}): ${summary.updatedFiles?.length || summary.filesToUpdate.length} file(s).`);
}
