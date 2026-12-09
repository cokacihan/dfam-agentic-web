import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { StubDocument } from "../sites/design-studio/tests/stub_document.mjs";
import { StubOption } from "../sites/design-studio/tests/stub_option.mjs";
import {
  analyzeStlGeometry,
  analyticalBox,
  analyticalHollowCylinder,
  analyticalLBracket,
  analyticalPerforatedPlate,
  buildAsciiStl,
  buildBinaryStl,
  makeBoxTriangles,
  makeHollowCylinderTriangles,
  makeOpenTopBoxTriangles,
  makePerforatedPlateTriangles,
  makeWatertightLBracketTriangles,
} from "../sites/design-studio/js/stl-bounding-box.js";
import { handleAnalyzeMessage } from "../sites/design-studio/js/stl-worker.js";
import { ADVANCED_ANALYSIS_THRESHOLDS } from "../sites/design-studio/js/stl-advanced-analysis.js";

const ROOT = path.resolve(import.meta.dirname, "..");

test("Stage 2: Minimum wall thickness matches analytical bounds on Box, Hollow Cylinder, Perforated Plate, and L-Bracket", () => {
  const boxRes = analyzeStlGeometry(buildBinaryStl("box", makeBoxTriangles(0, 0, 0, 40, 30, 20)));
  assert.equal(boxRes.wallThickness.available, true);
  assert.equal(boxRes.wallThickness.minWallThicknessMm, analyticalBox(40, 30, 20).minWallThicknessMm);
  assert.ok(boxRes.wallThickness.method.includes("BVH"));
  assert.ok(boxRes.wallThickness.errorBoundNote.includes("cos(pi/N)"));
  assert.ok(boxRes.wallThickness.notMeasured.startsWith("Not measured:"));

  const cylRef = analyticalHollowCylinder(20, 14, 30, 64);
  const cylRes = analyzeStlGeometry(buildBinaryStl("cyl", makeHollowCylinderTriangles(20, 14, 30, 64)));
  assert.equal(cylRes.wallThickness.available, true);
  // N-gon inscribed wall = (Ro - Ri) * cos(pi/64) = 5.993 mm vs smooth 6.000 mm
  assert.ok(Math.abs(cylRes.wallThickness.minWallThicknessMm - cylRef.minWallThicknessPolyMm) < 0.005);
  assert.ok(Math.abs(cylRes.wallThickness.minWallThicknessMm - cylRef.minWallThicknessMm) / cylRef.minWallThicknessMm < 0.005);

  const plateRef = analyticalPerforatedPlate(50, 6, 8, 64);
  const plateRes = analyzeStlGeometry(buildBinaryStl("plate", makePerforatedPlateTriangles(50, 6, 8, 64)));
  assert.equal(plateRes.wallThickness.available, true);
  assert.equal(plateRes.wallThickness.minWallThicknessMm, plateRef.minWallThicknessMm);

  const bracketRef = analyticalLBracket();
  const bracketRes = analyzeStlGeometry(buildAsciiStl("lbracket", makeWatertightLBracketTriangles()));
  assert.equal(bracketRes.wallThickness.available, true);
  assert.equal(bracketRes.wallThickness.minWallThicknessMm, bracketRef.minWallThicknessMm);
});

test("Stage 2: Minimum wall thickness fails closed on non-watertight open-top box", () => {
  const openRes = analyzeStlGeometry(buildAsciiStl("open", makeOpenTopBoxTriangles(40, 30, 20)));
  assert.equal(openRes.ok, true);
  assert.equal(openRes.volume.volumeReliable, false);
  assert.equal(openRes.wallThickness.available, false);
  assert.equal(openRes.wallThickness.minWallThicknessMm, null);
  assert.ok(/watertight/i.test(openRes.wallThickness.reason));
});

test("Stage 2: Per-orientation support volume matches L-bracket and part-to-part bore ceiling formulas", () => {
  const brRef = analyticalLBracket();
  const brRes = analyzeStlGeometry(buildAsciiStl("br", makeWatertightLBracketTriangles()), { orientationId: "-Z_UP" });
  assert.equal(brRes.orientations.find((o) => o.id === "+Z_UP").supportVolumeMm3, 0);
  assert.equal(brRes.orientations.find((o) => o.id === "-Z_UP").supportVolumeMm3, brRef.orientations["-Z_UP"].supportVolumeMm3);
  assert.equal(brRes.orientations.find((o) => o.id === "-X_UP").supportVolumeMm3, brRef.orientations["-X_UP"].supportVolumeMm3);

  // Perforated plate in +X_UP exercises part-to-part downward ray clipping across cylindrical bore
  const plateRef = analyticalPerforatedPlate(50, 6, 8, 64);
  const plateRes = analyzeStlGeometry(buildBinaryStl("plate", makePerforatedPlateTriangles(50, 6, 8, 64)), { orientationId: "+X_UP" });
  const xOrient = plateRes.selectedOrientation;
  const expectedSupport = plateRef.orientations["+X_UP"].supportVolumeMm3;
  assert.ok(xOrient.partToPartSupportVolumeCm3 > 0, "Horizontal bore ceiling should generate part-to-part support");
  assert.equal(xOrient.plateSupportVolumeCm3, 0);
  assert.ok(
    Math.abs(xOrient.supportVolumeMm3 - expectedSupport) / expectedSupport < 0.05,
    `Expected ~${expectedSupport} mm^3 bore support, got ${xOrient.supportVolumeMm3}`,
  );
});

test("Stage 2: Synthetic nominal layer count supports 0.1, 0.2, 0.3 mm and rejects invalid steps", () => {
  const boxBin = buildBinaryStl("box", makeBoxTriangles(0, 0, 0, 40, 30, 30));
  const res01 = analyzeStlGeometry(boxBin, { orientationId: "+Z_UP", nominalSliceStepMm: 0.1 });
  const res02 = analyzeStlGeometry(boxBin, { orientationId: "+Z_UP", nominalSliceStepMm: 0.2 });
  const res03 = analyzeStlGeometry(boxBin, { orientationId: "+Z_UP", nominalSliceStepMm: 0.3 });
  assert.equal(res01.layerCount, 300);
  assert.equal(res02.layerCount, 150);
  assert.equal(res03.layerCount, 100);
  assert.equal(res02.isSyntheticSliceStep, true);
  assert.ok(ADVANCED_ANALYSIS_THRESHOLDS.SUPPORTED_SLICE_STEPS_MM.includes(res02.nominalSliceStepMm));

  const badStep = analyzeStlGeometry(boxBin, { nominalSliceStepMm: 0.05 });
  assert.equal(badStep.ok, false);
  assert.equal(badStep.field, "nominalSliceStepMm");
});

test("Stage 2: stl-worker.js handleAnalyzeMessage executes full analysis cleanly and reports errors without throwing", async () => {
  const bracketAscii = buildAsciiStl("worker_bracket", makeWatertightLBracketTriangles());
  const okResp = handleAnalyzeMessage({
    requestId: 7,
    payload: bracketAscii,
    options: { unit: "mm", orientationId: "-Z_UP", nominalSliceStepMm: 0.2 },
  });
  assert.equal(okResp.requestId, 7);
  assert.equal(okResp.ok, true);
  assert.equal(okResp.result.wallThickness.minWallThicknessMm, 10);
  assert.equal(okResp.result.selectedOrientation.supportVolumeCm3, 63);
  assert.equal(okResp.result.selectedOrientation.layerCount, 150);

  const errResp = handleAnalyzeMessage({
    requestId: 8,
    payload: "not an stl",
    options: { unit: "mm" },
  });
  assert.equal(errResp.requestId, 8);
  assert.equal(errResp.ok, false);
  assert.equal(errResp.result.ok, false);
});

test("Stage 2: Design Studio site-actions update slice step and expose wallThickness, supportVolume, layerCount", async () => {
  const base = "http://127.0.0.1:8080";
  globalThis.document = StubDocument.fromHtml(
    await readFile(path.join(ROOT, "sites/design-studio/index.html"), "utf8"),
    `${base}/`,
  );
  globalThis.Option = StubOption;
  const { App } = await import(`../sites/design-studio/script.js?stage2=${Date.now()}`);
  const r = await App.page.selectSampleAsync("mounting_bracket_90x45x30", {
    orientationId: "-Z_UP",
    nominalSliceStepMm: 0.1,
  });
  assert.equal(r.ok, true);
  assert.equal(r.activePart.analysis.wallThickness.minWallThicknessMm, 10);
  assert.equal(r.activePart.analysis.selectedOrientation.supportVolumeCm3, 63);
  assert.equal(r.activePart.analysis.selectedOrientation.layerCount, 300);
});
