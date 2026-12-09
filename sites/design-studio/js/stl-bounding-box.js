/**
 * Deterministic STL mesh geometry analyzer and synthetic STL test-solid generators.
 *
 * Phase 2 scope:
 * - ASCII STL and Binary STL parsing (including binary headers starting with "solid ")
 * - Hard triangle count limit (MAX_TRIANGLES)
 * - Explicit coordinate unit selector ("mm" default, "cm", "in")
 * - Edge-matched 2-manifold watertightness check
 * - Signed tetrahedron mesh volume with volumeReliable flag
 * - Six canonical build orientations with overhang area excluding the build plate
 * - Single-line "notMeasured" disclosures for every output group
 *
 * Contains no proprietary CAD data and no real machine, laser, or process parameters.
 */

import {
  ADVANCED_ANALYSIS_THRESHOLDS,
  ADVANCED_NOT_MEASURED_NOTES,
  buildTriangleBvh,
  computeMinimumWallThickness,
  computeOrientationSupportVolume,
  computeSyntheticLayerCount,
} from "./stl-advanced-analysis.js";

const round3 = (value) => Number(value.toFixed(3));

/**
 * Documented geometric thresholds and numerical tolerances.
 */
export const STL_THRESHOLDS = Object.freeze({
  // Caps synchronous browser memory (~15-20 MB edge map) and main-thread parse time (<200 ms),
  // rejecting excessively dense or malformed STL files deterministically.
  MAX_TRIANGLES: 100_000,

  // STL files carry dimensionless numbers. Coordinates are scaled to canonical millimeters
  // before quantization, edge matching, area, and volume integration.
  UNIT_TO_MM: Object.freeze({
    mm: 1,
    cm: 10,
    in: 25.4,
  }),

  // Vertex welding grid in canonical millimeters (0.0001 mm = 0.1 micrometer).
  // Binary STL uses IEEE-754 float32 (~7 decimal digits, ~1e-5 mm noise at 100-300 mm scale);
  // snapping at 1e-4 mm merges float32/ASCII rounding noise without closing real >=0.001 mm gaps.
  VERTEX_QUANTIZE_MM: 1e-4,

  // Triangles with cross-product area <= 1e-8 mm^2 (collinear or collapsed vertices) have
  // undefined normals and break 2-manifold edge pairing, so they are flagged as degenerate.
  DEGENERATE_AREA_EPS_MM2: 1e-8,

  // Minimum positive signed volume (0.001 mm^3) required alongside watertightness for
  // volumeReliable to be true. Zero or negative signed volume indicates collapsed or
  // inward-inverted winding.
  MIN_RELIABLE_VOLUME_MM3: 1e-3,

  // Standard 45-degree overhang threshold measured from the vertical build axis (equivalently
  // 45 degrees from the horizontal build plate). A downward-facing face with outward unit
  // normal n and unit up vector u has dot(n, u) = -cos(theta_from_down). When theta_from_down < 45 deg,
  // dot(n, u) < -cos(45 deg). Adding OVERHANG_COS_EPS (1e-6) treats an exact 45-degree chamfer
  // as self-supporting rather than floating-point jittering into overhang.
  OVERHANG_MAX_ANGLE_DEG: 45,
  OVERHANG_COS_THRESHOLD: Math.SQRT1_2,
  OVERHANG_COS_EPS: 1e-6,

  // Downward-facing triangles whose three vertices all lie within 0.05 mm of the orientation's
  // lowest plane (h_min) rest directly on the build plate (baseContactAreaMm2) and are excluded
  // from unsupported overhangAreaMm2.
  BUILD_PLATE_TOLERANCE_MM: 0.05,

  // Tie-breaking tolerances when ranking the six canonical orientations.
  ORIENTATION_AREA_TIE_EPS_MM2: 1e-3,
  ORIENTATION_HEIGHT_TIE_EPS_MM: 1e-3,
});

export const SUPPORTED_UNITS = Object.freeze({
  mm: Object.freeze({
    id: "mm",
    scaleToMm: 1,
    label: "Millimeters (mm, default — 1 STL unit = 1 mm)",
  }),
  cm: Object.freeze({
    id: "cm",
    scaleToMm: 10,
    label: "Centimeters (cm — 1 STL unit = 10 mm)",
  }),
  in: Object.freeze({
    id: "in",
    scaleToMm: 25.4,
    label: "Inches (in — 1 STL unit = 25.4 mm)",
  }),
});

/**
 * Six canonical axis-aligned build orientations.
 * Each defines the part axis pointing upward (+up), the face resting on the build plate,
 * and a right-handed (det = +1) coordinate transform into build coordinates (X_b, Y_b, Z_b = height).
 */
export const CANONICAL_ORIENTATIONS = Object.freeze([
  Object.freeze({
    id: "+Z_UP",
    label: "+Z up (-Z face on build plate)",
    upVector: Object.freeze([0, 0, 1]),
    mapSize: (sx, sy, sz) => ({ x: sx, y: sy, z: sz }),
    mapPoint: (x, y, z) => [x, y, z],
  }),
  Object.freeze({
    id: "-Z_UP",
    label: "-Z up (+Z face on build plate)",
    upVector: Object.freeze([0, 0, -1]),
    mapSize: (sx, sy, sz) => ({ x: sx, y: sy, z: sz }),
    mapPoint: (x, y, z) => [x, -y, -z],
  }),
  Object.freeze({
    id: "+Y_UP",
    label: "+Y up (-Y face on build plate)",
    upVector: Object.freeze([0, 1, 0]),
    mapSize: (sx, sy, sz) => ({ x: sx, y: sz, z: sy }),
    mapPoint: (x, y, z) => [x, -z, y],
  }),
  Object.freeze({
    id: "-Y_UP",
    label: "-Y up (+Y face on build plate)",
    upVector: Object.freeze([0, -1, 0]),
    mapSize: (sx, sy, sz) => ({ x: sx, y: sz, z: sy }),
    mapPoint: (x, y, z) => [x, z, -y],
  }),
  Object.freeze({
    id: "+X_UP",
    label: "+X up (-X face on build plate)",
    upVector: Object.freeze([1, 0, 0]),
    mapSize: (sx, sy, sz) => ({ x: sz, y: sy, z: sx }),
    mapPoint: (x, y, z) => [-z, y, x],
  }),
  Object.freeze({
    id: "-X_UP",
    label: "-X up (+X face on build plate)",
    upVector: Object.freeze([-1, 0, 0]),
    mapSize: (sx, sy, sz) => ({ x: sz, y: sy, z: sx }),
    mapPoint: (x, y, z) => [z, y, -x],
  }),
]);

export const STL_NOT_MEASURED_NOTES = Object.freeze({
  mesh: "Not measured: NURBS chordal deviation, surface roughness, and vertex normal smoothing are not measured.",
  unitsAndBounds: "Not measured: Embedded CAD file units (STL carries none) and GD&T tolerances are not measured.",
  watertightness: "Not measured: Triangle-triangle self-intersections, internal voids, and disconnected nested shells are not detected by edge matching.",
  volume: "Not measured: Slicer infill percentage, internal support lattices, and thermal shrinkage mass changes are not measured.",
  overhang: "Not measured: Horizontal bridge span limits, local thermal curling, and support removal accessibility are not simulated.",
  orientations: "Not measured: Non-90-degree rotations, anisotropic layer strength, and bed adhesion peel forces are not evaluated.",
  wallThickness: ADVANCED_NOT_MEASURED_NOTES.wallThickness,
  supportVolume: ADVANCED_NOT_MEASURED_NOTES.supportVolume,
  layerCount: ADVANCED_NOT_MEASURED_NOTES.layerCount,
});

/**
 * Convert an outward-oriented CCW quad (p0, p1, p2, p3) into two triangles.
 *
 * @param {number[]} p0
 * @param {number[]} p1
 * @param {number[]} p2
 * @param {number[]} p3
 * @param {number[]} normal
 * @returns {Array<{normal: number[], vertices: number[][]}>}
 */
function makeQuadTriangles(p0, p1, p2, p3, normal) {
  return [
    { normal, vertices: [p0, p1, p2] },
    { normal, vertices: [p0, p2, p3] },
  ];
}

/**
 * Generate outward-oriented triangles for an axis-aligned box, optionally omitting faces.
 *
 * @param {number} minX
 * @param {number} minY
 * @param {number} minZ
 * @param {number} maxX
 * @param {number} maxY
 * @param {number} maxZ
 * @param {Set<string>} [omitFaces]
 * @returns {Array<{normal: number[], vertices: number[][]}>}
 */
export function makeBoxTriangles(minX, minY, minZ, maxX, maxY, maxZ, omitFaces = new Set()) {
  const tris = [];
  if (!omitFaces.has("-Z")) {
    tris.push(...makeQuadTriangles(
      [minX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ], [maxX, minY, minZ], [0, 0, -1],
    ));
  }
  if (!omitFaces.has("+Z")) {
    tris.push(...makeQuadTriangles(
      [minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ], [0, 0, 1],
    ));
  }
  if (!omitFaces.has("-Y")) {
    tris.push(...makeQuadTriangles(
      [minX, minY, minZ], [maxX, minY, minZ], [maxX, minY, maxZ], [minX, minY, maxZ], [0, -1, 0],
    ));
  }
  if (!omitFaces.has("+Y")) {
    tris.push(...makeQuadTriangles(
      [minX, maxY, minZ], [minX, maxY, maxZ], [maxX, maxY, maxZ], [maxX, maxY, minZ], [0, 1, 0],
    ));
  }
  if (!omitFaces.has("-X")) {
    tris.push(...makeQuadTriangles(
      [minX, minY, minZ], [minX, minY, maxZ], [minX, maxY, maxZ], [minX, maxY, minZ], [-1, 0, 0],
    ));
  }
  if (!omitFaces.has("+X")) {
    tris.push(...makeQuadTriangles(
      [maxX, minY, minZ], [maxX, maxY, minZ], [maxX, maxY, maxZ], [maxX, minY, maxZ], [1, 0, 0],
    ));
  }
  return tris;
}

/**
 * Generate a conformal, watertight 2-manifold L-bracket mesh (28 triangles, 42 matched edges,
 * zero internal diaphragms, zero T-junctions) from a 2x2 X-Z voxel grid extruded along Y.
 *
 * Occupied cells:
 * - Bottom-left:  [-45..-25, 0..45, 0..10]  (volume =  9,000 mm^3)
 * - Bottom-right: [-25..45,  0..45, 0..10]  (volume = 31,500 mm^3)
 * - Top-left:     [-45..-25, 0..45, 10..30] (volume = 18,000 mm^3)
 * Total exact volume = 58,500 mm^3 = 58.5 cm^3.
 *
 * @returns {Array<{normal: number[], vertices: number[][]}>}
 */
export function makeWatertightLBracketTriangles() {
  const xs = [-45, -25, 45];
  const y0 = 0;
  const y1 = 45;
  const zs = [0, 10, 30];
  const occupied = (ix, iz) => (ix === 0 && iz === 0) || (ix === 1 && iz === 0) || (ix === 0 && iz === 1);

  const tris = [];
  for (let ix = 0; ix < 2; ix += 1) {
    for (let iz = 0; iz < 2; iz += 1) {
      if (!occupied(ix, iz)) continue;
      const omit = new Set();
      if (occupied(ix - 1, iz)) omit.add("-X");
      if (occupied(ix + 1, iz)) omit.add("+X");
      if (occupied(ix, iz - 1)) omit.add("-Z");
      if (occupied(ix, iz + 1)) omit.add("+Z");
      tris.push(...makeBoxTriangles(xs[ix], y0, zs[iz], xs[ix + 1], y1, zs[iz + 1], omit));
    }
  }
  return tris;
}

/**
 * Generate an open-top box shell (missing the +Z lid: 10 triangles, 4 open boundary edges)
 * to deterministically verify non-watertight edge detection and volumeReliable=false.
 *
 * @param {number} sizeX
 * @param {number} sizeY
 * @param {number} sizeZ
 * @returns {Array<{normal: number[], vertices: number[][]}>}
 */
export function makeOpenTopBoxTriangles(sizeX = 40, sizeY = 30, sizeZ = 20) {
  return makeBoxTriangles(0, 0, 0, sizeX, sizeY, sizeZ, new Set(["+Z"]));
}

/**
 * Serialize triangles into a standard little-endian Binary STL buffer.
 *
 * @param {string} headerText
 * @param {Array<{normal: number[], vertices: number[][]}>} triangles
 * @returns {Uint8Array}
 */
export function buildBinaryStl(headerText, triangles) {
  const byteLength = 84 + triangles.length * 50;
  const buffer = new ArrayBuffer(byteLength);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  const encodedHeader = new TextEncoder().encode(headerText.slice(0, 79));
  bytes.set(encodedHeader, 0);
  view.setUint32(80, triangles.length, true);

  let offset = 84;
  for (const tri of triangles) {
    for (let i = 0; i < 3; i += 1) {
      view.setFloat32(offset + i * 4, tri.normal[i], true);
    }
    for (let v = 0; v < 3; v += 1) {
      const base = offset + 12 + v * 12;
      view.setFloat32(base, tri.vertices[v][0], true);
      view.setFloat32(base + 4, tri.vertices[v][1], true);
      view.setFloat32(base + 8, tri.vertices[v][2], true);
    }
    view.setUint16(offset + 48, 0, true);
    offset += 50;
  }
  return bytes;
}

/**
 * Serialize triangles into standard ASCII STL text.
 *
 * @param {string} solidName
 * @param {Array<{normal: number[], vertices: number[][]}>} triangles
 * @returns {string}
 */
export function buildAsciiStl(solidName, triangles) {
  const lines = [`solid ${solidName}`];
  for (const tri of triangles) {
    lines.push(`  facet normal ${tri.normal[0]} ${tri.normal[1]} ${tri.normal[2]}`);
    lines.push("    outer loop");
    for (const vertex of tri.vertices) {
      lines.push(`      vertex ${vertex[0]} ${vertex[1]} ${vertex[2]}`);
    }
    lines.push("    endloop");
    lines.push("  endfacet");
  }
  lines.push(`endsolid ${solidName}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Parse raw ASCII STL text into a flat Float64Array of vertex coordinates (9 numbers per triangle).
 */
function extractAsciiTriangles(text, maxTriangles) {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, reason: "STL text is empty.", field: "stl" };
  }
  if (!/^solid\b/i.test(trimmed)) {
    return { ok: false, reason: "ASCII STL must start with a 'solid' header.", field: "stl" };
  }

  const coords = [];
  let triangleCount = 0;
  let inFacet = false;
  let inLoop = false;
  let verticesInFacet = 0;
  let sawEndSolid = false;

  const lines = trimmed.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    if (index === 0 || (!inFacet && /^solid\b/i.test(line) && triangleCount === 0)) {
      continue;
    }
    if (/^endsolid\b/i.test(line)) {
      if (inFacet || inLoop) {
        return { ok: false, reason: `Malformed ASCII STL: 'endsolid' encountered inside an unclosed facet on line ${index + 1}.`, field: "stl" };
      }
      sawEndSolid = true;
      break;
    }
    if (/^facet\s+normal\b/i.test(line)) {
      if (inFacet) {
        return { ok: false, reason: `Malformed ASCII STL: nested 'facet' on line ${index + 1}.`, field: "stl" };
      }
      inFacet = true;
      verticesInFacet = 0;
      continue;
    }
    if (/^outer\s+loop$/i.test(line)) {
      if (!inFacet || inLoop) {
        return { ok: false, reason: `Malformed ASCII STL: unexpected 'outer loop' on line ${index + 1}.`, field: "stl" };
      }
      inLoop = true;
      continue;
    }
    if (/^vertex\s+/i.test(line)) {
      if (!inFacet || !inLoop) {
        return { ok: false, reason: `Malformed ASCII STL: 'vertex' outside loop on line ${index + 1}.`, field: "stl" };
      }
      const parts = line.split(/\s+/);
      if (parts.length !== 4) {
        return { ok: false, reason: `Malformed ASCII STL vertex on line ${index + 1}.`, field: "stl" };
      }
      const x = Number(parts[1]);
      const y = Number(parts[2]);
      const z = Number(parts[3]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        return { ok: false, reason: `Non-finite vertex coordinate on line ${index + 1}.`, field: "stl" };
      }
      coords.push(x, y, z);
      verticesInFacet += 1;
      continue;
    }
    if (/^endloop$/i.test(line)) {
      if (!inLoop || verticesInFacet !== 3) {
        return { ok: false, reason: `Malformed ASCII STL: facet on line ${index + 1} must contain exactly 3 vertices.`, field: "stl" };
      }
      inLoop = false;
      continue;
    }
    if (/^endfacet$/i.test(line)) {
      if (!inFacet || inLoop || verticesInFacet !== 3) {
        return { ok: false, reason: `Malformed ASCII STL: incomplete facet before 'endfacet' on line ${index + 1}.`, field: "stl" };
      }
      inFacet = false;
      triangleCount += 1;
      if (triangleCount > maxTriangles) {
        return {
          ok: false,
          reason: `ASCII STL exceeds the maximum limit of ${maxTriangles} triangles.`,
          field: "stl",
        };
      }
      continue;
    }
    return { ok: false, reason: `Unrecognized ASCII STL line ${index + 1}: "${line.slice(0, 60)}".`, field: "stl" };
  }

  if (inFacet || inLoop) {
    return { ok: false, reason: "Malformed ASCII STL: unclosed facet at end of file.", field: "stl" };
  }
  if (!sawEndSolid) {
    return { ok: false, reason: "Malformed ASCII STL: missing 'endsolid' footer.", field: "stl" };
  }
  if (triangleCount < 1) {
    return { ok: false, reason: "ASCII STL contains zero triangles.", field: "stl" };
  }
  return { ok: true, format: "ascii", triangleCount, rawCoords: Float64Array.from(coords) };
}

/**
 * Parse raw Binary STL bytes into a flat Float64Array of vertex coordinates (9 numbers per triangle).
 */
function extractBinaryTriangles(bytes, maxTriangles) {
  if (bytes.byteLength < 84) {
    return { ok: false, reason: "Binary STL is shorter than the 84-byte header.", field: "stl" };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const triangleCount = view.getUint32(80, true);
  if (triangleCount < 1) {
    return { ok: false, reason: "Binary STL contains zero triangles.", field: "stl" };
  }
  if (triangleCount > maxTriangles) {
    return {
      ok: false,
      reason: `Binary STL declares ${triangleCount} triangles, exceeding the maximum limit of ${maxTriangles} triangles.`,
      field: "stl",
    };
  }
  const expectedLength = 84 + triangleCount * 50;
  if (bytes.byteLength !== expectedLength) {
    return {
      ok: false,
      reason: `Binary STL length (${bytes.byteLength} bytes) does not match ${triangleCount} triangles (expected ${expectedLength} bytes).`,
      field: "stl",
    };
  }

  const rawCoords = new Float64Array(triangleCount * 9);
  let offset = 84;
  let outIdx = 0;
  for (let i = 0; i < triangleCount; i += 1) {
    for (let v = 0; v < 3; v += 1) {
      const base = offset + 12 + v * 12;
      const x = view.getFloat32(base, true);
      const y = view.getFloat32(base + 4, true);
      const z = view.getFloat32(base + 8, true);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        return { ok: false, reason: `Non-finite vertex coordinate in binary triangle ${i + 1}.`, field: "stl" };
      }
      rawCoords[outIdx] = x;
      rawCoords[outIdx + 1] = y;
      rawCoords[outIdx + 2] = z;
      outIdx += 3;
    }
    offset += 50;
  }
  return { ok: true, format: "binary", triangleCount, rawCoords };
}

/**
 * Extract raw triangle coordinates from either ASCII or Binary STL input.
 */
export function parseStlTriangles(stlInput, maxTriangles = STL_THRESHOLDS.MAX_TRIANGLES) {
  if (typeof stlInput === "string") {
    return extractAsciiTriangles(stlInput, maxTriangles);
  }
  let bytes = null;
  if (stlInput instanceof Uint8Array) {
    bytes = stlInput;
  } else if (stlInput instanceof ArrayBuffer) {
    bytes = new Uint8Array(stlInput);
  } else {
    return { ok: false, reason: "STL input must be a string, ArrayBuffer, or Uint8Array.", field: "stl" };
  }

  if (bytes.byteLength === 0) {
    return { ok: false, reason: "STL file is empty.", field: "stl" };
  }

  if (bytes.byteLength >= 84) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = view.getUint32(80, true);
    // Reject immediately if header declares > maxTriangles and file matches binary framing,
    // or if header matches exact binary length (including binary headers starting with "solid ").
    if (triCount > 0 && 84 + triCount * 50 === bytes.byteLength) {
      if (triCount <= maxTriangles) {
        const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        const looksAscii = /^solid\b/i.test(decoded.trimStart())
          && /\bfacet\s+normal\b/i.test(decoded)
          && /\bendsolid\b/i.test(decoded);
        if (looksAscii) {
          const asciiRes = extractAsciiTriangles(decoded, maxTriangles);
          if (asciiRes.ok) return asciiRes;
        }
      }
      return extractBinaryTriangles(bytes, maxTriangles);
    }
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (/^solid\b/i.test(text.trimStart())) {
    return extractAsciiTriangles(text, maxTriangles);
  }
  return extractBinaryTriangles(bytes, maxTriangles);
}

/**
 * Record one directed half-edge (fromKey -> toKey) into the undirected edge table.
 */
function addHalfEdge(edgeMap, fromKey, toKey) {
  if (fromKey < toKey) {
    const edgeKey = `${fromKey}|${toKey}`;
    let entry = edgeMap.get(edgeKey);
    if (!entry) {
      entry = { forward: 0, reverse: 0 };
      edgeMap.set(edgeKey, entry);
    }
    entry.forward += 1;
  } else {
    const edgeKey = `${toKey}|${fromKey}`;
    let entry = edgeMap.get(edgeKey);
    if (!entry) {
      entry = { forward: 0, reverse: 0 };
      edgeMap.set(edgeKey, entry);
    }
    entry.reverse += 1;
  }
}

/**
 * Full Phase 2 deterministic STL analysis:
 * - Unit scaling (mm / cm / in)
 * - Bounding box in selected unit and canonical mm
 * - Edge-matched 2-manifold watertightness
 * - Signed mesh volume + volumeReliable flag
 * - Six canonical orientation comparison + overhang area excluding build plate
 * - Single-line notMeasured disclosures for every output field
 *
 * @param {ArrayBuffer|Uint8Array|string} stlInput
 * @param {object} [options]
 * @param {string} [options.unit="mm"]
 * @param {string|null} [options.orientationId=null]
 * @param {number} [options.maxTriangles=STL_THRESHOLDS.MAX_TRIANGLES]
 * @returns {object}
 */
export function analyzeStlGeometry(stlInput, options = {}) {
  const unitId = options.unit === undefined ? "mm" : options.unit;
  const unitInfo = SUPPORTED_UNITS[unitId];
  if (!unitInfo) {
    return {
      ok: false,
      reason: `Unsupported unit "${unitId}". Choose "mm", "cm", or "in".`,
      field: "unit",
    };
  }

  const requestedOrientationId = options.orientationId ?? null;
  if (
    requestedOrientationId !== null
    && !CANONICAL_ORIENTATIONS.some((o) => o.id === requestedOrientationId)
  ) {
    return {
      ok: false,
      reason: `Unsupported orientation "${requestedOrientationId}".`,
      field: "orientationId",
    };
  }

  const nominalSliceStepMm = options.nominalSliceStepMm === undefined
    ? ADVANCED_ANALYSIS_THRESHOLDS.DEFAULT_NOMINAL_SLICE_STEP_MM
    : Number(options.nominalSliceStepMm);
  if (
    !Number.isFinite(nominalSliceStepMm)
    || !ADVANCED_ANALYSIS_THRESHOLDS.SUPPORTED_SLICE_STEPS_MM.some((s) => Math.abs(s - nominalSliceStepMm) < 1e-6)
  ) {
    return {
      ok: false,
      reason: `Unsupported synthetic slice step "${options.nominalSliceStepMm}". Choose ${ADVANCED_ANALYSIS_THRESHOLDS.SUPPORTED_SLICE_STEPS_MM.join(", ")} mm.`,
      field: "nominalSliceStepMm",
    };
  }

  const maxTriangles = options.maxTriangles ?? STL_THRESHOLDS.MAX_TRIANGLES;
  const parsed = parseStlTriangles(stlInput, maxTriangles);
  if (!parsed.ok) {
    return parsed;
  }

  const { format, triangleCount, rawCoords } = parsed;
  const scale = unitInfo.scaleToMm;
  const invQuant = 1 / STL_THRESHOLDS.VERTEX_QUANTIZE_MM;

  let rawMinX = Infinity;
  let rawMinY = Infinity;
  let rawMinZ = Infinity;
  let rawMaxX = -Infinity;
  let rawMaxY = -Infinity;
  let rawMaxZ = -Infinity;

  const coordsMm = new Float64Array(rawCoords.length);
  for (let i = 0; i < rawCoords.length; i += 3) {
    const rx = rawCoords[i];
    const ry = rawCoords[i + 1];
    const rz = rawCoords[i + 2];
    if (rx < rawMinX) rawMinX = rx;
    if (ry < rawMinY) rawMinY = ry;
    if (rz < rawMinZ) rawMinZ = rz;
    if (rx > rawMaxX) rawMaxX = rx;
    if (ry > rawMaxY) rawMaxY = ry;
    if (rz > rawMaxZ) rawMaxZ = rz;

    coordsMm[i] = rx * scale;
    coordsMm[i + 1] = ry * scale;
    coordsMm[i + 2] = rz * scale;
  }

  const minMm = {
    x: round3(rawMinX * scale),
    y: round3(rawMinY * scale),
    z: round3(rawMinZ * scale),
  };
  const maxMm = {
    x: round3(rawMaxX * scale),
    y: round3(rawMaxY * scale),
    z: round3(rawMaxZ * scale),
  };
  const exactSizeX = (rawMaxX - rawMinX) * scale;
  const exactSizeY = (rawMaxY - rawMinY) * scale;
  const exactSizeZ = (rawMaxZ - rawMinZ) * scale;
  const sizeMm = {
    x: round3(exactSizeX),
    y: round3(exactSizeY),
    z: round3(exactSizeZ),
  };
  const boundsInSelectedUnit = {
    unit: unitInfo.id,
    unitLabel: unitInfo.label,
    scaleToMm: scale,
    min: { x: round3(rawMinX), y: round3(rawMinY), z: round3(rawMinZ) },
    max: { x: round3(rawMaxX), y: round3(rawMaxY), z: round3(rawMaxZ) },
    size: {
      x: round3(rawMaxX - rawMinX),
      y: round3(rawMaxY - rawMinY),
      z: round3(rawMaxZ - rawMinZ),
    },
  };

  // Precompute triangle normals, areas, signed volume, and half-edge manifold table.
  const edgeMap = new Map();
  let degenerateTriangleCount = 0;
  let signedVolumeMm3Raw = 0;
  let surfaceAreaMm2Raw = 0;

  const validTriNormals = new Float64Array(triangleCount * 3);
  const validTriAreas = new Float64Array(triangleCount);
  const validTriFlags = new Uint8Array(triangleCount);

  for (let t = 0; t < triangleCount; t += 1) {
    const base = t * 9;
    const x0 = coordsMm[base];
    const y0 = coordsMm[base + 1];
    const z0 = coordsMm[base + 2];
    const x1 = coordsMm[base + 3];
    const y1 = coordsMm[base + 4];
    const z1 = coordsMm[base + 5];
    const x2 = coordsMm[base + 6];
    const y2 = coordsMm[base + 7];
    const z2 = coordsMm[base + 8];

    // Signed volume of tetrahedron (origin, v0, v1, v2): (v0 . (v1 x v2)) / 6
    const c12x = y1 * z2 - z1 * y2;
    const c12y = z1 * x2 - x1 * z2;
    const c12z = x1 * y2 - y1 * x2;
    signedVolumeMm3Raw += (x0 * c12x + y0 * c12y + z0 * c12z) / 6;

    // Outward normal and area from winding: (v1 - v0) x (v2 - v0)
    const e1x = x1 - x0;
    const e1y = y1 - y0;
    const e1z = z1 - z0;
    const e2x = x2 - x0;
    const e2y = y2 - y0;
    const e2z = z2 - z0;

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const crossNorm = Math.hypot(nx, ny, nz);
    const areaMm2 = 0.5 * crossNorm;

    const k0 = `${Math.round(x0 * invQuant)},${Math.round(y0 * invQuant)},${Math.round(z0 * invQuant)}`;
    const k1 = `${Math.round(x1 * invQuant)},${Math.round(y1 * invQuant)},${Math.round(z1 * invQuant)}`;
    const k2 = `${Math.round(x2 * invQuant)},${Math.round(y2 * invQuant)},${Math.round(z2 * invQuant)}`;

    if (
      areaMm2 <= STL_THRESHOLDS.DEGENERATE_AREA_EPS_MM2
      || k0 === k1
      || k1 === k2
      || k2 === k0
    ) {
      degenerateTriangleCount += 1;
      continue;
    }

    surfaceAreaMm2Raw += areaMm2;
    validTriFlags[t] = 1;
    validTriAreas[t] = areaMm2;
    validTriNormals[t * 3] = nx / crossNorm;
    validTriNormals[t * 3 + 1] = ny / crossNorm;
    validTriNormals[t * 3 + 2] = nz / crossNorm;

    addHalfEdge(edgeMap, k0, k1);
    addHalfEdge(edgeMap, k1, k2);
    addHalfEdge(edgeMap, k2, k0);
  }

  let matchedEdgePairs = 0;
  let openBoundaryEdges = 0;
  let nonManifoldEdges = 0;
  let conflictingWindingEdges = 0;

  for (const { forward, reverse } of edgeMap.values()) {
    const total = forward + reverse;
    if (forward === 1 && reverse === 1) {
      matchedEdgePairs += 1;
    } else if (total === 1) {
      openBoundaryEdges += 1;
    } else if ((forward === 2 && reverse === 0) || (forward === 0 && reverse === 2)) {
      conflictingWindingEdges += 1;
    } else {
      nonManifoldEdges += 1;
    }
  }

  const isWatertight = degenerateTriangleCount === 0
    && openBoundaryEdges === 0
    && nonManifoldEdges === 0
    && conflictingWindingEdges === 0
    && matchedEdgePairs > 0;

  const signedVolumeMm3 = round3(signedVolumeMm3Raw);
  const signedVolumeCm3 = round3(signedVolumeMm3Raw / 1000);
  const volumeReliable = isWatertight && signedVolumeMm3Raw > STL_THRESHOLDS.MIN_RELIABLE_VOLUME_MM3;

  let volumeReliabilityReason = "Closed outward-oriented 2-manifold mesh.";
  if (!isWatertight) {
    const defects = [];
    if (openBoundaryEdges > 0) defects.push(`${openBoundaryEdges} open boundary edge(s)`);
    if (nonManifoldEdges > 0) defects.push(`${nonManifoldEdges} non-manifold edge(s)`);
    if (conflictingWindingEdges > 0) defects.push(`${conflictingWindingEdges} conflicting-winding edge(s)`);
    if (degenerateTriangleCount > 0) defects.push(`${degenerateTriangleCount} degenerate triangle(s)`);
    volumeReliabilityReason = `Unreliable: mesh is not watertight (${defects.join(", ") || "no closed shell"}); signed volume depends on the coordinate origin.`;
  } else if (signedVolumeMm3Raw < -STL_THRESHOLDS.MIN_RELIABLE_VOLUME_MM3) {
    volumeReliabilityReason = "Unreliable: watertight mesh has negative signed volume (inward-inverted triangle normals).";
  } else if (!volumeReliable) {
    volumeReliabilityReason = "Unreliable: signed mesh volume is near zero.";
  }

  // Build triangle BVH for wall-thickness ray casting and per-orientation support clipping.
  const bvh = buildTriangleBvh(coordsMm, validTriFlags, triangleCount);
  const wallThickness = computeMinimumWallThickness({
    coordsMm,
    validTriFlags,
    validTriNormals,
    triangleCount,
    volumeReliable,
    bvh,
  });

  // Six-orientation comparison: overhang area excluding build plate, support volume, and synthetic layers.
  const overhangDotCutoff = -(STL_THRESHOLDS.OVERHANG_COS_THRESHOLD + STL_THRESHOLDS.OVERHANG_COS_EPS);
  const plateTol = STL_THRESHOLDS.BUILD_PLATE_TOLERANCE_MM;

  const orientations = CANONICAL_ORIENTATIONS.map((orient, canonicalIndex) => {
    const [ux, uy, uz] = orient.upVector;
    // Minimum projection along upVector locates the build plate plane h = 0.
    let minProj = Infinity;
    for (let i = 0; i < coordsMm.length; i += 3) {
      const proj = coordsMm[i] * ux + coordsMm[i + 1] * uy + coordsMm[i + 2] * uz;
      if (proj < minProj) minProj = proj;
    }

    let overhangAreaMm2Acc = 0;
    let baseContactAreaMm2Acc = 0;
    let overhangTriangleCount = 0;

    for (let t = 0; t < triangleCount; t += 1) {
      if (!validTriFlags[t]) continue;
      const nBase = t * 3;
      const dotUp = validTriNormals[nBase] * ux + validTriNormals[nBase + 1] * uy + validTriNormals[nBase + 2] * uz;
      if (dotUp < overhangDotCutoff) {
        const vBase = t * 9;
        const h0 = (coordsMm[vBase] * ux + coordsMm[vBase + 1] * uy + coordsMm[vBase + 2] * uz) - minProj;
        const h1 = (coordsMm[vBase + 3] * ux + coordsMm[vBase + 4] * uy + coordsMm[vBase + 5] * uz) - minProj;
        const h2 = (coordsMm[vBase + 6] * ux + coordsMm[vBase + 7] * uy + coordsMm[vBase + 8] * uz) - minProj;
        const maxVertexHeight = Math.max(h0, h1, h2);

        if (maxVertexHeight <= plateTol) {
          // Resting on the build plate: excluded from unsupported overhang area.
          baseContactAreaMm2Acc += validTriAreas[t];
        } else {
          overhangAreaMm2Acc += validTriAreas[t];
          overhangTriangleCount += 1;
        }
      }
    }

    const mappedSize = orient.mapSize(exactSizeX, exactSizeY, exactSizeZ);
    const orientedSizeMm = {
      x: round3(mappedSize.x),
      y: round3(mappedSize.y),
      z: round3(mappedSize.z),
    };
    const support = computeOrientationSupportVolume({
      coordsMm,
      validTriFlags,
      validTriNormals,
      validTriAreas,
      triangleCount,
      upVector: orient.upVector,
      minProj,
      overhangDotCutoff,
      plateToleranceMm: plateTol,
      bvh,
    });
    const layerCount = computeSyntheticLayerCount(mappedSize.z, nominalSliceStepMm);

    return {
      id: orient.id,
      label: orient.label,
      canonicalIndex,
      orientedSizeMm,
      buildHeightMm: orientedSizeMm.z,
      layerCount,
      overhangAreaMm2: round3(overhangAreaMm2Acc),
      overhangAreaCm2: round3(overhangAreaMm2Acc / 100),
      baseContactAreaMm2: round3(baseContactAreaMm2Acc),
      baseContactAreaCm2: round3(baseContactAreaMm2Acc / 100),
      overhangTriangleCount,
      supportVolumeMm3: support.supportVolumeMm3,
      supportVolumeCm3: support.supportVolumeCm3,
      plateSupportVolumeCm3: support.plateSupportVolumeCm3,
      partToPartSupportVolumeCm3: support.partToPartSupportVolumeCm3,
    };
  });

  const ranked = [...orientations].sort((a, b) => {
    if (Math.abs(a.overhangAreaMm2 - b.overhangAreaMm2) > STL_THRESHOLDS.ORIENTATION_AREA_TIE_EPS_MM2) {
      return a.overhangAreaMm2 - b.overhangAreaMm2;
    }
    if (Math.abs(a.buildHeightMm - b.buildHeightMm) > STL_THRESHOLDS.ORIENTATION_HEIGHT_TIE_EPS_MM) {
      return a.buildHeightMm - b.buildHeightMm;
    }
    if (Math.abs(b.baseContactAreaMm2 - a.baseContactAreaMm2) > STL_THRESHOLDS.ORIENTATION_AREA_TIE_EPS_MM2) {
      return b.baseContactAreaMm2 - a.baseContactAreaMm2;
    }
    return a.canonicalIndex - b.canonicalIndex;
  });

  const recommendedOrientationId = ranked[0].id;
  const activeOrientationId = requestedOrientationId || recommendedOrientationId;

  const cleanOrientations = orientations.map(({ canonicalIndex: _idx, ...rest }) => ({
    ...rest,
    isRecommended: rest.id === recommendedOrientationId,
    isSelected: rest.id === activeOrientationId,
  }));
  const selectedOrientation = cleanOrientations.find((o) => o.id === activeOrientationId);

  return {
    ok: true,
    format,
    triangleCount,
    maxTrianglesLimit: maxTriangles,
    surfaceAreaMm2: round3(surfaceAreaMm2Raw),
    minMm,
    maxMm,
    sizeMm,
    boundsInSelectedUnit,
    watertightness: {
      isWatertight,
      matchedEdgePairs,
      openBoundaryEdges,
      nonManifoldEdges,
      conflictingWindingEdges,
      degenerateTriangleCount,
      vertexQuantizeMm: STL_THRESHOLDS.VERTEX_QUANTIZE_MM,
    },
    volume: {
      signedVolumeMm3,
      signedVolumeCm3,
      volumeReliable,
      volumeReliabilityReason,
      volumeMm3: volumeReliable ? signedVolumeMm3 : null,
      volumeCm3: volumeReliable ? signedVolumeCm3 : null,
      boundingBoxVolumeCm3: round3((exactSizeX * exactSizeY * exactSizeZ) / 1000),
    },
    wallThickness,
    nominalSliceStepMm,
    isSyntheticSliceStep: true,
    layerCount: selectedOrientation.layerCount,
    recommendedOrientationId,
    selectedOrientationId: activeOrientationId,
    selectedOrientation,
    orientations: cleanOrientations,
    thresholds: {
      maxTriangles,
      vertexQuantizeMm: STL_THRESHOLDS.VERTEX_QUANTIZE_MM,
      degenerateAreaEpsMm2: STL_THRESHOLDS.DEGENERATE_AREA_EPS_MM2,
      overhangMaxAngleDeg: STL_THRESHOLDS.OVERHANG_MAX_ANGLE_DEG,
      buildPlateToleranceMm: STL_THRESHOLDS.BUILD_PLATE_TOLERANCE_MM,
      maxWallRaySamples: ADVANCED_ANALYSIS_THRESHOLDS.MAX_WALL_RAY_SAMPLES,
      oppositeNormalToleranceDeg: ADVANCED_ANALYSIS_THRESHOLDS.OPPOSITE_NORMAL_TOLERANCE_DEG,
      defaultNominalSliceStepMm: ADVANCED_ANALYSIS_THRESHOLDS.DEFAULT_NOMINAL_SLICE_STEP_MM,
    },
    notMeasured: { ...STL_NOT_MEASURED_NOTES },
  };
}

/**
 * Backward-compatible alias returning the full deterministic STL analysis object
 * (which includes format, triangleCount, minMm, maxMm, sizeMm at top level).
 */
export function computeStlBoundingBox(stlInput, options = {}) {
  return analyzeStlGeometry(stlInput, options);
}

/**
 * Built-in hand-calculable synthetic STL test solids (no proprietary CAD or real-world models).
 */
export const SYNTHETIC_STL_SAMPLES = Object.freeze({
  calibration_cube_20mm: Object.freeze({
    id: "calibration_cube_20mm",
    name: "Synthetic Calibration Cube (20x20x20 mm)",
    description: "Closed 12-triangle binary STL cube (exact volume 8.000 cm3, 0 overhang in all 6 orientations).",
    isSynthetic: true,
    payload: buildBinaryStl(
      "Synthetic Calibration Cube 20mm Binary STL",
      makeBoxTriangles(0, 0, 0, 20, 20, 20),
    ),
  }),
  mounting_bracket_90x45x30: Object.freeze({
    id: "mounting_bracket_90x45x30",
    name: "Synthetic Watertight L-Bracket (90x45x30 mm)",
    description: "Conformal 28-triangle 2-manifold ASCII STL L-bracket (exact volume 58.500 cm3 vs 121.500 cm3 bbox).",
    isSynthetic: true,
    payload: buildAsciiStl("synthetic_l_bracket", makeWatertightLBracketTriangles()),
  }),
  open_top_box_40x30x20: Object.freeze({
    id: "open_top_box_40x30x20",
    name: "Synthetic Open-Top Box Shell (40x30x20 mm)",
    description: "Non-watertight 10-triangle ASCII STL open box missing +Z lid (4 open boundary edges, volumeReliable=false).",
    isSynthetic: true,
    payload: buildAsciiStl("synthetic_open_top_box", makeOpenTopBoxTriangles(40, 30, 20)),
  }),
  oversized_beam_320x80x60: Object.freeze({
    id: "oversized_beam_320x80x60",
    name: "Synthetic Oversized Beam (320x80x60 mm)",
    description: "Closed 12-triangle ASCII STL beam (1536.000 cm3) exceeding the 250 mm synthetic workshop envelope.",
    isSynthetic: true,
    payload: buildAsciiStl(
      "synthetic_oversized_beam",
      makeBoxTriangles(0, 0, -10, 320, 80, 50),
    ),
  }),
});

export { ADVANCED_ANALYSIS_THRESHOLDS } from "./stl-advanced-analysis.js";
export {
  analyticalBox,
  analyticalHollowCylinder,
  analyticalLBracket,
  analyticalPerforatedPlate,
  makeDenseBenchmarkSolid,
  makeHollowCylinderTriangles,
  makePerforatedPlateTriangles,
} from "./parametric-solids.js";
