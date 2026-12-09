/**
 * Watertight parametric STL triangle generators and exact closed-form analytical
 * reference calculators for Stage 1 and Stage 2 validation.
 *
 * Every mesh generator emits shared-vertex, outward-oriented (CCW) 2-manifold
 * triangles with zero T-junctions and zero open boundary edges.
 *
 * Contains no proprietary CAD data and no real machine, laser, or process parameters.
 */

const PLATE_TOLERANCE_MM = 0.05;

/**
 * Compute outward unit normal for triangle (p0, p1, p2).
 *
 * @param {number[]} p0
 * @param {number[]} p1
 * @param {number[]} p2
 * @returns {number[]}
 */
function triangleUnitNormal(p0, p1, p2) {
  const e1x = p1[0] - p0[0];
  const e1y = p1[1] - p0[1];
  const e1z = p1[2] - p0[2];
  const e2x = p2[0] - p0[0];
  const e2y = p2[1] - p0[1];
  const e2z = p2[2] - p0[2];
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/**
 * Push a quad (p0, p1, p2, p3) split consistently into two outward CCW triangles.
 *
 * @param {Array} tris
 * @param {number[]} p0
 * @param {number[]} p1
 * @param {number[]} p2
 * @param {number[]} p3
 * @param {number[]|null} [fixedNormal=null]
 */
function pushQuad(tris, p0, p1, p2, p3, fixedNormal = null) {
  const n1 = fixedNormal || triangleUnitNormal(p0, p1, p2);
  const n2 = fixedNormal || triangleUnitNormal(p0, p2, p3);
  tris.push({ normal: n1, vertices: [p0, p1, p2] });
  tris.push({ normal: n2, vertices: [p0, p2, p3] });
}

/**
 * Snap near-zero floating point noise (e.g. cos(pi/2) = 6.12e-17) cleanly.
 *
 * @param {number} val
 * @returns {number}
 */
function snapTrig(val) {
  return Math.abs(val) < 1e-12 ? 0 : val;
}

/**
 * Generate a watertight 2-manifold hollow cylinder aligned with the Z axis [0, heightMm].
 * Produces exact 8 * segments triangles with zero open edges and zero T-junctions.
 *
 * @param {number} outerRadiusMm
 * @param {number} innerRadiusMm
 * @param {number} heightMm
 * @param {number} [segments=64]
 * @returns {Array<{normal: number[], vertices: number[][]}>}
 */
export function makeHollowCylinderTriangles(outerRadiusMm, innerRadiusMm, heightMm, segments = 64) {
  if (!(outerRadiusMm > innerRadiusMm && innerRadiusMm > 0 && heightMm > 0)) {
    throw new RangeError("Require outerRadiusMm > innerRadiusMm > 0 and heightMm > 0.");
  }
  if (!Number.isInteger(segments) || segments < 8) {
    throw new RangeError("segments must be an integer >= 8.");
  }

  const outerBottom = [];
  const outerTop = [];
  const innerBottom = [];
  const innerTop = [];

  for (let k = 0; k < segments; k += 1) {
    const theta = (2 * Math.PI * k) / segments;
    const c = snapTrig(Math.cos(theta));
    const s = snapTrig(Math.sin(theta));
    outerBottom.push([outerRadiusMm * c, outerRadiusMm * s, 0]);
    outerTop.push([outerRadiusMm * c, outerRadiusMm * s, heightMm]);
    innerBottom.push([innerRadiusMm * c, innerRadiusMm * s, 0]);
    innerTop.push([innerRadiusMm * c, innerRadiusMm * s, heightMm]);
  }

  const tris = [];
  for (let k = 0; k < segments; k += 1) {
    const next = (k + 1) % segments;
    // Outer wall (normal points radially outward)
    pushQuad(tris, outerBottom[k], outerBottom[next], outerTop[next], outerTop[k]);
    // Inner bore wall (normal points radially inward toward axis)
    pushQuad(tris, innerBottom[k], innerTop[k], innerTop[next], innerBottom[next]);
    // Top annulus (+Z)
    pushQuad(tris, innerTop[k], outerTop[k], outerTop[next], innerTop[next], [0, 0, 1]);
    // Bottom annulus (-Z)
    pushQuad(tris, outerBottom[k], innerBottom[k], innerBottom[next], outerBottom[next], [0, 0, -1]);
  }
  return tris;
}

/**
 * Exact smooth and inscribed N-gon analytical metrics for a hollow cylinder.
 *
 * @param {number} outerRadiusMm
 * @param {number} innerRadiusMm
 * @param {number} heightMm
 * @param {number} [segments=64]
 * @returns {object}
 */
export function analyticalHollowCylinder(outerRadiusMm, innerRadiusMm, heightMm, segments = 64) {
  const ro2MinusRi2 = outerRadiusMm * outerRadiusMm - innerRadiusMm * innerRadiusMm;
  const volumeMm3 = Math.PI * ro2MinusRi2 * heightMm;
  const endCapAreaMm2 = Math.PI * ro2MinusRi2;
  const surfaceAreaMm2 = 2 * Math.PI * (outerRadiusMm + innerRadiusMm) * heightMm + 2 * endCapAreaMm2;

  const sinTwoPiN = Math.sin((2 * Math.PI) / segments);
  const sinPiN = Math.sin(Math.PI / segments);
  const cosPiN = Math.cos(Math.PI / segments);
  const ngAreaFactor = 0.5 * segments * sinTwoPiN;
  const volumePolyMm3 = ngAreaFactor * ro2MinusRi2 * heightMm;
  const endCapPolyMm2 = ngAreaFactor * ro2MinusRi2;
  const surfaceAreaPolyMm2 = 2 * segments * sinPiN * (outerRadiusMm + innerRadiusMm) * heightMm + 2 * endCapPolyMm2;

  return {
    name: `Hollow Cylinder (Ro=${outerRadiusMm}, Ri=${innerRadiusMm}, H=${heightMm}, N=${segments})`,
    triangleCount: 8 * segments,
    volumeMm3,
    volumePolyMm3,
    surfaceAreaMm2,
    surfaceAreaPolyMm2,
    minWallThicknessMm: outerRadiusMm - innerRadiusMm,
    minWallThicknessPolyMm: (outerRadiusMm - innerRadiusMm) * cosPiN,
    orientations: {
      "+Z_UP": {
        overhangAreaMm2: 0,
        baseContactAreaMm2: endCapAreaMm2,
        baseContactAreaPolyMm2: endCapPolyMm2,
        supportVolumeMm3: 0,
      },
    },
  };
}

/**
 * Generate a watertight 2-manifold square plate [-side/2, side/2]^2 x [0, thicknessMm]
 * with a centered cylindrical through-hole of holeRadiusMm along Z.
 * Requires segments divisible by 8 so outer rays hit all 4 square corners cleanly.
 *
 * @param {number} sideMm
 * @param {number} thicknessMm
 * @param {number} holeRadiusMm
 * @param {number} [segments=64]
 * @returns {Array<{normal: number[], vertices: number[][]}>}
 */
export function makePerforatedPlateTriangles(sideMm, thicknessMm, holeRadiusMm, segments = 64) {
  if (!(sideMm > 2 * holeRadiusMm && holeRadiusMm > 0 && thicknessMm > 0)) {
    throw new RangeError("Require sideMm > 2 * holeRadiusMm > 0 and thicknessMm > 0.");
  }
  if (!Number.isInteger(segments) || segments < 8 || segments % 8 !== 0) {
    throw new RangeError("segments must be a positive multiple of 8.");
  }

  const halfSide = sideMm / 2;
  const outerBottom = [];
  const outerTop = [];
  const innerBottom = [];
  const innerTop = [];

  for (let k = 0; k < segments; k += 1) {
    const theta = (2 * Math.PI * k) / segments;
    const c = snapTrig(Math.cos(theta));
    const s = snapTrig(Math.sin(theta));
    const squareScale = halfSide / Math.max(Math.abs(c), Math.abs(s));

    outerBottom.push([squareScale * c, squareScale * s, 0]);
    outerTop.push([squareScale * c, squareScale * s, thicknessMm]);
    innerBottom.push([holeRadiusMm * c, holeRadiusMm * s, 0]);
    innerTop.push([holeRadiusMm * c, holeRadiusMm * s, thicknessMm]);
  }

  const tris = [];
  for (let k = 0; k < segments; k += 1) {
    const next = (k + 1) % segments;
    pushQuad(tris, outerBottom[k], outerBottom[next], outerTop[next], outerTop[k]);
    pushQuad(tris, innerBottom[k], innerTop[k], innerTop[next], innerBottom[next]);
    pushQuad(tris, innerTop[k], outerTop[k], outerTop[next], innerTop[next], [0, 0, 1]);
    pushQuad(tris, outerBottom[k], innerBottom[k], innerBottom[next], outerBottom[next], [0, 0, -1]);
  }
  return tris;
}

/**
 * Exact smooth and inscribed N-gon analytical metrics for the perforated plate.
 *
 * @param {number} sideMm
 * @param {number} thicknessMm
 * @param {number} holeRadiusMm
 * @param {number} [segments=64]
 * @returns {object}
 */
export function analyticalPerforatedPlate(sideMm, thicknessMm, holeRadiusMm, segments = 64) {
  const holeAreaMm2 = Math.PI * holeRadiusMm * holeRadiusMm;
  const faceAreaMm2 = sideMm * sideMm - holeAreaMm2;
  const volumeMm3 = faceAreaMm2 * thicknessMm;
  const surfaceAreaMm2 = 2 * faceAreaMm2 + 4 * sideMm * thicknessMm + 2 * Math.PI * holeRadiusMm * thicknessMm;

  const ngHoleAreaMm2 = 0.5 * segments * Math.sin((2 * Math.PI) / segments) * holeRadiusMm * holeRadiusMm;
  const faceAreaPolyMm2 = sideMm * sideMm - ngHoleAreaMm2;
  const volumePolyMm3 = faceAreaPolyMm2 * thicknessMm;
  const surfaceAreaPolyMm2 =
    2 * faceAreaPolyMm2 + 4 * sideMm * thicknessMm + 2 * segments * Math.sin(Math.PI / segments) * holeRadiusMm * thicknessMm;

  // In +X_UP, the cylindrical bore wall faces downward (-X) over theta in (-pi/4, +pi/4):
  // Smooth overhang arc area = (pi/2) * R * t.
  // Vertical drop from +R*cos(theta) to -R*cos(theta) yields support volume:
  // t * 2 * R^2 * integral_{-pi/4}^{pi/4} cos^2(theta) d(theta) = t * R^2 * (pi/2 + 1).
  const overhangAreaXUpMm2 = (Math.PI / 2) * holeRadiusMm * thicknessMm;
  const supportVolumeXUpMm3 = thicknessMm * holeRadiusMm * holeRadiusMm * (Math.PI / 2 + 1);

  return {
    name: `Perforated Plate (${sideMm}x${sideMm}x${thicknessMm}, R=${holeRadiusMm}, N=${segments})`,
    triangleCount: 8 * segments,
    volumeMm3,
    volumePolyMm3,
    surfaceAreaMm2,
    surfaceAreaPolyMm2,
    minWallThicknessMm: Math.min(thicknessMm, sideMm / 2 - holeRadiusMm),
    orientations: {
      "+Z_UP": {
        overhangAreaMm2: 0,
        baseContactAreaMm2: faceAreaMm2,
        baseContactAreaPolyMm2: faceAreaPolyMm2,
        supportVolumeMm3: 0,
      },
      "+X_UP": {
        overhangAreaMm2: overhangAreaXUpMm2,
        baseContactAreaMm2: sideMm * thicknessMm,
        baseContactAreaPolyMm2: sideMm * thicknessMm,
        supportVolumeMm3: supportVolumeXUpMm3,
      },
    },
  };
}

/**
 * Analytical closed-form reference for an axis-aligned rectangular box.
 *
 * @param {number} sizeXmm
 * @param {number} sizeYmm
 * @param {number} sizeZmm
 * @returns {object}
 */
export function analyticalBox(sizeXmm, sizeYmm, sizeZmm) {
  return {
    name: `Box (${sizeXmm}x${sizeYmm}x${sizeZmm} mm)`,
    triangleCount: 12,
    volumeMm3: sizeXmm * sizeYmm * sizeZmm,
    surfaceAreaMm2: 2 * (sizeXmm * sizeYmm + sizeYmm * sizeZmm + sizeXmm * sizeZmm),
    minWallThicknessMm: Math.min(sizeXmm, sizeYmm, sizeZmm),
    orientations: {
      "+Z_UP": {
        overhangAreaMm2: 0,
        baseContactAreaMm2: sizeXmm * sizeYmm,
        supportVolumeMm3: 0,
      },
      "+X_UP": {
        overhangAreaMm2: 0,
        baseContactAreaMm2: sizeYmm * sizeZmm,
        supportVolumeMm3: 0,
      },
    },
  };
}

/**
 * Analytical closed-form reference matching makeWatertightLBracketTriangles()
 * (90 x 45 x 30 mm conformal 28-triangle L-bracket).
 *
 * @returns {object}
 */
export function analyticalLBracket() {
  // Volume: (20*30 + 70*10) * 45 = 1300 * 45 = 58,500 mm^3
  // Surface area: 2*(1300) + (90 + 30 + 20 + 20 + 70 + 10) * 45 = 2600 + 240*45 = 13,400 mm^2
  return {
    name: "Conformal L-Bracket (90x45x30 mm)",
    triangleCount: 28,
    volumeMm3: 58_500,
    surfaceAreaMm2: 13_400,
    minWallThicknessMm: 10,
    orientations: {
      "+Z_UP": {
        overhangAreaMm2: 0,
        baseContactAreaMm2: 90 * 45,
        supportVolumeMm3: 0,
      },
      "-Z_UP": {
        overhangAreaMm2: 70 * 45,
        baseContactAreaMm2: 20 * 45,
        supportVolumeMm3: 70 * 45 * 20,
      },
      "-X_UP": {
        overhangAreaMm2: 20 * 45,
        baseContactAreaMm2: 10 * 45,
        supportVolumeMm3: 20 * 45 * 70,
      },
      "+Y_UP": {
        overhangAreaMm2: 0,
        baseContactAreaMm2: 1300,
        supportVolumeMm3: 0,
      },
    },
  };
}

/**
 * Generate an exact targetTriangles (default 100,000) watertight hollow cylinder mesh
 * for deterministic performance and memory benchmarking.
 *
 * @param {number} [targetTriangles=100000]
 * @returns {{triangles: Array, analytical: object}}
 */
export function makeDenseBenchmarkSolid(targetTriangles = 100_000) {
  if (!Number.isInteger(targetTriangles) || targetTriangles < 64 || targetTriangles % 8 !== 0) {
    throw new RangeError("targetTriangles must be a multiple of 8 (>= 64).");
  }
  const segments = targetTriangles / 8;
  return {
    triangles: makeHollowCylinderTriangles(30, 20, 40, segments),
    analytical: analyticalHollowCylinder(30, 20, 40, segments),
  };
}

/**
 * Re-exported tolerance reference for tests verifying base-contact detection.
 */
export const PARAMETRIC_SOLID_NOTES = Object.freeze({
  plateToleranceMm: PLATE_TOLERANCE_MM,
});
