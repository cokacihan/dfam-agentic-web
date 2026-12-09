/**
 * Stage 1 & Stage 2 analytical validation report generator.
 *
 * Benchmarks deterministic STL geometry analysis against exact closed-form
 * formulas for Box, Hollow Cylinder (N=32, 64, 128), Perforated Plate, and
 * Conformal L-Bracket, exercises malformed/invalid STL inputs, measures the
 * 100,000-triangle runtime and heap footprint, and writes VALIDATION.md.
 *
 * Usage:
 *   node scripts/generate_validation.mjs [--out VALIDATION.md]
 */

import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  analyzeStlGeometry,
  analyticalBox,
  analyticalHollowCylinder,
  analyticalLBracket,
  analyticalPerforatedPlate,
  buildAsciiStl,
  buildBinaryStl,
  makeBoxTriangles,
  makeDenseBenchmarkSolid,
  makeHollowCylinderTriangles,
  makeOpenTopBoxTriangles,
  makePerforatedPlateTriangles,
  makeWatertightLBracketTriangles,
  STL_THRESHOLDS,
} from "../sites/design-studio/js/stl-bounding-box.js";

function fmt(n, digits = 3) {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return Number(n).toFixed(digits);
}

function errorRow(solid, metric, analytical, measured, unit) {
  const absErr = measured - analytical;
  const relPct = Math.abs(analytical) > 1e-9
    ? (Math.abs(absErr) / Math.abs(analytical)) * 100
    : Math.abs(absErr) > 1e-6 ? Infinity : 0;
  return {
    solid,
    metric,
    analytical,
    measured,
    absErr,
    relPct,
    unit,
  };
}

function invertTriangles(tris) {
  return tris.map((tri) => ({
    normal: [-tri.normal[0], -tri.normal[1], -tri.normal[2]],
    vertices: [tri.vertices[0], tri.vertices[2], tri.vertices[1]],
  }));
}

function makeMalformedCases() {
  const validCube = makeBoxTriangles(0, 0, 0, 10, 10, 10);
  const validBin = buildBinaryStl("cube", validCube);

  // Binary STL whose 80-byte header starts with "solid " (famous STL parser trap).
  const solidHeaderBin = buildBinaryStl("solid header trap binary", validCube);

  // Length mismatch: declare 12 triangles in header but truncate 4 bytes.
  const lenMismatch = validBin.slice(0, validBin.byteLength - 4);

  // Exceeds 100,000 cap (header declares 100,001 triangles with matching byte framing).
  const overCapCount = STL_THRESHOLDS.MAX_TRIANGLES + 1;
  const overCapBytes = new Uint8Array(84 + overCapCount * 50);
  new DataView(overCapBytes.buffer).setUint32(80, overCapCount, true);

  // Binary NaN vertex.
  const nanBin = new Uint8Array(validBin);
  new DataView(nanBin.buffer).setFloat32(96, Number.NaN, true);

  // Degenerate zero-area triangle appended to closed cube.
  const degenerateTri = {
    normal: [0, 0, 1],
    vertices: [[0, 0, 0], [5, 0, 0], [10, 0, 0]],
  };
  const degAscii = buildAsciiStl("deg", [...validCube, degenerateTri]);

  // Non-manifold mesh: cube + 1 extra fin sharing an existing cube edge.
  const finTri = {
    normal: [0, -1, 0],
    vertices: [[0, 0, 0], [10, 0, 0], [5, -5, 5]],
  };
  const nonManifoldAscii = buildAsciiStl("non_manifold", [...validCube, finTri]);

  return [
    {
      id: "empty_string",
      description: "Empty ASCII STL string",
      run: () => analyzeStlGeometry(""),
      expectOk: false,
      verify: (r) => !r.ok && /empty/i.test(r.reason),
    },
    {
      id: "empty_buffer",
      description: "0-byte Uint8Array binary buffer",
      run: () => analyzeStlGeometry(new Uint8Array(0)),
      expectOk: false,
      verify: (r) => !r.ok && /empty/i.test(r.reason),
    },
    {
      id: "truncated_header",
      description: "Truncated binary STL (<84 bytes)",
      run: () => analyzeStlGeometry(new Uint8Array(40)),
      expectOk: false,
      verify: (r) => !r.ok && /84-byte/i.test(r.reason),
    },
    {
      id: "binary_length_mismatch",
      description: "Binary STL byte count != 84 + 50 * N",
      run: () => analyzeStlGeometry(lenMismatch),
      expectOk: false,
      verify: (r) => !r.ok && /does not match/i.test(r.reason),
    },
    {
      id: "triangle_cap_100001",
      description: `Binary STL exceeding MAX_TRIANGLES (${STL_THRESHOLDS.MAX_TRIANGLES})`,
      run: () => analyzeStlGeometry(overCapBytes),
      expectOk: false,
      verify: (r) => !r.ok && /exceeding the maximum limit/i.test(r.reason),
    },
    {
      id: "ascii_nan",
      description: "ASCII STL containing NaN coordinate",
      run: () => analyzeStlGeometry(
        "solid bad\n  facet normal 0 0 1\n    outer loop\n      vertex 0 NaN 0\n      vertex 1 0 0\n      vertex 0 1 0\n    endloop\n  endfacet\nendsolid bad\n",
      ),
      expectOk: false,
      verify: (r) => !r.ok && /Non-finite/i.test(r.reason),
    },
    {
      id: "binary_nan",
      description: "Binary STL containing IEEE-754 NaN float32 vertex",
      run: () => analyzeStlGeometry(nanBin),
      expectOk: false,
      verify: (r) => !r.ok && /Non-finite/i.test(r.reason),
    },
    {
      id: "unsupported_unit",
      description: "Unsupported coordinate unit ('km')",
      run: () => analyzeStlGeometry(validBin, { unit: "km" }),
      expectOk: false,
      verify: (r) => !r.ok && r.field === "unit",
    },
    {
      id: "degenerate_triangle",
      description: "Collinear zero-area triangle flagged & volumeReliable=false",
      run: () => analyzeStlGeometry(degAscii),
      expectOk: true,
      verify: (r) =>
        r.ok
        && r.watertightness.degenerateTriangleCount === 1
        && r.watertightness.isWatertight === false
        && r.volume.volumeReliable === false,
    },
    {
      id: "open_shell",
      description: "Open-top box missing +Z lid (4 boundary edges, volumeReliable=false)",
      run: () => analyzeStlGeometry(buildAsciiStl("open_box", makeOpenTopBoxTriangles(40, 30, 20))),
      expectOk: true,
      verify: (r) =>
        r.ok
        && r.watertightness.openBoundaryEdges === 4
        && r.watertightness.isWatertight === false
        && r.volume.volumeReliable === false,
    },
    {
      id: "inverted_winding",
      description: "Closed cube with inward-inverted winding (negative signed volume, volumeReliable=false)",
      run: () => analyzeStlGeometry(buildAsciiStl("inverted", invertTriangles(validCube))),
      expectOk: true,
      verify: (r) =>
        r.ok
        && r.watertightness.isWatertight === true
        && r.volume.signedVolumeMm3 < 0
        && r.volume.volumeReliable === false,
    },
    {
      id: "non_manifold_edge",
      description: "Non-manifold edge shared by 3 triangles (volumeReliable=false)",
      run: () => analyzeStlGeometry(nonManifoldAscii),
      expectOk: true,
      verify: (r) =>
        r.ok
        && r.watertightness.nonManifoldEdges > 0
        && r.watertightness.isWatertight === false
        && r.volume.volumeReliable === false,
    },
    {
      id: "binary_solid_header_trap",
      description: "Binary STL whose 80-byte header starts with 'solid ' parses accurately",
      run: () => analyzeStlGeometry(solidHeaderBin),
      expectOk: true,
      verify: (r) =>
        r.ok
        && r.format === "binary"
        && r.watertightness.isWatertight === true
        && Math.abs(r.volume.volumeMm3 - 1000) < 1e-3,
    },
  ];
}

/**
 * Run analytical validations, malformed-input suite, and 100k benchmark.
 *
 * @returns {object}
 */
export function runValidationSuite() {
  const rows = [];
  const smoothCylinderConvergence = [];

  // 1. Box (40 x 30 x 20 mm)
  const boxTris = makeBoxTriangles(0, 0, 0, 40, 30, 20);
  const boxRef = analyticalBox(40, 30, 20);
  const boxBin = buildBinaryStl("val_box", boxTris);
  const boxZ = analyzeStlGeometry(boxBin, { orientationId: "+Z_UP" });
  rows.push(errorRow(boxRef.name, "Volume", boxRef.volumeMm3, boxZ.volume.volumeMm3, "mm^3"));
  rows.push(errorRow(boxRef.name, "Surface Area", boxRef.surfaceAreaMm2, boxZ.surfaceAreaMm2, "mm^2"));
  rows.push(errorRow(boxRef.name, "+Z_UP Overhang Area", boxRef.orientations["+Z_UP"].overhangAreaMm2, boxZ.selectedOrientation.overhangAreaMm2, "mm^2"));
  rows.push(errorRow(boxRef.name, "+Z_UP Base Contact Area", boxRef.orientations["+Z_UP"].baseContactAreaMm2, boxZ.selectedOrientation.baseContactAreaMm2, "mm^2"));
  rows.push(errorRow(boxRef.name, "Min Wall Thickness (BVH)", boxRef.minWallThicknessMm, boxZ.wallThickness.minWallThicknessMm, "mm"));
  rows.push(errorRow(boxRef.name, "+Z_UP Support Volume", boxRef.orientations["+Z_UP"].supportVolumeMm3, boxZ.selectedOrientation.supportVolumeMm3, "mm^3"));
  rows.push(errorRow(boxRef.name, "+Z_UP Layer Count (0.2 mm step)", 100, boxZ.selectedOrientation.layerCount, "layers"));

  // 2. Hollow Cylinder (Ro=20, Ri=14, H=30) at N=32, 64, 128
  for (const segs of [32, 64, 128]) {
    const cylTris = makeHollowCylinderTriangles(20, 14, 30, segs);
    const cylRef = analyticalHollowCylinder(20, 14, 30, segs);
    const cylRes = analyzeStlGeometry(buildBinaryStl(`cyl_${segs}`, cylTris), { orientationId: "+Z_UP" });
    smoothCylinderConvergence.push({
      segments: segs,
      triangles: cylRes.triangleCount,
      isWatertight: cylRes.watertightness.isWatertight,
      smoothVolume: cylRef.volumeMm3,
      polyVolume: cylRef.volumePolyMm3,
      measuredVolume: cylRes.volume.volumeMm3,
      smoothArea: cylRef.surfaceAreaMm2,
      polyArea: cylRef.surfaceAreaPolyMm2,
      measuredArea: cylRes.surfaceAreaMm2,
      smoothBase: cylRef.orientations["+Z_UP"].baseContactAreaMm2,
      measuredBase: cylRes.selectedOrientation.baseContactAreaMm2,
    });
    if (segs === 64) {
      rows.push(errorRow(cylRef.name, "Volume (vs Smooth)", cylRef.volumeMm3, cylRes.volume.volumeMm3, "mm^3"));
      rows.push(errorRow(cylRef.name, "Volume (vs N-gon Exact)", cylRef.volumePolyMm3, cylRes.volume.volumeMm3, "mm^3"));
      rows.push(errorRow(cylRef.name, "Surface Area (vs Smooth)", cylRef.surfaceAreaMm2, cylRes.surfaceAreaMm2, "mm^2"));
      rows.push(errorRow(cylRef.name, "Surface Area (vs N-gon Exact)", cylRef.surfaceAreaPolyMm2, cylRes.surfaceAreaMm2, "mm^2"));
      rows.push(errorRow(cylRef.name, "+Z_UP Overhang Area", 0, cylRes.selectedOrientation.overhangAreaMm2, "mm^2"));
      rows.push(errorRow(cylRef.name, "+Z_UP Base Contact (vs Smooth)", cylRef.orientations["+Z_UP"].baseContactAreaMm2, cylRes.selectedOrientation.baseContactAreaMm2, "mm^2"));
      rows.push(errorRow(cylRef.name, "Min Wall Thickness (vs Smooth Ro-Ri)", cylRef.minWallThicknessMm, cylRes.wallThickness.minWallThicknessMm, "mm"));
      rows.push(errorRow(cylRef.name, "Min Wall Thickness (vs N-gon Exact)", cylRef.minWallThicknessPolyMm, cylRes.wallThickness.minWallThicknessMm, "mm"));
      rows.push(errorRow(cylRef.name, "+Z_UP Support Volume", 0, cylRes.selectedOrientation.supportVolumeMm3, "mm^3"));
      rows.push(errorRow(cylRef.name, "+Z_UP Layer Count (0.2 mm step)", 150, cylRes.selectedOrientation.layerCount, "layers"));
    }
  }

  // 3. Perforated Plate (50 x 50 x 6 mm, R=8 mm, N=64)
  const plateTris = makePerforatedPlateTriangles(50, 6, 8, 64);
  const plateRef = analyticalPerforatedPlate(50, 6, 8, 64);
  const plateBin = buildBinaryStl("val_plate", plateTris);
  const plateZ = analyzeStlGeometry(plateBin, { orientationId: "+Z_UP" });
  const plateX = analyzeStlGeometry(plateBin, { orientationId: "+X_UP" });
  rows.push(errorRow(plateRef.name, "Volume (vs Smooth)", plateRef.volumeMm3, plateZ.volume.volumeMm3, "mm^3"));
  rows.push(errorRow(plateRef.name, "Volume (vs N-gon Exact)", plateRef.volumePolyMm3, plateZ.volume.volumeMm3, "mm^3"));
  rows.push(errorRow(plateRef.name, "Surface Area (vs Smooth)", plateRef.surfaceAreaMm2, plateZ.surfaceAreaMm2, "mm^2"));
  rows.push(errorRow(plateRef.name, "+Z_UP Overhang Area", 0, plateZ.selectedOrientation.overhangAreaMm2, "mm^2"));
  rows.push(errorRow(plateRef.name, "+Z_UP Base Contact (vs Smooth)", plateRef.orientations["+Z_UP"].baseContactAreaMm2, plateZ.selectedOrientation.baseContactAreaMm2, "mm^2"));
  rows.push(errorRow(plateRef.name, "+X_UP Bore Overhang (vs Smooth)", plateRef.orientations["+X_UP"].overhangAreaMm2, plateX.selectedOrientation.overhangAreaMm2, "mm^2"));
  rows.push(errorRow(plateRef.name, "+X_UP Base Contact", plateRef.orientations["+X_UP"].baseContactAreaMm2, plateX.selectedOrientation.baseContactAreaMm2, "mm^2"));
  rows.push(errorRow(plateRef.name, "Min Wall Thickness (BVH)", plateRef.minWallThicknessMm, plateZ.wallThickness.minWallThicknessMm, "mm"));
  rows.push(errorRow(plateRef.name, "+X_UP Bore Support Vol (vs Smooth)", plateRef.orientations["+X_UP"].supportVolumeMm3, plateX.selectedOrientation.supportVolumeMm3, "mm^3"));

  // 4. Conformal L-Bracket (90 x 45 x 30 mm)
  const bracketTris = makeWatertightLBracketTriangles();
  const bracketRef = analyticalLBracket();
  const bracketAscii = buildAsciiStl("val_lbracket", bracketTris);
  const brPlusZ = analyzeStlGeometry(bracketAscii, { orientationId: "+Z_UP" });
  const brMinusZ = analyzeStlGeometry(bracketAscii, { orientationId: "-Z_UP" });
  const brMinusX = analyzeStlGeometry(bracketAscii, { orientationId: "-X_UP" });
  rows.push(errorRow(bracketRef.name, "Volume", bracketRef.volumeMm3, brPlusZ.volume.volumeMm3, "mm^3"));
  rows.push(errorRow(bracketRef.name, "Surface Area", bracketRef.surfaceAreaMm2, brPlusZ.surfaceAreaMm2, "mm^2"));
  rows.push(errorRow(bracketRef.name, "+Z_UP Overhang Area", bracketRef.orientations["+Z_UP"].overhangAreaMm2, brPlusZ.selectedOrientation.overhangAreaMm2, "mm^2"));
  rows.push(errorRow(bracketRef.name, "+Z_UP Base Contact", bracketRef.orientations["+Z_UP"].baseContactAreaMm2, brPlusZ.selectedOrientation.baseContactAreaMm2, "mm^2"));
  rows.push(errorRow(bracketRef.name, "-Z_UP Overhang Area", bracketRef.orientations["-Z_UP"].overhangAreaMm2, brMinusZ.selectedOrientation.overhangAreaMm2, "mm^2"));
  rows.push(errorRow(bracketRef.name, "-Z_UP Base Contact", bracketRef.orientations["-Z_UP"].baseContactAreaMm2, brMinusZ.selectedOrientation.baseContactAreaMm2, "mm^2"));
  rows.push(errorRow(bracketRef.name, "-X_UP Overhang Area", bracketRef.orientations["-X_UP"].overhangAreaMm2, brMinusX.selectedOrientation.overhangAreaMm2, "mm^2"));
  rows.push(errorRow(bracketRef.name, "-X_UP Base Contact", bracketRef.orientations["-X_UP"].baseContactAreaMm2, brMinusX.selectedOrientation.baseContactAreaMm2, "mm^2"));
  rows.push(errorRow(bracketRef.name, "Min Wall Thickness (BVH)", bracketRef.minWallThicknessMm, brPlusZ.wallThickness.minWallThicknessMm, "mm"));
  rows.push(errorRow(bracketRef.name, "+Z_UP Support Volume", bracketRef.orientations["+Z_UP"].supportVolumeMm3, brPlusZ.selectedOrientation.supportVolumeMm3, "mm^3"));
  rows.push(errorRow(bracketRef.name, "-Z_UP Support Volume", bracketRef.orientations["-Z_UP"].supportVolumeMm3, brMinusZ.selectedOrientation.supportVolumeMm3, "mm^3"));
  rows.push(errorRow(bracketRef.name, "-X_UP Support Volume", bracketRef.orientations["-X_UP"].supportVolumeMm3, brMinusX.selectedOrientation.supportVolumeMm3, "mm^3"));
  rows.push(errorRow(bracketRef.name, "+Z_UP Layer Count (0.2 mm step)", 150, brPlusZ.selectedOrientation.layerCount, "layers"));

  // 5. Malformed Input Tests
  const malformedResults = makeMalformedCases().map((tc) => {
    const out = tc.run();
    const passed = Boolean(tc.verify(out));
    return {
      id: tc.id,
      description: tc.description,
      passed,
      detail: out.ok
        ? `ok=true, isWatertight=${out.watertightness.isWatertight}, volumeReliable=${out.volume.volumeReliable}`
        : `ok=false (${out.reason})`,
    };
  });

  // 6. 100,000-Triangle Benchmark
  const dense = makeDenseBenchmarkSolid(100_000);
  const denseBin = buildBinaryStl("dense_100k_hollow_cyl", dense.triangles);
  const runsMs = [];
  let peakHeapDeltaBytes = 0;
  let denseResult = null;
  for (let i = 0; i < 3; i += 1) {
    const heapBefore = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    denseResult = analyzeStlGeometry(denseBin);
    const t1 = performance.now();
    const heapAfter = process.memoryUsage().heapUsed;
    runsMs.push(t1 - t0);
    peakHeapDeltaBytes = Math.max(peakHeapDeltaBytes, Math.max(0, heapAfter - heapBefore));
  }
  const sortedMs = [...runsMs].sort((a, b) => a - b);

  return {
    rows,
    smoothCylinderConvergence,
    malformedResults,
    benchmark100k: {
      triangleCount: denseResult.triangleCount,
      binaryByteLength: denseBin.byteLength,
      isWatertight: denseResult.watertightness.isWatertight,
      matchedEdgePairs: denseResult.watertightness.matchedEdgePairs,
      volumeReliable: denseResult.volume.volumeReliable,
      measuredVolumeMm3: denseResult.volume.volumeMm3,
      analyticalPolyVolumeMm3: dense.analytical.volumePolyMm3,
      analyticalSmoothVolumeMm3: dense.analytical.volumeMm3,
      runsMs,
      minMs: sortedMs[0],
      medianMs: sortedMs[1],
      maxMs: sortedMs[2],
      peakHeapDeltaMb: peakHeapDeltaBytes / (1024 * 1024),
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      cpuCount: os.cpus().length,
    },
  };
}

export function formatValidationMarkdown(report) {
  const lines = [
    "# Deterministic STL Geometry Validation Report",
    "",
    "This report is generated deterministically by [`scripts/generate_validation.mjs`](scripts/generate_validation.mjs) using watertight analytical solids and closed-form mathematical reference formulas. No real machine, laser, or manufacturing process parameters are used.",
    "",
    "Reproduce locally:",
    "",
    "```bash",
    "node scripts/generate_validation.mjs",
    "```",
    "",
    "## 1. Analytical Accuracy Matrix",
    "",
    "| Solid | Metric | Analytical | Measured | Abs Error | Rel Error | Unit |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- |",
  ];

  for (const r of report.rows) {
    const sign = r.absErr >= 0 ? "+" : "";
    lines.push(
      `| ${r.solid} | ${r.metric} | ${fmt(r.analytical)} | ${fmt(r.measured)} | ${sign}${fmt(r.absErr)} | ${fmt(r.relPct, 4)}% | ${r.unit} |`,
    );
  }

  lines.push(
    "",
    "## 2. Polygonal Discretization Convergence (Hollow Cylinder Ro=20, Ri=14, H=30 mm)",
    "",
    "Because STL approximates smooth cylinders with inscribed N-gons, smooth analytical error converges toward zero as O(1/N^2) while matching the exact inscribed N-gon formula to float32 binary quantization precision:",
    "",
    "| Segments (N) | Triangles | Watertight | Smooth Volume (mm^3) | N-gon Exact (mm^3) | Measured Volume (mm^3) | Rel Error vs Smooth | Rel Error vs N-gon |",
    "| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |",
  );

  for (const c of report.smoothCylinderConvergence) {
    const errSmooth = (Math.abs(c.measuredVolume - c.smoothVolume) / c.smoothVolume) * 100;
    const errPoly = (Math.abs(c.measuredVolume - c.polyVolume) / c.polyVolume) * 100;
    lines.push(
      `| ${c.segments} | ${c.triangles} | ${c.isWatertight} | ${fmt(c.smoothVolume)} | ${fmt(c.polyVolume)} | ${fmt(c.measuredVolume)} | ${fmt(errSmooth, 4)}% | ${fmt(errPoly, 5)}% |`,
    );
  }

  lines.push(
    "",
    "## 3. Malformed & Edge-Case Input Suite",
    "",
    "| Case ID | Scenario | Outcome | Pass |",
    "| --- | --- | --- | --- |",
  );
  for (const m of report.malformedResults) {
    lines.push(`| \`${m.id}\` | ${m.description} | ${m.detail} | ${m.passed ? "PASS" : "FAIL"} |`);
  }

  const b = report.benchmark100k;
  const volErrPolyPct = (Math.abs(b.measuredVolumeMm3 - b.analyticalPolyVolumeMm3) / b.analyticalPolyVolumeMm3) * 100;
  lines.push(
    "",
    "## 4. Measured 100,000-Triangle Runtime & Memory Benchmark",
    "",
    `- Environment: Node \`${b.nodeVersion}\` on \`${b.platform}\` (${b.cpuCount} logical CPUs)`,
    `- Benchmark solid: Watertight 12,500-segment hollow cylinder (**${b.triangleCount.toLocaleString("en-US")} triangles**, Binary STL ${(b.binaryByteLength / (1024 * 1024)).toFixed(2)} MB)`,
    `- Watertight / edge pairs matched: \`${b.isWatertight}\` (\`${b.matchedEdgePairs.toLocaleString("en-US")}\` edge pairs)`,
    `- Volume reliable: \`${b.volumeReliable}\` (Measured \`${fmt(b.measuredVolumeMm3)}\` mm^3 vs N-gon exact \`${fmt(b.analyticalPolyVolumeMm3)}\` mm^3, error \`${fmt(volErrPolyPct, 5)}%\`)`,
    `- Measured execution durations (3 runs): ${b.runsMs.map((ms) => `${fmt(ms, 2)} ms`).join(", ")}`,
    `- Summary latency: **min ${fmt(b.minMs, 2)} ms**, **median ${fmt(b.medianMs, 2)} ms**, **max ${fmt(b.maxMs, 2)} ms**`,
    `- Peak V8 heap delta observed during parse + analysis: \`${fmt(b.peakHeapDeltaMb, 2)} MB\``,
    "",
  );

  return lines.join("\n");
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx !== -1 && process.argv[outIdx + 1]
    ? path.resolve(process.argv[outIdx + 1])
    : path.resolve(import.meta.dirname, "..", "VALIDATION.md");
  const report = runValidationSuite();
  const md = formatValidationMarkdown(report);
  await writeFile(outPath, md, "utf8");
  const failedMalformed = report.malformedResults.filter((m) => !m.passed);
  console.log(`Generated ${path.relative(process.cwd(), outPath)}: ${report.rows.length} analytical checks, ${report.malformedResults.length} malformed cases (${failedMalformed.length} failed), 100k median ${report.benchmark100k.medianMs.toFixed(2)} ms.`);
  if (failedMalformed.length > 0) {
    process.exitCode = 1;
  }
}
