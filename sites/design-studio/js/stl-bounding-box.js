/**
 * Deterministic STL bounding-box parser and synthetic STL test-solid generators.
 *
 * Phase 1 geometry scope: supports ASCII STL and Binary STL axis-aligned bounding
 * box calculation only. Contains no mesh volume, wall-thickness, or real machine logic.
 */

const roundMm = (value) => Number(value.toFixed(3));

/**
 * Generate 12 outward-oriented triangles for an axis-aligned box.
 *
 * @param {number} minX
 * @param {number} minY
 * @param {number} minZ
 * @param {number} maxX
 * @param {number} maxY
 * @param {number} maxZ
 * @returns {Array<{normal: number[], vertices: number[][]}>}
 */
function makeBoxTriangles(minX, minY, minZ, maxX, maxY, maxZ) {
  return [
    // -Z face
    { normal: [0, 0, -1], vertices: [[minX, minY, minZ], [maxX, maxY, minZ], [maxX, minY, minZ]] },
    { normal: [0, 0, -1], vertices: [[minX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ]] },
    // +Z face
    { normal: [0, 0, 1], vertices: [[minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ]] },
    { normal: [0, 0, 1], vertices: [[minX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ]] },
    // -Y face
    { normal: [0, -1, 0], vertices: [[minX, minY, minZ], [maxX, minY, minZ], [maxX, minY, maxZ]] },
    { normal: [0, -1, 0], vertices: [[minX, minY, minZ], [maxX, minY, maxZ], [minX, minY, maxZ]] },
    // +Y face
    { normal: [0, 1, 0], vertices: [[minX, maxY, minZ], [maxX, maxY, maxZ], [maxX, maxY, minZ]] },
    { normal: [0, 1, 0], vertices: [[minX, maxY, minZ], [minX, maxY, maxZ], [maxX, maxY, maxZ]] },
    // -X face
    { normal: [-1, 0, 0], vertices: [[minX, minY, minZ], [minX, minY, maxZ], [minX, maxY, maxZ]] },
    { normal: [-1, 0, 0], vertices: [[minX, minY, minZ], [minX, maxY, maxZ], [minX, maxY, minZ]] },
    // +X face
    { normal: [1, 0, 0], vertices: [[maxX, minY, minZ], [maxX, maxY, maxZ], [maxX, minY, maxZ]] },
    { normal: [1, 0, 0], vertices: [[maxX, minY, minZ], [maxX, maxY, minZ], [maxX, maxY, maxZ]] },
  ];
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

function parseAsciiStl(text) {
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, reason: "STL text is empty.", field: "stl" };
  }
  if (!/^solid\b/i.test(trimmed)) {
    return { ok: false, reason: "ASCII STL must start with a 'solid' header.", field: "stl" };
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  let triangleCount = 0;
  let inFacet = false;
  let inLoop = false;
  let verticesInFacet = 0;
  let sawEndSolid = false;

  const lines = trimmed.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) {
      continue;
    }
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
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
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

  return {
    ok: true,
    format: "ascii",
    triangleCount,
    minMm: { x: roundMm(minX), y: roundMm(minY), z: roundMm(minZ) },
    maxMm: { x: roundMm(maxX), y: roundMm(maxY), z: roundMm(maxZ) },
    sizeMm: {
      x: roundMm(maxX - minX),
      y: roundMm(maxY - minY),
      z: roundMm(maxZ - minZ),
    },
  };
}

function parseBinaryStl(bytes) {
  if (bytes.byteLength < 84) {
    return { ok: false, reason: "Binary STL is shorter than the 84-byte header.", field: "stl" };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const triangleCount = view.getUint32(80, true);
  if (triangleCount < 1) {
    return { ok: false, reason: "Binary STL contains zero triangles.", field: "stl" };
  }
  const expectedLength = 84 + triangleCount * 50;
  if (bytes.byteLength !== expectedLength) {
    return {
      ok: false,
      reason: `Binary STL length (${bytes.byteLength} bytes) does not match ${triangleCount} triangles (expected ${expectedLength} bytes).`,
      field: "stl",
    };
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  let offset = 84;
  for (let i = 0; i < triangleCount; i += 1) {
    for (let v = 0; v < 3; v += 1) {
      const base = offset + 12 + v * 12;
      const x = view.getFloat32(base, true);
      const y = view.getFloat32(base + 4, true);
      const z = view.getFloat32(base + 8, true);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        return { ok: false, reason: `Non-finite vertex coordinate in binary triangle ${i + 1}.`, field: "stl" };
      }
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    offset += 50;
  }

  return {
    ok: true,
    format: "binary",
    triangleCount,
    minMm: { x: roundMm(minX), y: roundMm(minY), z: roundMm(minZ) },
    maxMm: { x: roundMm(maxX), y: roundMm(maxY), z: roundMm(maxZ) },
    sizeMm: {
      x: roundMm(maxX - minX),
      y: roundMm(maxY - minY),
      z: roundMm(maxZ - minZ),
    },
  };
}

/**
 * Deterministically compute the axis-aligned bounding box of an ASCII or Binary STL.
 *
 * @param {ArrayBuffer|Uint8Array|string} stlInput
 * @returns {object}
 */
export function computeStlBoundingBox(stlInput) {
  if (typeof stlInput === "string") {
    return parseAsciiStl(stlInput);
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

  // Handle the classic case of a Binary STL whose 80-byte header begins with "solid ".
  if (bytes.byteLength >= 84) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = view.getUint32(80, true);
    if (triCount > 0 && 84 + triCount * 50 === bytes.byteLength) {
      const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      const looksAscii = /^solid\b/i.test(decoded.trimStart())
        && /\bfacet\s+normal\b/i.test(decoded)
        && /\bendsolid\b/i.test(decoded);
      if (looksAscii) {
        const asciiResult = parseAsciiStl(decoded);
        if (asciiResult.ok) {
          return asciiResult;
        }
      }
      return parseBinaryStl(bytes);
    }
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (/^solid\b/i.test(text.trimStart())) {
    return parseAsciiStl(text);
  }
  return parseBinaryStl(bytes);
}

/**
 * Built-in synthetic STL test solids (no proprietary CAD or real-world models).
 */
export const SYNTHETIC_STL_SAMPLES = Object.freeze({
  calibration_cube_20mm: Object.freeze({
    id: "calibration_cube_20mm",
    name: "Synthetic Calibration Cube (20x20x20 mm)",
    description: "Synthetic 12-triangle binary STL cube spanning [0, 20] mm on all axes.",
    isSynthetic: true,
    payload: buildBinaryStl(
      "Synthetic Calibration Cube 20mm Binary STL",
      makeBoxTriangles(0, 0, 0, 20, 20, 20),
    ),
  }),
  mounting_bracket_90x45x30: Object.freeze({
    id: "mounting_bracket_90x45x30",
    name: "Synthetic L-Bracket (90x45x30 mm)",
    description: "Synthetic 24-triangle ASCII STL bracket spanning [-45..45, 0..45, 0..30] mm.",
    isSynthetic: true,
    payload: buildAsciiStl("synthetic_l_bracket", [
      ...makeBoxTriangles(-45, 0, 0, 45, 45, 10),
      ...makeBoxTriangles(-45, 0, 10, -25, 45, 30),
    ]),
  }),
  oversized_beam_320x80x60: Object.freeze({
    id: "oversized_beam_320x80x60",
    name: "Synthetic Oversized Beam (320x80x60 mm)",
    description: "Synthetic 12-triangle ASCII STL beam exceeding the 250 mm synthetic X envelope.",
    isSynthetic: true,
    payload: buildAsciiStl(
      "synthetic_oversized_beam",
      makeBoxTriangles(0, 0, -10, 320, 80, 50),
    ),
  }),
});
