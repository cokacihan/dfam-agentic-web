/**
 * Stage 2 pure deterministic mesh geometry analyzers:
 * - BVH-accelerated Möller–Trumbore ray casting over non-degenerate triangles
 * - Minimum wall thickness estimation (inward opposite-normal ray casting)
 * - Per-orientation support column volume estimate (downward ray-clipped to part/plate)
 * - Synthetic nominal layer count (explicitly synthetic, no real machine recipe)
 *
 * Contains no DOM/Worker globals so it executes identically in browsers, Web Workers, and Node.
 */

const round3 = (value) => Number(value.toFixed(3));

export const ADVANCED_ANALYSIS_THRESHOLDS = Object.freeze({
  MAX_WALL_RAY_SAMPLES: 4000,
  RAY_ORIGIN_EPS_MM: 1e-4,
  OPPOSITE_NORMAL_DOT_MAX: -Math.SQRT1_2, // >= 135 deg between normals (+/-45 deg cone)
  OPPOSITE_NORMAL_TOLERANCE_DEG: 45,
  BVH_MAX_LEAF_TRIS: 8,
  LAYER_DIV_EPS: 1e-9,
  DEFAULT_NOMINAL_SLICE_STEP_MM: 0.2,
  SUPPORTED_SLICE_STEPS_MM: Object.freeze([0.1, 0.2, 0.3]),
});

export const ADVANCED_NOT_MEASURED_NOTES = Object.freeze({
  wallThickness:
    "Not measured: Local pinches narrower than triangle centroid spacing, corner-to-corner diagonal thickness, and extrusion nozzle width limits are not measured.",
  supportVolume:
    "Not measured: Solid projected prism volume is an upper bound; lattice/tree support porosity, horizontal bridge survival, and post-build support removal access are not simulated.",
  layerCount:
    "Not measured: Nominal synthetic layer step only; adaptive slicing, first-layer raft compensation, and real print time or thermal cooling per layer are not modeled.",
});

/**
 * Compact flat-array binary AABB Bounding Volume Hierarchy for fast triangle ray-casting.
 *
 * @param {Float64Array} coordsMm
 * @param {Uint8Array} validTriFlags
 * @param {number} triangleCount
 * @returns {object|null}
 */
export function buildTriangleBvh(coordsMm, validTriFlags, triangleCount) {
  let validCount = 0;
  for (let t = 0; t < triangleCount; t += 1) {
    if (validTriFlags[t]) validCount += 1;
  }
  if (validCount === 0) return null;

  const triIndices = new Int32Array(validCount);
  const triMinX = new Float64Array(triangleCount);
  const triMinY = new Float64Array(triangleCount);
  const triMinZ = new Float64Array(triangleCount);
  const triMaxX = new Float64Array(triangleCount);
  const triMaxY = new Float64Array(triangleCount);
  const triMaxZ = new Float64Array(triangleCount);
  const triCenX = new Float64Array(triangleCount);
  const triCenY = new Float64Array(triangleCount);
  const triCenZ = new Float64Array(triangleCount);

  let writeIdx = 0;
  for (let t = 0; t < triangleCount; t += 1) {
    if (!validTriFlags[t]) continue;
    triIndices[writeIdx] = t;
    writeIdx += 1;

    const b = t * 9;
    const x0 = coordsMm[b];
    const y0 = coordsMm[b + 1];
    const z0 = coordsMm[b + 2];
    const x1 = coordsMm[b + 3];
    const y1 = coordsMm[b + 4];
    const z1 = coordsMm[b + 5];
    const x2 = coordsMm[b + 6];
    const y2 = coordsMm[b + 7];
    const z2 = coordsMm[b + 8];

    triMinX[t] = x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2);
    triMinY[t] = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2);
    triMinZ[t] = z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2);
    triMaxX[t] = x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2);
    triMaxY[t] = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
    triMaxZ[t] = z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2);
    triCenX[t] = (x0 + x1 + x2) / 3;
    triCenY[t] = (y0 + y1 + y2) / 3;
    triCenZ[t] = (z0 + y1 - y1 + y2 + z1 + z2) / 3;
  }

  // Recompute triCenY accurately (keep formula crystal clear).
  for (let i = 0; i < validCount; i += 1) {
    const t = triIndices[i];
    const b = t * 9;
    triCenY[t] = (coordsMm[b + 1] + coordsMm[b + 4] + coordsMm[b + 7]) / 3;
    triCenZ[t] = (coordsMm[b + 2] + coordsMm[b + 5] + coordsMm[b + 8]) / 3;
  }

  const maxNodes = Math.max(1, validCount * 2);
  const nodeBounds = new Float64Array(maxNodes * 6);
  const nodeLeft = new Int32Array(maxNodes).fill(-1);
  const nodeRight = new Int32Array(maxNodes).fill(-1);
  const nodeStart = new Int32Array(maxNodes);
  const nodeCount = new Int32Array(maxNodes);
  let nextNode = 0;

  function buildNode(start, end) {
    const nodeId = nextNode;
    nextNode += 1;

    let bMinX = Infinity;
    let bMinY = Infinity;
    let bMinZ = Infinity;
    let bMaxX = -Infinity;
    let bMaxY = -Infinity;
    let bMaxZ = -Infinity;

    let cMinX = Infinity;
    let cMinY = Infinity;
    let cMinZ = Infinity;
    let cMaxX = -Infinity;
    let cMaxY = -Infinity;
    let cMaxZ = -Infinity;

    for (let i = start; i < end; i += 1) {
      const t = triIndices[i];
      if (triMinX[t] < bMinX) bMinX = triMinX[t];
      if (triMinY[t] < bMinY) bMinY = triMinY[t];
      if (triMinZ[t] < bMinZ) bMinZ = triMinZ[t];
      if (triMaxX[t] > bMaxX) bMaxX = triMaxX[t];
      if (triMaxY[t] > bMaxY) bMaxY = triMaxY[t];
      if (triMaxZ[t] > bMaxZ) bMaxZ = triMaxZ[t];

      const cx = triCenX[t];
      const cy = triCenY[t];
      const cz = triCenZ[t];
      if (cx < cMinX) cMinX = cx;
      if (cy < cMinY) cMinY = cy;
      if (cz < cMinZ) cMinZ = cz;
      if (cx > cMaxX) cMaxX = cx;
      if (cy > cMaxY) cMaxY = cy;
      if (cz > cMaxZ) cMaxZ = cz;
    }

    const nb = nodeId * 6;
    nodeBounds[nb] = bMinX;
    nodeBounds[nb + 1] = bMinY;
    nodeBounds[nb + 2] = bMinZ;
    nodeBounds[nb + 3] = bMaxX;
    nodeBounds[nb + 4] = bMaxY;
    nodeBounds[nb + 5] = bMaxZ;

    const count = end - start;
    if (count <= ADVANCED_ANALYSIS_THRESHOLDS.BVH_MAX_LEAF_TRIS) {
      nodeStart[nodeId] = start;
      nodeCount[nodeId] = count;
      return nodeId;
    }

    const ex = cMaxX - cMinX;
    const ey = cMaxY - cMinY;
    const ez = cMaxZ - cMinZ;
    let cenArr = triCenX;
    let splitVal = 0.5 * (cMinX + cMaxX);
    if (ey >= ex && ey >= ez) {
      cenArr = triCenY;
      splitVal = 0.5 * (cMinY + cMaxY);
    } else if (ez >= ex && ez >= ey) {
      cenArr = triCenZ;
      splitVal = 0.5 * (cMinZ + cMaxZ);
    }

    let mid = start;
    if (Math.max(ex, ey, ez) > 1e-12) {
      let i = start;
      let j = end - 1;
      while (i <= j) {
        if (cenArr[triIndices[i]] < splitVal) {
          i += 1;
        } else {
          const tmp = triIndices[i];
          triIndices[i] = triIndices[j];
          triIndices[j] = tmp;
          j -= 1;
        }
      }
      mid = i;
    }

    if (mid === start || mid === end) {
      mid = (start + end) >> 1;
    }

    nodeLeft[nodeId] = buildNode(start, mid);
    nodeRight[nodeId] = buildNode(mid, end);
    return nodeId;
  }

  buildNode(0, validCount);
  return {
    validCount,
    triIndices,
    nodeBounds,
    nodeLeft,
    nodeRight,
    nodeStart,
    nodeCount,
    nodeTotal: nextNode,
  };
}

/**
 * Axis-safe ray-AABB slab intersection distance returning entry t or Infinity if missed.
 */
function rayAabbEntry(nodeBounds, nb, ox, oy, oz, dx, dy, dz, minDist, maxDist) {
  let tmin = minDist;
  let tmax = maxDist;

  // X slab
  if (Math.abs(dx) < 1e-15) {
    if (ox < nodeBounds[nb] || ox > nodeBounds[nb + 3]) return Infinity;
  } else {
    const inv = 1 / dx;
    let t0 = (nodeBounds[nb] - ox) * inv;
    let t1 = (nodeBounds[nb + 3] - ox) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tmin) tmin = t0;
    if (t1 < tmax) tmax = t1;
    if (tmin > tmax) return Infinity;
  }

  // Y slab
  if (Math.abs(dy) < 1e-15) {
    if (oy < nodeBounds[nb + 1] || oy > nodeBounds[nb + 4]) return Infinity;
  } else {
    const inv = 1 / dy;
    let t0 = (nodeBounds[nb + 1] - oy) * inv;
    let t1 = (nodeBounds[nb + 4] - oy) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tmin) tmin = t0;
    if (t1 < tmax) tmax = t1;
    if (tmin > tmax) return Infinity;
  }

  // Z slab
  if (Math.abs(dz) < 1e-15) {
    if (oz < nodeBounds[nb + 2] || oz > nodeBounds[nb + 5]) return Infinity;
  } else {
    const inv = 1 / dz;
    let t0 = (nodeBounds[nb + 2] - oz) * inv;
    let t1 = (nodeBounds[nb + 5] - oz) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tmin) tmin = t0;
    if (t1 < tmax) tmax = t1;
    if (tmin > tmax) return Infinity;
  }

  return tmin;
}

const STACK = new Int32Array(256);

/**
 * Find the closest ray intersection against the triangle BVH within [minDist, maxDist].
 * Optional filterFn(hitTriIndex, dist) can reject non-matching surfaces (e.g. non-opposite normals).
 *
 * @returns {{dist: number, triIndex: number}|null}
 */
export function raycastBvh(
  bvh,
  coordsMm,
  ox,
  oy,
  oz,
  dx,
  dy,
  dz,
  minDist = ADVANCED_ANALYSIS_THRESHOLDS.RAY_ORIGIN_EPS_MM,
  maxDist = Infinity,
  excludeTri = -1,
  filterFn = null,
) {
  if (!bvh) return null;
  const { triIndices, nodeBounds, nodeLeft, nodeRight, nodeStart, nodeCount } = bvh;

  let bestDist = maxDist;
  let bestTri = -1;

  if (rayAabbEntry(nodeBounds, 0, ox, oy, oz, dx, dy, dz, minDist, bestDist) === Infinity) {
    return null;
  }

  let sp = 0;
  STACK[sp] = 0;
  sp += 1;

  while (sp > 0) {
    sp -= 1;
    const nodeId = STACK[sp];
    const count = nodeCount[nodeId];
    if (count > 0) {
      const start = nodeStart[nodeId];
      const end = start + count;
      for (let i = start; i < end; i += 1) {
        const t = triIndices[i];
        if (t === excludeTri) continue;

        const base = t * 9;
        const ax = coordsMm[base];
        const ay = coordsMm[base + 1];
        const az = coordsMm[base + 2];
        const e1x = coordsMm[base + 3] - ax;
        const e1y = coordsMm[base + 4] - ay;
        const e1z = coordsMm[base + 5] - az;
        const e2x = coordsMm[base + 6] - ax;
        const e2y = coordsMm[base + 7] - ay;
        const e2z = coordsMm[base + 8] - az;

        const px = dy * e2z - dz * e2y;
        const py = dz * e2x - dx * e2z;
        const pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-11) continue;

        const invDet = 1 / det;
        const tx = ox - ax;
        const ty = oy - ay;
        const tz = oz - az;
        const u = (tx * px + ty * py + tz * pz) * invDet;
        if (u < -1e-6 || u > 1 + 1e-6) continue;

        const qx = ty * e1z - tz * e1y;
        const qy = tz * e1x - tx * e1z;
        const qz = tx * e1y - ty * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * invDet;
        if (v < -1e-6 || u + v > 1 + 1e-6) continue;

        const dist = (e2x * qx + e2y * qy + e2z * qz) * invDet;
        if (dist < minDist || dist >= bestDist) continue;
        if (filterFn && !filterFn(t, dist)) continue;

        bestDist = dist;
        bestTri = t;
      }
      continue;
    }

    const left = nodeLeft[nodeId];
    const right = nodeRight[nodeId];
    const distL = left !== -1
      ? rayAabbEntry(nodeBounds, left * 6, ox, oy, oz, dx, dy, dz, minDist, bestDist)
      : Infinity;
    const distR = right !== -1
      ? rayAabbEntry(nodeBounds, right * 6, ox, oy, oz, dx, dy, dz, minDist, bestDist)
      : Infinity;

    if (distL < distR) {
      if (distR !== Infinity) {
        STACK[sp] = right;
        sp += 1;
      }
      if (distL !== Infinity) {
        STACK[sp] = left;
        sp += 1;
      }
    } else {
      if (distL !== Infinity) {
        STACK[sp] = left;
        sp += 1;
      }
      if (distR !== Infinity) {
        STACK[sp] = right;
        sp += 1;
      }
    }
  }

  return bestTri !== -1 ? { dist: bestDist, triIndex: bestTri } : null;
}

/**
 * Estimate minimum wall thickness via inward opposite-normal ray casting on watertight meshes.
 * Fails closed (available=false) whenever volumeReliable is false.
 *
 * @returns {object}
 */
export function computeMinimumWallThickness({
  coordsMm,
  validTriFlags,
  validTriNormals,
  triangleCount,
  volumeReliable,
  bvh,
}) {
  const method = "BVH-accelerated inward opposite-normal ray casting (Moller-Trumbore)";
  const resolutionBase = {
    maxRaySamples: ADVANCED_ANALYSIS_THRESHOLDS.MAX_WALL_RAY_SAMPLES,
    rayOriginEpsilonMm: ADVANCED_ANALYSIS_THRESHOLDS.RAY_ORIGIN_EPS_MM,
    oppositeNormalAngleToleranceDeg: ADVANCED_ANALYSIS_THRESHOLDS.OPPOSITE_NORMAL_TOLERANCE_DEG,
  };
  const errorBoundNote =
    "Exact within +/-0.001 mm on planar parallel walls sampled at triangle centroids; N-gon cylindrical discretization scales radius differences by cos(pi/N) (~0.12% at N=64); local pinches finer than triangle centroid spacing are not sampled.";

  if (!volumeReliable || !bvh) {
    return {
      available: false,
      minWallThicknessMm: null,
      p05WallThicknessMm: null,
      maxMeasuredThicknessMm: null,
      sampledRays: 0,
      hitRays: 0,
      minHitLocationMm: null,
      reason: "Minimum wall thickness requires a closed outward-oriented watertight mesh (volumeReliable = true).",
      method,
      resolution: { ...resolutionBase, stride: 0 },
      errorBoundNote,
      notMeasured: ADVANCED_NOT_MEASURED_NOTES.wallThickness,
    };
  }

  const validTris = [];
  for (let t = 0; t < triangleCount; t += 1) {
    if (validTriFlags[t]) validTris.push(t);
  }
  const stride = Math.max(1, Math.floor(validTris.length / ADVANCED_ANALYSIS_THRESHOLDS.MAX_WALL_RAY_SAMPLES));
  const eps = ADVANCED_ANALYSIS_THRESHOLDS.RAY_ORIGIN_EPS_MM;
  const oppCutoff = ADVANCED_ANALYSIS_THRESHOLDS.OPPOSITE_NORMAL_DOT_MAX + 1e-6;

  const hits = [];
  let minDist = Infinity;
  let minOrigin = null;
  let sampledRays = 0;

  for (let i = 0; i < validTris.length; i += stride) {
    const t = validTris[i];
    sampledRays += 1;
    const vb = t * 9;
    const nb = t * 3;
    const cx = (coordsMm[vb] + coordsMm[vb + 3] + coordsMm[vb + 6]) / 3;
    const cy = (coordsMm[vb + 1] + coordsMm[vb + 4] + coordsMm[vb + 7]) / 3;
    const cz = (coordsMm[vb + 2] + coordsMm[vb + 5] + coordsMm[vb + 8]) / 3;
    const nx = validTriNormals[nb];
    const ny = validTriNormals[nb + 1];
    const nz = validTriNormals[nb + 2];

    const dx = -nx;
    const dy = -ny;
    const dz = -nz;

    const hit = raycastBvh(
      bvh,
      coordsMm,
      cx + eps * dx,
      cy + eps * dy,
      cz + eps * dz,
      dx,
      dy,
      dz,
      eps,
      Infinity,
      t,
      (hitTri) => {
        const hb = hitTri * 3;
        const dot = nx * validTriNormals[hb] + ny * validTriNormals[hb + 1] + nz * validTriNormals[hb + 2];
        return dot <= oppCutoff;
      },
    );

    if (hit) {
      const actualThickness = hit.dist + eps;
      hits.push(actualThickness);
      if (actualThickness < minDist) {
        minDist = actualThickness;
        minOrigin = [round3(cx), round3(cy), round3(cz)];
      }
    }
  }

  if (hits.length === 0) {
    return {
      available: false,
      minWallThicknessMm: null,
      p05WallThicknessMm: null,
      maxMeasuredThicknessMm: null,
      sampledRays,
      hitRays: 0,
      minHitLocationMm: null,
      reason: "No opposite-facing internal wall intersection found within +/-45 deg normal cone.",
      method,
      resolution: { ...resolutionBase, stride },
      errorBoundNote,
      notMeasured: ADVANCED_NOT_MEASURED_NOTES.wallThickness,
    };
  }

  hits.sort((a, b) => a - b);
  const p05Index = Math.min(hits.length - 1, Math.floor(0.05 * (hits.length - 1)));
  return {
    available: true,
    minWallThicknessMm: round3(hits[0]),
    p05WallThicknessMm: round3(hits[p05Index]),
    maxMeasuredThicknessMm: round3(hits[hits.length - 1]),
    sampledRays,
    hitRays: hits.length,
    minHitLocationMm: minOrigin,
    reason: "Measured along inward opposite-normal rays from sampled triangle centroids.",
    method,
    resolution: { ...resolutionBase, stride },
    errorBoundNote,
    notMeasured: ADVANCED_NOT_MEASURED_NOTES.wallThickness,
  };
}

/**
 * Estimate projected vertical column support volume under all non-base overhang triangles
 * in the given build orientation, clipping downward rays against lower part geometry or
 * dropping all the way to the build plate (h = 0).
 *
 * @returns {object}
 */
export function computeOrientationSupportVolume({
  coordsMm,
  validTriFlags,
  validTriNormals,
  validTriAreas,
  triangleCount,
  upVector,
  minProj,
  overhangDotCutoff,
  plateToleranceMm,
  bvh,
}) {
  const [ux, uy, uz] = upVector;
  const dx = -ux;
  const dy = -uy;
  const dz = -uz;
  const eps = ADVANCED_ANALYSIS_THRESHOLDS.RAY_ORIGIN_EPS_MM;

  let plateVolMm3 = 0;
  let partToPartVolMm3 = 0;

  for (let t = 0; t < triangleCount; t += 1) {
    if (!validTriFlags[t]) continue;
    const nb = t * 3;
    const dotUp = validTriNormals[nb] * ux + validTriNormals[nb + 1] * uy + validTriNormals[nb + 2] * uz;
    if (dotUp >= overhangDotCutoff) continue;

    const vb = t * 9;
    const h0 = coordsMm[vb] * ux + coordsMm[vb + 1] * uy + coordsMm[vb + 2] * uz - minProj;
    const h1 = coordsMm[vb + 3] * ux + coordsMm[vb + 4] * uy + coordsMm[vb + 5] * uz - minProj;
    const h2 = coordsMm[vb + 6] * ux + coordsMm[vb + 7] * uy + coordsMm[vb + 8] * uz - minProj;
    if (Math.max(h0, h1, h2) <= plateToleranceMm) continue;

    const projArea = validTriAreas[t] * Math.abs(dotUp);
    if (projArea <= 0) continue;

    const cx = (coordsMm[vb] + coordsMm[vb + 3] + coordsMm[vb + 6]) / 3;
    const cy = (coordsMm[vb + 1] + coordsMm[vb + 4] + coordsMm[vb + 7]) / 3;
    const cz = (coordsMm[vb + 2] + coordsMm[vb + 5] + coordsMm[vb + 8]) / 3;
    const hc = Math.max(0, (h0 + h1 + h2) / 3);
    if (hc <= eps) continue;

    const hit = bvh
      ? raycastBvh(
        bvh,
        coordsMm,
        cx + eps * dx,
        cy + eps * dy,
        cz + eps * dz,
        dx,
        dy,
        dz,
        eps,
        Math.max(eps, hc - eps),
        t,
      )
      : null;

    if (hit) {
      partToPartVolMm3 += projArea * (hit.dist + eps);
    } else {
      plateVolMm3 += projArea * hc;
    }
  }

  const totalMm3 = plateVolMm3 + partToPartVolMm3;
  return {
    supportVolumeMm3: round3(totalMm3),
    supportVolumeCm3: round3(totalMm3 / 1000),
    plateSupportVolumeCm3: round3(plateVolMm3 / 1000),
    partToPartSupportVolumeCm3: round3(partToPartVolMm3 / 1000),
  };
}

/**
 * Compute synthetic nominal layer count from oriented Z build height and synthetic nominal slice step.
 *
 * @param {number} buildHeightMm
 * @param {number} nominalSliceStepMm
 * @returns {number}
 */
export function computeSyntheticLayerCount(buildHeightMm, nominalSliceStepMm) {
  if (!(buildHeightMm > 0) || !(nominalSliceStepMm > 0)) return 0;
  return Math.max(1, Math.ceil(buildHeightMm / nominalSliceStepMm - ADVANCED_ANALYSIS_THRESHOLDS.LAYER_DIV_EPS));
}
