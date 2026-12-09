import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  extractDoiFromJatsXml,
  formatVerificationMarkdown,
  normalizeJatsXml,
  verifyRulesAgainstTexts,
  verifyRuleSourcesLive,
} from "../scripts/verify_rule_sources.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

test("Stage 3b: normalizeJatsXml & extractDoiFromJatsXml preserve exact inline tokens and typos", () => {
  const sampleXml = `
    <article>
      <front><article-meta><article-id pub-id-type="doi">10.3390/ma14195753</article-id></article-meta></front>
      <body>
        <p>Walls are 400 <inline-formula><mml:math><mml:mi>&#x03bc;</mml:mi></mml:math></inline-formula>m and overhangs have a maximum lenght of <inline-formula><mml:math><mml:mi>l</mml:mi><mml:mo>=</mml:mo><mml:mn>5</mml:mn></mml:math></inline-formula>mm.</p>
      </body>
    </article>
  `;
  assert.equal(extractDoiFromJatsXml(sampleXml), "10.3390/ma14195753");
  const normalized = normalizeJatsXml(sampleXml);
  assert.ok(normalized.includes("400 μm"));
  assert.ok(normalized.includes("maximum lenght of l=5mm."));
});

test("Stage 3b: verifyRulesAgainstTexts enforces exact verbatim match, DOI match, paraphrase prefix, and fail-closed not_retrieved", () => {
  const baseDoc = {
    rules: [
      {
        id: "DFAM-TEST-TYPO",
        process: "SLM",
        material: "Maraging steel 1.2709",
        condition: "Cantilever overhang",
        testConditions: "Single specimen benchmark",
        evidenceType: "primary_experiment",
        scope: "study_specific_benchmark",
        operator: "<=",
        value: 5.0,
        unit: "mm",
        sourceMatchStatus: "found_in_source",
        excerptType: "verbatim",
        sourceExcerptNote: "maximum lenght of l=5mm",
        sources: [
          {
            pmcid: "PMC8510185",
            doiOrUrl: "https://doi.org/10.3390/ma14195753",
            section: "Section 3.2.4",
            evidenceType: "primary_experiment",
            excerptType: "verbatim",
            excerpt: "maximum lenght of l=5mm",
          },
        ],
      },
      {
        id: "DFAM-TEST-PARA",
        process: "FFF",
        material: "PLA",
        condition: "Bridging summary",
        testConditions: "Secondary compilation",
        evidenceType: "secondary_compilation",
        scope: "general_process_guideline",
        operator: "<=",
        value: 10.0,
        unit: "mm",
        sourceMatchStatus: "found_in_source",
        excerptType: "paraphrase",
        sourceExcerptNote: "[Paraphrase] Industry data indicates 10 mm practical bridge span.",
        sources: [
          {
            pmcid: "PMC12845589",
            doiOrUrl: "https://doi.org/10.3390/polym18020261",
            section: "Section 1",
            evidenceType: "secondary_compilation",
            excerptType: "paraphrase",
            excerpt: "[Paraphrase] Industry data indicates 10 mm practical bridge span.",
          },
        ],
      },
      {
        id: "DFAM-TEST-UNRET",
        process: "SLA",
        material: "Not retrieved",
        condition: "No retrieved source",
        testConditions: "None",
        evidenceType: null,
        scope: "not_retrieved",
        operator: null,
        value: null,
        unit: "mm",
        sourceMatchStatus: "not_retrieved",
        excerptType: "none",
        sourceExcerptNote: "None",
        sources: [],
      },
    ],
  };

  const fetched = {
    PMC8510185: {
      doi: "10.3390/ma14195753",
      text: "Within the SLM process, structures can be built with maximum lenght of l=5mm.",
    },
    PMC12845589: {
      doi: "10.3390/polym18020261",
      text: "Empirical industry data suggests a practical limit of 10 mm for the span length.",
    },
  };

  const ok = verifyRulesAgainstTexts(baseDoc, fetched);
  assert.equal(ok.passed, true);
  assert.equal(ok.verbatimPassed, 1);
  assert.equal(ok.verbatimChecked, 1);
  assert.equal(ok.paraphraseCount, 1);
  assert.equal(ok.doiPassed, 2);

  // Altered character ("lenght" -> "length") must FAIL verbatim check
  const tamperedQuote = structuredClone(baseDoc);
  tamperedQuote.rules[0].sourceExcerptNote = "maximum length of l=5mm";
  tamperedQuote.rules[0].sources[0].excerpt = "maximum length of l=5mm";
  const failQuote = verifyRulesAgainstTexts(tamperedQuote, fetched);
  assert.equal(failQuote.passed, false);
  assert.equal(failQuote.verbatimPassed, 0);

  // Altered DOI must FAIL
  const badDoi = structuredClone(baseDoc);
  badDoi.rules[0].sources[0].doiOrUrl = "https://doi.org/10.9999/wrong";
  const failDoi = verifyRulesAgainstTexts(badDoi, fetched);
  assert.equal(failDoi.passed, false);
  assert.equal(failDoi.doiPassed, 1);

  // Non-null numeric value on not_retrieved rule must FAIL
  const badUnret = structuredClone(baseDoc);
  badUnret.rules[2].value = 2.0;
  assert.equal(verifyRulesAgainstTexts(badUnret, fetched).passed, false);
});

test("Stage 3b: Committed RULE_SOURCE_VERIFICATION.md matches repository data/dfam-design-rules.json summary counts", async (t) => {
  const doc = JSON.parse(await readFile(path.join(ROOT, "data/dfam-design-rules.json"), "utf8"));
  const md = await readFile(path.join(ROOT, "docs/RULE_SOURCE_VERIFICATION.md"), "utf8");
  const expectedFound = doc.rules.filter((r) => r.sourceMatchStatus === "found_in_source").length;
  const expectedNotRet = doc.rules.filter((r) => r.sourceMatchStatus === "not_retrieved").length;
  const expectedVerbatim = doc.rules.flatMap((r) => r.sources || []).filter((s) => s.excerptType === "verbatim").length;
  assert.ok(md.includes(`\`${expectedFound}\` \`found_in_source\` + \`${expectedNotRet}\` \`not_retrieved\``));
  assert.ok(md.includes(`${expectedVerbatim}/${expectedVerbatim}`));
  assert.ok(md.includes("maximum lenght of l=5mm"));

  const sampleMd = formatVerificationMarkdown(
    verifyRulesAgainstTexts(doc, Object.fromEntries(
      doc.rules.flatMap((r) => r.sources || []).map((s) => [
        s.pmcid,
        { doi: s.doiOrUrl.replace("https://doi.org/", ""), text: doc.rules.flatMap((x) => x.sources || []).filter((x) => x.pmcid === s.pmcid).map((x) => x.excerpt).join(" ") },
      ]),
    )),
    { PMC7924027: { doi: "10.3390/polym13040635", textLength: 100, byteLength: 200 } },
    "2026-12-09T00:00:00.000Z",
  );
  assert.match(sampleMd, /PASS \(0 mismatches\)/);

  if (process.env.RUN_NETWORK_SOURCE_CHECK === "1") {
    const live = await verifyRuleSourcesLive();
    assert.equal(live.report.passed, true, live.report.failures.join("\n"));
  } else {
    t.diagnostic("Offline unit checks passed; set RUN_NETWORK_SOURCE_CHECK=1 to re-fetch live NCBI XML during test.");
  }
});
