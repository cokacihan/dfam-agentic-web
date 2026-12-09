import {
  CANONICAL_ORIENTATIONS,
  parseStlTriangles,
  STL_THRESHOLDS,
  SUPPORTED_UNITS,
} from "./stl-bounding-box.js";

/**
 * Browser-only 3D STL orientation & overhang preview powered by pinned three.js v0.170.0 (MIT).
 *
 * No-ops cleanly in Node tests or browsers without WebGL so deterministic geometry
 * inspection always remains available.
 */
export class StlViewer {
  constructor({ containerEl, statusEl, resetBtn }) {
    this.containerEl = containerEl;
    this.statusEl = statusEl;
    this.resetBtn = resetBtn;
    this.THREE = null;
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.mesh = null;
    this.plateGrid = null;
    this.yaw = Math.PI / 4;
    this.pitch = 0.55;
    this.distance = 120;
    this.targetCenter = [0, 10, 0];
    this.dragging = false;
    this.lastPointer = null;
    this.ready = false;
    this.pendingState = null;
  }

  /**
   * Initialize three.js v0.170.0 WebGL renderer inside a real browser context.
   */
  async mount() {
    if (typeof window === "undefined" || !this.containerEl) {
      return;
    }
    try {
      const THREE = await import("../lib/three-0.170.0/three.module.min.js");
      const width = Math.max(240, this.containerEl.clientWidth || 720);
      const height = Math.max(280, Math.min(440, Math.round(width * 0.46)));
      const renderer = new THREE.WebGLRenderer({ antialias: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(width, height, false);
      renderer.domElement.style.width = "100%";
      renderer.domElement.style.height = `${height}px`;

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 10000);

      scene.add(new THREE.AmbientLight(0xffffff, 0.78));
      const keyLight = new THREE.DirectionalLight(0xffffff, 0.85);
      keyLight.position.set(160, 240, 180);
      scene.add(keyLight);
      const fillLight = new THREE.DirectionalLight(0xcbd5e1, 0.35);
      fillLight.position.set(-140, -80, -120);
      scene.add(fillLight);

      this.THREE = THREE;
      this.renderer = renderer;
      this.scene = scene;
      this.camera = camera;
      this.applyColorScheme();
      this.containerEl.replaceChildren(renderer.domElement);
      this.bindControls(renderer.domElement);
      this.bindResponsiveResize();
      this.ready = true;

      if (this.statusEl) {
        this.statusEl.textContent = "Drag or use arrow keys to orbit, scroll or +/- to zoom, 0 to reset. Amber faces (>45 deg) mark non-base overhangs.";
      }
      if (this.pendingState) {
        this.update(this.pendingState.payload, this.pendingState.unit, this.pendingState.orientationId);
      }
    } catch (error) {
      if (this.statusEl) {
        this.statusEl.textContent = "3D WebGL preview unavailable in this environment; all deterministic measurements above remain active.";
      }
      console.warn("STL 3D viewer skipped:", error?.message || error);
    }
  }

  applyColorScheme() {
    if (!this.THREE || !this.renderer || !this.scene) return;
    const isDark = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
    this.renderer.setClearColor(isDark ? 0x161617 : 0xf5f5f7, 1);
    if (this.plateGrid) {
      this.scene.remove(this.plateGrid);
      this.plateGrid.geometry?.dispose?.();
      if (Array.isArray(this.plateGrid.material)) {
        this.plateGrid.material.forEach((m) => m.dispose?.());
      } else {
        this.plateGrid.material?.dispose?.();
      }
    }
    const grid = new this.THREE.GridHelper(
      250,
      10,
      isDark ? 0x4b5563 : 0x8e8e93,
      isDark ? 0x2a2f38 : 0xd2d2d7,
    );
    this.scene.add(grid);
    this.plateGrid = grid;
    if (this.ready) this.renderCamera();
  }

  bindResponsiveResize() {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    mq?.addEventListener?.("change", () => this.applyColorScheme());
    if (typeof ResizeObserver === "function" && this.containerEl) {
      const ro = new ResizeObserver(() => {
        if (!this.ready || !this.containerEl) return;
        const w = Math.max(240, this.containerEl.clientWidth || 720);
        const h = Math.max(280, Math.min(440, Math.round(w * 0.46)));
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(w, h, false);
        this.renderer.domElement.style.height = `${h}px`;
        this.renderCamera();
      });
      ro.observe(this.containerEl);
    }
  }

  bindControls(canvas) {
    canvas.tabIndex = 0;
    canvas.setAttribute("role", "img");
    canvas.setAttribute(
      "aria-label",
      "Interactive 3D STL orientation and overhang preview. Use arrow keys to orbit, plus or minus to zoom, 0 to reset camera.",
    );
    canvas.addEventListener("keydown", (e) => {
      let handled = true;
      if (e.key === "ArrowLeft") this.yaw -= 0.15;
      else if (e.key === "ArrowRight") this.yaw += 0.15;
      else if (e.key === "ArrowUp") this.pitch = Math.min(1.45, this.pitch + 0.1);
      else if (e.key === "ArrowDown") this.pitch = Math.max(-1.35, this.pitch - 0.1);
      else if (e.key === "+" || e.key === "=") this.distance = Math.max(10, this.distance * 0.9);
      else if (e.key === "-" || e.key === "_") this.distance = Math.min(3000, this.distance * 1.1);
      else if (e.key === "0") this.resetCamera();
      else handled = false;
      if (handled) {
        e.preventDefault();
        this.renderCamera();
      }
    });
    canvas.addEventListener("pointerdown", (e) => {
      this.dragging = true;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      canvas.setPointerCapture?.(e.pointerId);
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!this.dragging || !this.lastPointer) return;
      const dx = e.clientX - this.lastPointer.x;
      const dy = e.clientY - this.lastPointer.y;
      this.lastPointer = { x: e.clientX, y: e.clientY };
      this.yaw -= dx * 0.01;
      this.pitch = Math.max(-1.35, Math.min(1.45, this.pitch + dy * 0.01));
      this.renderCamera();
    });
    const stopDrag = () => {
      this.dragging = false;
      this.lastPointer = null;
    };
    canvas.addEventListener("pointerup", stopDrag);
    canvas.addEventListener("pointercancel", stopDrag);
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 1.1 : 0.9;
      this.distance = Math.max(10, Math.min(3000, this.distance * factor));
      this.renderCamera();
    }, { passive: false });

    this.resetBtn?.addEventListener("click", () => {
      this.resetCamera();
    });
  }

  resetCamera() {
    this.yaw = Math.PI / 4;
    this.pitch = 0.55;
    this.renderCamera();
  }

  renderCamera() {
    if (!this.ready) return;
    const [cx, cy, cz] = this.targetCenter;
    const cosP = Math.cos(this.pitch);
    const x = cx + this.distance * cosP * Math.sin(this.yaw);
    const y = cy + this.distance * Math.sin(this.pitch);
    const z = cz + this.distance * cosP * Math.cos(this.yaw);
    this.camera.position.set(x, y, z);
    this.camera.lookAt(cx, cy, cz);
    this.renderer.render(this.scene, this.camera);
  }

  /**
   * Update rendered 3D mesh for the current STL payload, unit, and orientation.
   */
  update(payload, unitId = "mm", orientationId = "+Z_UP") {
    this.pendingState = { payload, unitId, orientationId };
    if (!this.ready || !payload) return;

    const parsed = parseStlTriangles(payload, STL_THRESHOLDS.MAX_TRIANGLES);
    const unit = SUPPORTED_UNITS[unitId];
    const orient = CANONICAL_ORIENTATIONS.find((o) => o.id === orientationId) || CANONICAL_ORIENTATIONS[0];
    if (!parsed.ok || !unit) return;

    const THREE = this.THREE;
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh.material.dispose();
      this.mesh = null;
    }

    const scale = unit.scaleToMm;
    const coords = parsed.rawCoords;
    const triCount = parsed.triangleCount;
    const transformed = new Float32Array(triCount * 9);

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i < coords.length; i += 3) {
      const [ox, oy, oz] = orient.mapPoint(
        coords[i] * scale,
        coords[i + 1] * scale,
        coords[i + 2] * scale,
      );
      // Map build coordinates (X, Y, Z=height) -> Three.js Y-up (X, Z_height, -Y)
      const tx = ox;
      const ty = oz;
      const tz = -oy;
      transformed[i] = tx;
      transformed[i + 1] = ty;
      transformed[i + 2] = tz;
      if (tx < minX) minX = tx;
      if (ty < minY) minY = ty;
      if (tz < minZ) minZ = tz;
      if (tx > maxX) maxX = tx;
      if (ty > maxY) maxY = ty;
      if (tz > maxZ) maxZ = tz;
    }

    const centerX = (minX + maxX) / 2;
    const centerZ = (minZ + maxZ) / 2;
    const colors = new Float32Array(triCount * 9);
    const overhangCutoff = -(STL_THRESHOLDS.OVERHANG_COS_THRESHOLD + STL_THRESHOLDS.OVERHANG_COS_EPS);
    const plateTol = STL_THRESHOLDS.BUILD_PLATE_TOLERANCE_MM;

    for (let t = 0; t < triCount; t += 1) {
      const b = t * 9;
      // Shift X/Z center to build-plate center and rest minimum Y on y = 0.
      for (let v = 0; v < 3; v += 1) {
        transformed[b + v * 3] -= centerX;
        transformed[b + v * 3 + 1] -= minY;
        transformed[b + v * 3 + 2] -= centerZ;
      }

      const x0 = transformed[b];
      const y0 = transformed[b + 1];
      const z0 = transformed[b + 2];
      const e1x = transformed[b + 3] - x0;
      const e1y = transformed[b + 4] - y0;
      const e1z = transformed[b + 5] - z0;
      const e2x = transformed[b + 6] - x0;
      const e2y = transformed[b + 7] - y0;
      const e2z = transformed[b + 8] - z0;

      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const len = Math.hypot(nx, ny, nz);

      const maxH = Math.max(y0, transformed[b + 4], transformed[b + 7]);
      const isOverhang = len > 0 && (ny / len) < overhangCutoff && maxH > plateTol;

      const r = isOverhang ? 0.96 : 0.23;
      const g = isOverhang ? 0.62 : 0.51;
      const bl = isOverhang ? 0.04 : 0.96;
      for (let v = 0; v < 3; v += 1) {
        colors[b + v * 3] = r;
        colors[b + v * 3 + 1] = g;
        colors[b + v * 3 + 2] = bl;
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(transformed, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.computeVertexNormals();

    const material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.55,
      metalness: 0.1,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, material);
    this.scene.add(mesh);
    this.mesh = mesh;

    const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 20);
    this.targetCenter = [0, (maxY - minY) / 2, 0];
    this.distance = span * 1.9;
    this.resetCamera();
  }
}
