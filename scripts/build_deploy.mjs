/**
 * Builds self-contained upload-ready static deployment bundles under dist/<site>/
 * for all three sites (design-studio, print-workshop, precision-workshop) with
 * production (or explicitly supplied) origins applied, _headers intact, and
 * dev-only files (tests/, vendor/, *.hocon, .env*, Turkish notes) excluded.
 *
 * Fails closed BEFORE modifying outDir if the config contains placeholders,
 * non-HTTPS production origins, loopback production origins, or duplicates.
 * Never modifies tracked sites/.
 *
 * Usage:
 *   node scripts/build_deploy.mjs [--config config/deployment.production.json] [--out dist]
 */

import { cp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { applyDeploymentConfig, validateDeploymentConfig } from "./configure_deployment.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_PROD_CONFIG = path.join(REPO_ROOT, "config/deployment.production.json");
const SITE_NAMES = ["design-studio", "print-workshop", "precision-workshop"];
const EXCLUDED_BASENAMES = new Set([
  "tests",
  "vendor",
  ".git",
  ".gitignore",
  ".gitattributes",
  ".env",
  "CLAUDE.md",
  "KURALLAR.md",
  "MIMARI.md",
]);

function shouldCopyEntry(srcPath) {
  const base = path.basename(srcPath);
  if (EXCLUDED_BASENAMES.has(base)) return false;
  if (/^\.env(\.|$)/i.test(base) && base !== ".env.example") return false;
  if (/^(?:NOTLAR|RAPOR|PLAN|OZET).*\.md$/i.test(base)) return false;
  if (/\.tr\.md$/i.test(base)) return false;
  return true;
}

/**
 * Copy all three sites into outDir/<site>/, apply validated deployment origins,
 * run build_network --check, strip *.hocon sources, and verify _headers & zero loopback leaks.
 */
export async function buildDeployDist({
  configPath = DEFAULT_PROD_CONFIG,
  outDir = path.join(REPO_ROOT, "dist"),
} = {}) {
  if (!configPath) {
    throw new Error("buildDeployDist requires configPath.");
  }
  const absConfig = path.resolve(configPath);
  const absOut = path.resolve(outDir);

  // Fail closed before touching outDir
  const rawCfg = JSON.parse(await readFile(absConfig, "utf8"));
  const validated = validateDeploymentConfig(rawCfg);

  await rm(absOut, { recursive: true, force: true });
  await mkdir(absOut, { recursive: true });

  for (const site of SITE_NAMES) {
    const srcSite = path.join(REPO_ROOT, "sites", site);
    const dstSite = path.join(absOut, site);
    await cp(srcSite, dstSite, {
      recursive: true,
      filter: (src) => shouldCopyEntry(src),
    });
  }

  const applied = await applyDeploymentConfig({
    configPath: absConfig,
    sitesDir: absOut,
    dryRun: false,
  });

  // Remove source *.hocon files after build_network.mjs --check verified the compiled bundles
  for (const site of SITE_NAMES) {
    const dstSite = path.join(absOut, site);
    const entries = await readdir(dstSite, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isFile() && ent.name.endsWith(".hocon")) {
        await rm(path.join(dstSite, ent.name));
      }
    }

    const headersStat = await stat(path.join(dstSite, "_headers"));
    if (!headersStat.isFile()) {
      throw new Error(`Missing _headers in ${dstSite}`);
    }
  }

  if (validated.environment === "production") {
    const loopbackPattern = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|::1)(?::\d+)?/i;
    for (const site of SITE_NAMES) {
      const dstSite = path.join(absOut, site);
      for (const rel of await listFilesRecursive(dstSite)) {
        if (rel.startsWith("runtime/")) continue;
        if (
          rel === "index.html"
          || rel === "agent-manifest.json"
          || rel === "partner-workshops.json"
          || rel === "workshop-config.json"
          || rel === "links.json"
          || rel === "bridge/bridge-actions.js"
          || rel.endsWith(".network.json")
          || rel.startsWith(".well-known/")
        ) {
          const content = await readFile(path.join(dstSite, rel), "utf8");
          if (loopbackPattern.test(content)) {
            throw new Error(`Production deploy bundle ${site}/${rel} still references a loopback URL.`);
          }
        }
      }
    }
  }

  return {
    outDir: absOut,
    environment: applied.environment,
    origins: applied.origins,
    checks: applied.checks,
    sites: SITE_NAMES,
  };
}

async function listFilesRecursive(dir, prefix = "") {
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const ent of entries) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...(await listFilesRecursive(full, rel)));
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  let configPath = DEFAULT_PROD_CONFIG;
  let outDir = path.join(REPO_ROOT, "dist");
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (a === "--config") configPath = process.argv[++i];
    else if (a === "--out") outDir = process.argv[++i];
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!configPath) {
    throw new Error("Usage: node scripts/build_deploy.mjs [--config config/deployment.production.json] [--out dist]");
  }
  const summary = await buildDeployDist({ configPath, outDir });
  console.log(
    `Built deploy bundle (${summary.environment}) at ${path.relative(REPO_ROOT, summary.outDir) || summary.outDir}: ${summary.sites.join(", ")}`,
  );
  for (const check of summary.checks || []) {
    const lines = check.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const okLine = lines.find((l) => /^OK:/i.test(l)) || lines[0] || "OK";
    console.log(`build_network.mjs --check [${check.site}]: ${okLine}`);
  }
}
