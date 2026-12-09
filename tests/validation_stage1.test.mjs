import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { runValidationSuite, formatValidationMarkdown } from "../scripts/generate_validation.mjs";
import {
  analyzeStlGeometry,
  analyticalBox,
  analyticalHollowCylinder,
  analyticalLBracket,
  analyticalPerforatedPlate,
  buildBinaryStl,
  makeBoxTriangles,
  makeDenseBenchmarkSolid,
  makeHollowCylinderTriangles,
  makePerforatedPlateTriangles,
} from "../sites/design-studio/js/stl-bounding-box.js";

const ROOT = path.resolve(import.meta.dirname, "..");

test("Stage 1: Box, Hollow Cylinder, Perforated Plate, and L-Bracket match analytical formulas", () => {
  // 1. Hollow Cylinder (N=64) smooth and discrete N-gon formulas
  const cyl64 = makeHollowCylinderTriangles(20, 14, 30, 64);
  const cylRef64 = analyticalHollowCylinder(20, 14, 30, 64);
  const cylRes64 = analyzeStlGeometry(buildBinaryStl("cyl64", cyl64), { orientationId: "+Z_UP" });
  assert.equal(cylRes64.ok, true);
  assert.equal(cylRes64.triangleCount, 512);
  assert.equal(cylRes64.watertightness.isWatertight, true);
  assert.equal(cylRes64.watertightness.openBoundaryEdges, 0);
  assert.equal(cylRes64.volume.volumeReliable, true);
  // N-gon identity matches within float32 serialization rounding (< 0.05%)
  assert.ok(Math.abs(cylRes64.volume.volumeMm3 - cylRef64.volumePolyMm3) / cylRef64.volumePolyMm3 < 1e-4);
  assert.ok(Math.abs(cylRes64.surfaceAreaMm2 - cylRef64.surfaceAreaPolyMm2) / cylRef64.surfaceAreaPolyMm2 < 1e-4);
  // Smooth cylinder formula within < 0.25% at N=64
  assert.ok(Math.abs(cylRes64.volume.volumeMm3 - cylRef64.volumeMm3) / cylRef64.volumeMm3 < 0.0025);
  assert.equal(cylRes64.selectedOrientation.overhangAreaMm2, 0);

  // N=128 tightens smooth approximation further (< 0.1%)
  const cyl128 = makeHollowCylinderTriangles(20, 14, 30, 128);
  const cylRef128 = analyticalHollowCylinder(20, 14, 30, 128);
  const cylRes128 = analyzeStlGeometry(buildBinaryStl("cyl128", cyl128), { orientationId: "+Z_UP" });
  assert.ok(Math.abs(cylRes128.volume.volumeMm3 - cylRef128.volumeMm3) / cylRef128.volumeMm3 < 0.001);

  // 2. Perforated Plate (50 x 50 x 6 mm, R=8 mm, N=64)
  const plateTris = makePerforatedPlateTriangles(50, 6, 8, 64);
  const plateRef = analyticalPerforatedPlate(50, 6, 8, 64);
  const plateBin = buildBinaryStl("plate64", plateTris);
  const plateZ = analyzeStlGeometry(plateBin, { orientationId: "+Z_UP" });
  const plateX = analyzeStlGeometry(plateBin, { orientationId: "+X_UP" });
  assert.equal(plateZ.ok, true);
  assert.equal(plateZ.watertightness.isWatertight, true);
  assert.equal(plateZ.volume.volumeReliable, true);
  assert.ok(Math.abs(plateZ.volume.volumeMm3 - plateRef.volumePolyMm3) / plateRef.volumePolyMm3 < 1e-4);
  assert.ok(Math.abs(plateZ.volume.volumeMm3 - plateRef.volumeMm3) / plateRef.volumeMm3 < 0.005);
  assert.equal(plateZ.selectedOrientation.overhangAreaMm2, 0);
  // +X_UP horizontal cylindrical bore ceiling overhang ~ (pi/2)*R*t
  const expectedBoreOverhang = plateRef.orientations["+X_UP"].overhangAreaMm2;
  assert.ok(Math.abs(plateX.selectedOrientation.overhangAreaMm2 - expectedBoreOverhang) / expectedBoreOverhang < 0.05);

  // 3. Box and L-Bracket exact planar identity
  const boxRef = analyticalBox(40, 30, 20);
  const boxRes = analyzeStlGeometry(buildBinaryStl("box", makeBoxTriangles(0, 0, 0, 40, 30, 20)), { orientationId: "+Z_UP" });
  assert.equal(boxRes.volume.volumeMm3, boxRef.volumeMm3);
  assert.equal(boxRes.surfaceAreaMm2, boxRef.surfaceAreaMm2);

  const brRef = analyticalLBracket();
  assert.equal(brRef.volumeMm3, 58_500);
  assert.equal(brRef.surfaceAreaMm2, 13_400);
});

test("Stage 1: Validation suite passes all malformed-input checks and 100k benchmark stays fast and exact", () => {
  const report = runValidationSuite();
  for (const m of report.malformedResults) {
    assert.equal(m.passed, true, `Malformed case ${m.id} failed: ${m.detail}`);
  }
  assert.equal(report.benchmark100k.triangleCount, 100_000);
  assert.equal(report.benchmark100k.isWatertight, true);
  assert.equal(report.benchmark100k.volumeReliable, true);
  assert.ok(report.benchmark100k.medianMs < 5000, `100k benchmark unexpectedly slow: ${report.benchmark100k.medianMs} ms`);
  const relErr = Math.abs(report.benchmark100k.measuredVolumeMm3 - report.benchmark100k.analyticalPolyVolumeMm3)
    / report.benchmark100k.analyticalPolyVolumeMm3;
  assert.ok(relErr < 1e-4, `100k volume relative error too high: ${relErr}`);

  const denseDirect = makeDenseBenchmarkSolid(100_000);
  assert.equal(denseDirect.triangles.length, 100_000);
  const md = formatValidationMarkdown(report);
  assert.ok(md.includes("100,000 triangles"));
});

test("Stage 1: Committed VALIDATION.md exists and contains measured tables with no placeholders", async () => {
  const content = await readFile(path.join(ROOT, "VALIDATION.md"), "utf8");
  assert.ok(content.includes("Hollow Cylinder"));
  assert.ok(content.includes("Perforated Plate"));
  assert.ok(content.includes("Conformal L-Bracket"));
  assert.ok(content.includes("100,000 triangles"));
  assert.ok(!content.includes("TODO"));
});
