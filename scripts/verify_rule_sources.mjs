/**
 * Verifies verbatim excerpts and DOIs in data/dfam-design-rules.json against full-text JATS XML
 * fetched from NCBI PubMed Central (E-utilities efetch.fcgi).
 *
 * Pure helpers are exported for offline unit tests; running as a CLI fetches live PMC XML
 * (requiring network access) and optionally writes a Markdown verification report (--out).
 *
 * Usage:
 *   node scripts/verify_rule_sources.mjs [--rules data/dfam-design-rules.json] [--out docs/RULE_SOURCE_VERIFICATION.md]
 */

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_RULES_PATH = path.join(REPO_ROOT, "data/dfam-design-rules.json");
const VALID_EVIDENCE_TYPES = new Set(["primary_experiment", "secondary_compilation", "design_choice"]);
const VALID_SCOPES = new Set(["general_process_guideline", "study_specific_benchmark", "single_study_observation"]);

/**
 * Normalize NCBI PMC JATS XML into searchable plain text without inserting artificial spaces
 * inside inline MathML/xref tokens (such as "400 μm" or "[9,10]").
 *
 * @param {string} xml
 * @returns {string}
 */
export function normalizeJatsXml(xml) {
  return String(xml || "")
    .replace(/<\/?(?:inline-formula|mml:[\w-]+|xref|italic|bold|sup|sub|sc|monospace|roman|underline|overline|named-content|styled-content|ext-link|uri)\b[^>]*>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extract canonical article DOI from JATS XML header metadata.
 *
 * @param {string} xml
 * @returns {string|null}
 */
export function extractDoiFromJatsXml(xml) {
  const m = String(xml || "").match(/<article-id[^>]*pub-id-type=["']doi["'][^>]*>([^<]+)<\/article-id>/i);
  return m ? m[1].trim() : null;
}

/**
 * Verify every rule's schema invariants, DOIs, and verbatim substrings against normalized
 * source texts keyed by PMCID (`fetchedByPmcid[pmcid] = { doi, text }`).
 *
 * @param {object} rulesDoc
 * @param {Record<string, { doi: string|null, text: string }>} fetchedByPmcid
 * @returns {object}
 */
export function verifyRulesAgainstTexts(rulesDoc, fetchedByPmcid) {
  const rules = Array.isArray(rulesDoc?.rules) ? rulesDoc.rules : [];
  const failures = [];
  const perSourceResults = [];
  const evidenceBreakdown = {
    primary_experiment: 0,
    secondary_compilation: 0,
    design_choice: 0,
    none: 0,
  };
  const scopeBreakdown = {
    general_process_guideline: 0,
    study_specific_benchmark: 0,
    single_study_observation: 0,
    not_retrieved: 0,
  };

  let foundInSourceCount = 0;
  let notRetrievedCount = 0;
  let totalSourcesChecked = 0;
  let verbatimChecked = 0;
  let verbatimPassed = 0;
  let paraphraseCount = 0;
  let doiChecked = 0;
  let doiPassed = 0;

  for (const rule of rules) {
    if (rule.sourceMatchStatus === "not_retrieved") {
      notRetrievedCount += 1;
      evidenceBreakdown.none += 1;
      scopeBreakdown.not_retrieved += 1;
      if (rule.value !== null || rule.operator !== null || (rule.sources && rule.sources.length > 0)) {
        failures.push(`${rule.id}: not_retrieved rule must have value=null, operator=null, and empty sources[].`);
      }
      continue;
    }

    if (rule.sourceMatchStatus !== "found_in_source") {
      failures.push(`${rule.id}: unexpected sourceMatchStatus="${rule.sourceMatchStatus}".`);
      continue;
    }

    foundInSourceCount += 1;
    if (VALID_EVIDENCE_TYPES.has(rule.evidenceType)) {
      evidenceBreakdown[rule.evidenceType] += 1;
    } else {
      failures.push(`${rule.id}: invalid evidenceType="${rule.evidenceType}".`);
    }
    if (VALID_SCOPES.has(rule.scope)) {
      scopeBreakdown[rule.scope] += 1;
    } else {
      failures.push(`${rule.id}: invalid scope="${rule.scope}".`);
    }

    for (const reqField of ["material", "process", "condition", "testConditions"]) {
      if (typeof rule[reqField] !== "string" || !rule[reqField].trim()) {
        failures.push(`${rule.id}: missing non-empty "${reqField}".`);
      }
    }

    const sources = Array.isArray(rule.sources) ? rule.sources : [];
    if (sources.length === 0) {
      failures.push(`${rule.id}: found_in_source rule must list >=1 entry in sources[].`);
      continue;
    }

    if (rule.excerptType === "verbatim") {
      if (rule.sourceExcerptNote !== sources[0].excerpt) {
        failures.push(`${rule.id}: sourceExcerptNote does not match sources[0].excerpt verbatim.`);
      }
    } else if (rule.excerptType === "paraphrase") {
      if (!String(rule.sourceExcerptNote || "").startsWith("[Paraphrase]")) {
        failures.push(`${rule.id}: paraphrase rule must prefix sourceExcerptNote with "[Paraphrase]".`);
      }
    } else {
      failures.push(`${rule.id}: found_in_source rule must set excerptType to "verbatim" or "paraphrase".`);
    }

    for (const src of sources) {
      totalSourcesChecked += 1;
      const fetched = fetchedByPmcid[src.pmcid];
      if (!fetched || !fetched.text) {
        failures.push(`${rule.id} (${src.pmcid}): missing fetched source text.`);
        perSourceResults.push({
          ruleId: rule.id,
          pmcid: src.pmcid,
          section: src.section,
          excerptType: src.excerptType,
          doiMatched: false,
          excerptMatched: false,
          excerptLength: String(src.excerpt || "").length,
        });
        continue;
      }

      doiChecked += 1;
      const expectedDoi = String(src.doiOrUrl || "").replace(/^https?:\/\/doi\.org\//i, "").trim().toLowerCase();
      const actualDoi = String(fetched.doi || "").trim().toLowerCase();
      const doiMatched = Boolean(expectedDoi && actualDoi && expectedDoi === actualDoi);
      if (doiMatched) {
        doiPassed += 1;
      } else {
        failures.push(`${rule.id} (${src.pmcid}): DOI mismatch expected="${expectedDoi}" actual="${actualDoi}".`);
      }

      let excerptMatched = false;
      if (src.excerptType === "verbatim") {
        verbatimChecked += 1;
        excerptMatched = Boolean(src.excerpt && fetched.text.includes(src.excerpt));
        if (excerptMatched) {
          verbatimPassed += 1;
        } else {
          failures.push(`${rule.id} (${src.pmcid}): verbatim excerpt not found as exact substring: ${JSON.stringify(src.excerpt)}`);
        }
      } else if (src.excerptType === "paraphrase") {
        paraphraseCount += 1;
        excerptMatched = String(src.excerpt || "").startsWith("[Paraphrase]");
        if (!excerptMatched) {
          failures.push(`${rule.id} (${src.pmcid}): paraphrase excerpt must start with "[Paraphrase]".`);
        }
      } else {
        failures.push(`${rule.id} (${src.pmcid}): invalid source excerptType="${src.excerptType}".`);
      }

      perSourceResults.push({
        ruleId: rule.id,
        pmcid: src.pmcid,
        section: src.section,
        evidenceType: src.evidenceType,
        excerptType: src.excerptType,
        doiMatched,
        excerptMatched,
        excerptLength: String(src.excerpt || "").length,
      });
    }
  }

  return {
    passed: failures.length === 0,
    totalRules: rules.length,
    foundInSourceCount,
    notRetrievedCount,
    evidenceBreakdown,
    scopeBreakdown,
    totalSourcesChecked,
    verbatimChecked,
    verbatimPassed,
    paraphraseCount,
    doiChecked,
    doiPassed,
    failures,
    perSourceResults,
  };
}

/**
 * Render a concise reproducible Markdown report from verifyRulesAgainstTexts() output.
 *
 * @param {object} report
 * @param {Record<string, { doi: string|null, textLength: number, byteLength: number }>} fetchedMeta
 * @param {string} executedAt
 * @returns {string}
 */
export function formatVerificationMarkdown(report, fetchedMeta, executedAt = new Date().toISOString()) {
  const pmcRows = Object.entries(fetchedMeta)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pmcid, meta]) => `| \`${pmcid}\` | ${meta.doi || "N/A"} | ${meta.textLength} chars (${meta.byteLength} XML bytes) |`)
    .join("\n");

  const checkRows = report.perSourceResults
    .map((r) => `| \`${r.ruleId}\` | \`${r.pmcid}\` | ${r.section} | \`${r.evidenceType}\` | \`${r.excerptType}\` | ${r.doiMatched ? "PASS" : "FAIL"} | ${r.excerptMatched ? "EXACT MATCH" : "MISMATCH"} (${r.excerptLength} chars) |`)
    .join("\n");

  return `# DfAM Rule Source Verification Report

Generated by running [verify_rule_sources.mjs](../scripts/verify_rule_sources.mjs) live against the public NCBI PubMed Central E-utilities XML API (\`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pmc&id=<PMCID>&retmode=xml\`).

## Summary

- **Executed At (UTC):** \`${executedAt}\`
- **Overall Result:** **${report.passed ? "PASS (0 mismatches)" : "FAIL"}**
- **Total Rules:** ${report.totalRules} (\`${report.foundInSourceCount}\` \`found_in_source\` + \`${report.notRetrievedCount}\` \`not_retrieved\`)
- **Evidence Type Breakdown:** \`${report.evidenceBreakdown.primary_experiment}\` \`primary_experiment\`, \`${report.evidenceBreakdown.secondary_compilation}\` \`secondary_compilation\`, \`${report.evidenceBreakdown.design_choice}\` \`design_choice\`, \`${report.evidenceBreakdown.none}\` \`not_retrieved\`
- **Scope Breakdown:** \`${report.scopeBreakdown.general_process_guideline}\` \`general_process_guideline\`, \`${report.scopeBreakdown.study_specific_benchmark}\` \`study_specific_benchmark\`, \`${report.scopeBreakdown.single_study_observation}\` \`single_study_observation\`, \`${report.scopeBreakdown.not_retrieved}\` \`not_retrieved\`
- **Source Entries Checked:** ${report.totalSourcesChecked}
- **DOI Matches:** ${report.doiPassed}/${report.doiChecked}
- **Verbatim Substring Matches:** ${report.verbatimPassed}/${report.verbatimChecked} (paraphrase entries: ${report.paraphraseCount})

> [!NOTE]
> Preserved source typos are retained intentionally in \`verbatim\` excerpts so substring matching against normalized NCBI JATS XML stays exact—for example, \`"maximum lenght of l=5mm"\` in \`PMC8510185\` (\`DFAM-LPBF-UNSUP-OVERHANG-LEN\`).

## Retrieved Open-Access Full-Text XML Corpus

| PMCID | XML Header DOI | Normalized Full-Text Size |
|---|---|---|
${pmcRows}

## Per-Rule, Per-Source Exact Verification Matrix

| Rule ID | PMCID | Section | Evidence Type | Excerpt Type | DOI Check | Substring Check |
|---|---|---|---|---|---|---|
${checkRows}
`;
}

/**
 * Fetch unique PMCIDs referenced in rulesDoc from NCBI E-utilities and run full verification.
 *
 * @param {object} [options]
 * @returns {Promise<{ report: object, fetchedMeta: object, markdown: string }>}
 */
export async function verifyRuleSourcesLive({ rulesPath = DEFAULT_RULES_PATH, outPath = null } = {}) {
  const rulesDoc = JSON.parse(await readFile(rulesPath, "utf8"));
  const pmcids = [...new Set(
    (rulesDoc.rules || []).flatMap((r) => (r.sources || []).map((s) => s.pmcid)).filter(Boolean),
  )].sort();

  const fetchedByPmcid = {};
  const fetchedMeta = {};

  for (let i = 0; i < pmcids.length; i += 1) {
    const pmcid = pmcids[i];
    const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pmc&id=${encodeURIComponent(pmcid)}&retmode=xml`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`NCBI E-utilities returned HTTP ${res.status} for ${pmcid}`);
    }
    const xml = await res.text();
    const doi = extractDoiFromJatsXml(xml);
    const text = normalizeJatsXml(xml);
    fetchedByPmcid[pmcid] = { doi, text };
    fetchedMeta[pmcid] = {
      doi,
      textLength: text.length,
      byteLength: Buffer.byteLength(xml, "utf8"),
    };
    if (i + 1 < pmcids.length) {
      await new Promise((r) => setTimeout(r, 350));
    }
  }

  const report = verifyRulesAgainstTexts(rulesDoc, fetchedByPmcid);
  const markdown = formatVerificationMarkdown(report, fetchedMeta);
  if (outPath) {
    await writeFile(outPath, markdown, "utf8");
  }
  return { report, fetchedMeta, markdown };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  let rulesPath = DEFAULT_RULES_PATH;
  let outPath = null;
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (a === "--rules") rulesPath = path.resolve(process.argv[++i]);
    else if (a === "--out") outPath = path.resolve(process.argv[++i]);
  }
  const { report } = await verifyRuleSourcesLive({ rulesPath, outPath });
  console.log(
    `Source verification (${report.passed ? "PASS" : "FAIL"}): `
    + `${report.verbatimPassed}/${report.verbatimChecked} verbatim excerpts matched, `
    + `${report.doiPassed}/${report.doiChecked} DOIs matched across ${report.foundInSourceCount} found_in_source + ${report.notRetrievedCount} not_retrieved rules.`,
  );
  if (!report.passed) {
    for (const f of report.failures) console.error(`  FAIL: ${f}`);
    process.exitCode = 1;
  }
}
