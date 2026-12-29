/**
 * Export Package panel — bundles a venue's splat + blueprint/collision plans
 * into a single "{hotelId}-{venue}.zip" using a dedicated top-down preview.
 */

import * as THREE from 'three';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { zipSync } from 'fflate';
import {
  showToast, showLoading, hideLoading, downloadBlob,
  buildSPZBytes, buildBlueprintGlbBytes, buildCollisionGlbBytes, regenerateBlueprintGeometry,
  computeEffectiveColors,
} from './app.js';

const MIN_DIM = 1;
const MAX_DIM = 200;

// The exporter supplies the single hyphen between these exact identifiers.
// Absolute end assertions also reject trailing line breaks, unlike JS "$".
const HOTEL_ID_RE = /^[A-Za-z]{2}[0-9]{2,3}(?![\s\S])/;
const VENUE_RE = /^(?:VE[0-9]{2})+(?![\s\S])/;

// Material look requested for this preview only — distinct from the flat
// TYPE_COLORS used for the live in-editor blueprint/collision preview.
const PREVIEW_MATERIALS = {
  bp_floor:     () => new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x222222, emissiveIntensity: 25 }),
  bp_lines:     () => new THREE.MeshStandardMaterial({ color: 0x000000 }),
  bp_walls:     () => new THREE.MeshStandardMaterial({ color: 0xa9a9b5 }),
  bp_glasses:   () => new THREE.MeshStandardMaterial({ color: 0x06ecec }),
  bp_obstacles: () => new THREE.MeshStandardMaterial({ color: 0xdbd3d3 }),
  col_floor:    () => new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x222222, emissiveIntensity: 25 }),
  col_lines:    () => new THREE.MeshStandardMaterial({ color: 0x000000 }),
  col_walls:    () => new THREE.MeshStandardMaterial({ color: 0xa9a9b5 }),
};
const FLOOR_NAMES = new Set(['bp_floor', 'col_floor']);
// Uniform tint for the "Show Collision Over Blueprint" ghost overlay — see
// _applyOverlayMaterials.
const OVERLAY_TINT_COLOR = 0xff2222;

export class ExportPackagePanel {
  constructor(app) {
    this.app = app;
    this._built = false;
    this._raf = null;
    this._lastBox = null;
    this._dims = null;
    this.planGroup = null;
    this.overlayGroup = null;   // Collision plan rendered translucently over the Blueprint one
    this._showOverlay = false;  // only meaningful when both a Blueprint AND a Collision layer are picked
  }

  open() {
    if (!this._built) { this._buildOnce(); this._built = true; }
    this._populateDropdowns();
    this._updateOverlayControl();
    this._updateFilenamePreview();
    this._updatePreview();
    this._validate();
    this.el.overlay.classList.remove('hidden');
    this._startLoop();
  }

  close() {
    this._stopLoop();
    this.el.overlay.classList.add('hidden');
  }

  // ── One-time DOM/GL setup ─────────────────────────────────────
  // The renderer/scene are created once and reused across open()/close() —
  // open/close only starts and stops the render loop, so there's no risk of
  // WebGL-context churn from repeatedly creating and disposing a renderer.
  _buildOnce() {
    const $ = id => document.getElementById(id);
    this.el = {
      overlay:         $('export-package-overlay'),
      hotelId:         $('epp-hotel-id'),
      venue:           $('epp-venue'),
      filenamePreview: $('epp-filename-preview'),
      selVenue:        $('epp-sel-venue'),
      selBlueprint:    $('epp-sel-blueprint'),
      selCollision:    $('epp-sel-collision'),
      dimX:            $('epp-dim-x'),
      dimZ:            $('epp-dim-z'),
      errors:          $('epp-errors'),
      cancelBtn:       $('epp-cancel'),
      closeBtn:        $('epp-close'),
      exportBtn:       $('epp-export'),
      previewWrap:     $('epp-preview-wrap'),
      canvas:          $('epp-canvas'),
      overlayToggle:   $('epp-overlay-toggle'),
    };

    this.renderer = new THREE.WebGLRenderer({ canvas: this.el.canvas, antialias: true });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#E1E1E8');

    // up=(0,0,-1) since a straight top-down look direction (0,-1,0) is parallel
    // to the default up vector, which makes lookAt()'s orientation ambiguous.
    this.camera = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 2000);
    this.camera.up.set(0, 0, -1);

    this.ambientLight = new THREE.AmbientLight(0xffffff, 1.5);
    this.scene.add(this.ambientLight);

    this.dirLight = new THREE.DirectionalLight(0xffffff, 1);
    this.dirLight.position.set(15, 70, -1);
    this.dirLight.castShadow = true;
    this.dirLight.shadow.mapSize.set(4096, 4096);
    this.dirLight.shadow.camera.far = 500;
    this.dirLight.shadow.camera.left = -50;
    this.dirLight.shadow.camera.right = 50;
    this.dirLight.shadow.camera.top = 50;
    this.dirLight.shadow.camera.bottom = -50;
    this.dirLight.shadow.bias = -0.00005;
    this.dirLight.shadow.normalBias = 0.02;
    this.dirLight.shadow.radius = 4;
    this.scene.add(this.dirLight, this.dirLight.target);

    // Vanilla three.js has no bundled equivalent of drei's shader-based infinite
    // Grid — a large static GridHelper is the closest simple substitute.
    this.grid = new THREE.GridHelper(400, 400, 0xb3b3bd, 0xd6d6dd);
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.6;
    this.grid.position.y = -0.02;
    this.scene.add(this.grid);

    this.dimGroup = new THREE.Group();
    this.scene.add(this.dimGroup);

    this.labelRenderer = new CSS2DRenderer();
    Object.assign(this.labelRenderer.domElement.style, { position: 'absolute', top: '0', left: '0', pointerEvents: 'none' });
    this.el.previewWrap.appendChild(this.labelRenderer.domElement);

    this._ro = new ResizeObserver(() => this._resizePreview());
    this._ro.observe(this.el.previewWrap);

    const onFormChange = () => { this._updateOverlayControl(); this._updatePreview(); this._validate(); this._updateFilenamePreview(); };
    let debounceT = null;
    const debouncedChange = () => { clearTimeout(debounceT); debounceT = setTimeout(onFormChange, 150); };
    this.el.hotelId.addEventListener('input', debouncedChange);
    this.el.venue.addEventListener('input', debouncedChange);
    this.el.selVenue.addEventListener('change', onFormChange);
    this.el.selBlueprint.addEventListener('change', onFormChange);
    this.el.selCollision.addEventListener('change', onFormChange);
    this.el.overlayToggle.addEventListener('click', () => {
      if (this.el.overlayToggle.disabled) return;
      this._showOverlay = !this._showOverlay;
      this.el.overlayToggle.classList.toggle('active', this._showOverlay);
      this._updatePreview();
    });

    this.el.closeBtn.addEventListener('click', () => this.close());
    this.el.cancelBtn.addEventListener('click', () => this.close());
    this.el.exportBtn.addEventListener('click', () => this._doExport());
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !this.el.overlay.classList.contains('hidden')) this.close();
    });
  }

  // ── Dropdown population ───────────────────────────────────────
  _populateDropdowns() {
    const layers = this.app.layers.layers;
    const splatOpts = layers.filter(l => !l.isGroup && !l.isMesh && l.data && l.data.numSplats > 0);
    const bpOpts     = layers.filter(l => l.isMesh && l.blueprintData && (l.blueprintData.workflow || 'blueprint') === 'blueprint');
    const colOpts    = layers.filter(l => l.isMesh && l.blueprintData && l.blueprintData.workflow === 'collision');
    this._fillSelect(this.el.selVenue, splatOpts);
    this._fillSelect(this.el.selBlueprint, bpOpts);
    this._fillSelect(this.el.selCollision, colOpts);
  }

  _fillSelect(select, layers) {
    const prev = select.value;
    select.innerHTML = '<option value="">— None —</option>';
    for (const l of layers) {
      const opt = document.createElement('option');
      opt.value = l.id;
      opt.textContent = l.name;
      select.appendChild(opt);
    }
    select.value = layers.some(l => l.id === prev) ? prev : '';
  }

  _selectedLayers() {
    const byId = id => id ? this.app.layers.getById(id) : null;
    return {
      venue:     byId(this.el.selVenue.value),
      blueprint: byId(this.el.selBlueprint.value),
      collision: byId(this.el.selCollision.value),
    };
  }

  _updateFilenamePreview() {
    const hotelId = this.el.hotelId.value.trim();
    const venue   = this.el.venue.value.trim();
    this.el.filenamePreview.textContent = (hotelId && venue) ? `${hotelId}-${venue}.zip` : '—';
  }

  // Enables/disables the "Show Collision Over Blueprint" toggle — only meaningful
  // when both a Blueprint AND a Collision layer are selected — and forces the
  // overlay off (and the button un-pressed) the moment either gets deselected, so
  // a stale overlay group never lingers in the scene with no visible way to turn
  // it back off.
  _updateOverlayControl() {
    const { blueprint, collision } = this._selectedLayers();
    const canOverlay = !!(blueprint && collision);
    if (!canOverlay) this._showOverlay = false;
    this.el.overlayToggle.disabled = !canOverlay;
    this.el.overlayToggle.classList.toggle('active', this._showOverlay);
  }

  // ── Preview scene ──────────────────────────────────────────────
  _updatePreview() {
    const { blueprint, collision } = this._selectedLayers();
    const planLayer = blueprint || collision; // prefer Blueprint when both are picked
    const overlayLayer = (this._showOverlay && blueprint && collision) ? collision : null;

    this._disposePlanGroup();
    this._disposeOverlayGroup();
    this._clearDimGroup();

    const group = planLayer ? regenerateBlueprintGeometry(planLayer.blueprintData, planLayer.mesh) : null;
    if (!group || !group.children.length) {
      this._lastBox = null;
      this._lastFramingBox = null;
      this._fitCamera(null);
      this._setDims(null);
      return;
    }

    this._applyPreviewMaterials(group);
    this.planGroup = group;
    this.scene.add(group);

    // The overlay is purely a visual comparison aid — it never affects the
    // camera framing, dimension lines, or X/Z validation below, all of which stay
    // scoped to the primary (Blueprint-preferred) plan only.
    if (overlayLayer) {
      const overlayGroup = regenerateBlueprintGeometry(overlayLayer.blueprintData, overlayLayer.mesh);
      if (overlayGroup && overlayGroup.children.length) {
        this._applyOverlayMaterials(overlayGroup);
        overlayGroup.position.y += 0.03; // small lift to avoid z-fighting with the primary plan
        this.overlayGroup = overlayGroup;
        this.scene.add(overlayGroup);
      }
    }

    const box = new THREE.Box3().setFromObject(group);
    this._lastBox = box;
    // Frame a box padded by the dimension-line margin (+ label buffer), not just
    // the raw geometry — otherwise the CAD annotations land outside the frustum.
    const size = box.getSize(new THREE.Vector3());
    this._lastFramingBox = box.clone().expandByScalar(this._dimMargin(size) + 0.6);
    this._fitCamera(this._lastFramingBox);

    // The X/Z measures shown to the user must describe the floor plate, not the
    // whole plan — walls sit half their thickness outside the floor edge and
    // obstacles/doors can stick out too, which would inflate the reported size
    // past what actually fits in the venue. Keep the full box's Y range so the
    // dimension lines still draw above the tallest geometry (walls), just with
    // X/Z taken from the floor only.
    const floorBox = this._floorBox(group);
    const dimBox = floorBox
      ? new THREE.Box3(
          new THREE.Vector3(floorBox.min.x, box.min.y, floorBox.min.z),
          new THREE.Vector3(floorBox.max.x, box.max.y, floorBox.max.z),
        )
      : box;
    this._buildDimensionHelpers(dimBox);
    this._setDims(dimBox);
  }

  // Bounding box over only the floor mesh(es) (bp_floor / col_floor) in `group` —
  // null if the plan has no floor (e.g. a Blueprint plan with just walls/doors).
  _floorBox(group) {
    const box = new THREE.Box3();
    let found = false;
    group.traverse(child => {
      if (!child.isMesh || !FLOOR_NAMES.has(child.name)) return;
      box.expandByObject(child);
      found = true;
    });
    return found ? box : null;
  }

  _dimMargin(size) {
    return Math.max(size.x, size.z) * 0.08 + 0.5;
  }

  _applyPreviewMaterials(group) {
    group.traverse(child => {
      if (!child.isMesh) return;
      const oldMats = Array.isArray(child.material) ? child.material : [child.material];
      oldMats.forEach(m => m?.dispose?.());
      const make = PREVIEW_MATERIALS[child.name];
      child.material = make ? make() : new THREE.MeshStandardMaterial({ color: 0x808080 });
      child.receiveShadow = FLOOR_NAMES.has(child.name);
      child.castShadow = !FLOOR_NAMES.has(child.name);
    });
  }

  // Flat red tint (rather than the primary plan's per-type color scheme) so the
  // Collision plan reads unmistakably as an overlay/diff layer, not a second copy
  // of the Blueprint. Translucent (25% opacity), unlit (MeshBasicMaterial — no
  // shading means the tint stays a consistent red regardless of the scene's
  // directional light) and non-shadow-casting/-receiving so it doesn't compete
  // with the primary plan's own shadows. depthWrite is off so the overlay's
  // several meshes (floor under walls, etc.) blend against each other
  // consistently instead of fighting over draw order.
  _applyOverlayMaterials(group) {
    group.traverse(child => {
      if (!child.isMesh) return;
      const oldMats = Array.isArray(child.material) ? child.material : [child.material];
      oldMats.forEach(m => m?.dispose?.());
      child.material = new THREE.MeshBasicMaterial({
        color: OVERLAY_TINT_COLOR,
        transparent: true,
        opacity: 0.25,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      child.receiveShadow = false;
      child.castShadow = false;
    });
  }

  _disposePlanGroup() {
    if (!this.planGroup) return;
    this.scene.remove(this.planGroup);
    this.planGroup.traverse(child => {
      child.geometry?.dispose?.();
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      mats.forEach(m => m?.dispose?.());
    });
    this.planGroup = null;
  }

  _disposeOverlayGroup() {
    if (!this.overlayGroup) return;
    this.scene.remove(this.overlayGroup);
    this.overlayGroup.traverse(child => {
      child.geometry?.dispose?.();
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      mats.forEach(m => m?.dispose?.());
    });
    this.overlayGroup = null;
  }

  _clearDimGroup() {
    while (this.dimGroup.children.length) {
      const c = this.dimGroup.children.pop();
      c.geometry?.dispose?.();
      c.material?.dispose?.();
      c.element?.remove(); // CSS2DObject label div — not auto-removed from the DOM
    }
  }

  _fitCamera(box) {
    const w = this.el.previewWrap.clientWidth  || 1;
    const h = this.el.previewWrap.clientHeight || 1;
    const aspect = w / h;
    const size   = box ? box.getSize(new THREE.Vector3())   : new THREE.Vector3(20, 1, 20);
    const center = box ? box.getCenter(new THREE.Vector3()) : new THREE.Vector3(0, 0, 0);
    const margin = 1.2;
    let halfW = Math.max(size.x, 1) / 2 * margin;
    let halfD = Math.max(size.z, 1) / 2 * margin;
    let vw, vh;
    if (halfW / halfD > aspect) { vw = halfW; vh = vw / aspect; }
    else                        { vh = halfD; vw = vh * aspect; }

    this.camera.left = -vw; this.camera.right = vw;
    this.camera.top  =  vh; this.camera.bottom = -vh;
    const topY = box ? box.max.y : 0;
    this.camera.far = Math.max(2000, topY + 500);
    this.camera.position.set(center.x, topY + 200, center.z);
    this.camera.lookAt(center.x, 0, center.z);
    this.camera.updateProjectionMatrix();

    this.dirLight.target.position.set(center.x, 0, center.z);
    this.dirLight.position.set(center.x + 15, 70, center.z - 1);
    this.dirLight.target.updateMatrixWorld();

    this.grid.position.set(center.x, -0.02, center.z);
  }

  _resizePreview() {
    if (!this.renderer) return;
    const w = this.el.previewWrap.clientWidth, h = this.el.previewWrap.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.labelRenderer.setSize(w, h);
    this._fitCamera(this._lastFramingBox ?? null);
  }

  // ── Dimension helpers ──────────────────────────────────────────
  _setDims(box) {
    const size = box ? box.getSize(new THREE.Vector3()) : null;
    this._dims = size ? { x: size.x, z: size.z } : null;
    const fmt = v => v == null ? '—' : `${v.toFixed(2)} m`;
    const bad = v => v != null && (v < MIN_DIM || v > MAX_DIM);
    this.el.dimX.textContent = fmt(this._dims?.x ?? null);
    this.el.dimZ.textContent = fmt(this._dims?.z ?? null);
    this.el.dimX.classList.toggle('epp-error', bad(this._dims?.x ?? null));
    this.el.dimZ.classList.toggle('epp-error', bad(this._dims?.z ?? null));
  }

  _buildDimensionHelpers(box) {
    const size = box.getSize(new THREE.Vector3());
    const margin = this._dimMargin(size);
    const y = box.max.y + 0.05;
    const okColor  = 0x2f8f3f;
    const badColor = 0xe05555;
    const bad = v => v < MIN_DIM || v > MAX_DIM;

    const z = box.min.z - margin;
    this._addDimLine(
      new THREE.Vector3(box.min.x, y, z), new THREE.Vector3(box.max.x, y, z),
      bad(size.x) ? badColor : okColor, `X: ${size.x.toFixed(2)} m`, 'z'
    );
    const x = box.min.x - margin;
    this._addDimLine(
      new THREE.Vector3(x, y, box.min.z), new THREE.Vector3(x, y, box.max.z),
      bad(size.z) ? badColor : okColor, `Z: ${size.z.toFixed(2)} m`, 'x'
    );
  }

  _addDimLine(a, b, color, label, tickAxis) {
    const mat = new THREE.LineBasicMaterial({ color, depthTest: false });
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, b]), mat);
    line.renderOrder = 999;
    this.dimGroup.add(line);
    this._addTick(a, tickAxis, color);
    this._addTick(b, tickAxis, color);

    const div = document.createElement('div');
    div.className = 'epp-dim-label';
    div.textContent = label;
    const labelObj = new CSS2DObject(div);
    labelObj.position.copy(a).lerp(b, 0.5);
    this.dimGroup.add(labelObj);
  }

  _addTick(p, axis, color) {
    const d = axis === 'z' ? new THREE.Vector3(0, 0, 0.15) : new THREE.Vector3(0.15, 0, 0);
    const mat = new THREE.LineBasicMaterial({ color, depthTest: false });
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([p.clone().sub(d), p.clone().add(d)]), mat);
    line.renderOrder = 999;
    this.dimGroup.add(line);
  }

  // ── Validation ─────────────────────────────────────────────────
  _validate() {
    const hotelId = this.el.hotelId.value;
    const venue   = this.el.venue.value;
    const { venue: venueLayer, blueprint, collision } = this._selectedLayers();
    const anySelected  = !!(venueLayer || blueprint || collision);
    const planSelected = !!(blueprint || collision);

    const errors = [];
    const hotelIdOk = HOTEL_ID_RE.test(hotelId);
    const venueOk   = VENUE_RE.test(venue);
    if (!hotelId) errors.push('Hotel ID is required');
    else if (!hotelIdOk) errors.push('Hotel ID must be exactly 2 letters followed by 2 or 3 digits (e.g. AB12 or AB123). No spaces or separators.');
    if (!venue) errors.push('Venue is required');
    else if (!venueOk) errors.push('Venue must contain one or more uppercase VE codes, each followed by exactly 2 digits (e.g. VE01 or VE01VE02). No spaces or separators.');
    if (!anySelected) errors.push('Select at least one layer (Venue, Blueprint, or Collision) to export');

    this.el.hotelId.classList.toggle('epp-error', !hotelIdOk);
    this.el.venue.classList.toggle('epp-error', !venueOk);

    let dimOk = true;
    if (planSelected) {
      if (!this._dims) {
        dimOk = false;
        errors.push('Selected plan has no geometry to export');
      } else if (this._dims.x < MIN_DIM || this._dims.x > MAX_DIM || this._dims.z < MIN_DIM || this._dims.z > MAX_DIM) {
        dimOk = false;
        errors.push(`Plan dimensions must be between ${MIN_DIM} m and ${MAX_DIM} m (X: ${this._dims.x.toFixed(2)} m, Z: ${this._dims.z.toFixed(2)} m)`);
      }
    }

    this.el.errors.innerHTML = '';
    errors.forEach(msg => {
      const li = document.createElement('li');
      li.textContent = msg;
      this.el.errors.appendChild(li);
    });

    const valid = !!hotelId && hotelIdOk && !!venue && venueOk && anySelected && dimOk;
    this.el.exportBtn.disabled = !valid;
    return valid;
  }

  // ── Export ─────────────────────────────────────────────────────
  async _doExport() {
    if (!this._validate()) return;
    const base = `${this.el.hotelId.value.trim()}-${this.el.venue.value.trim()}`;
    const { venue: venueLayer, blueprint, collision } = this._selectedLayers();

    showLoading('Building export package…');
    try {
      const files = {};
      if (venueLayer) {
        // WYSIWYG: bake the venue layer's adjustment stack into the exported colors.
        venueLayer.mesh?.updateMatrixWorld(true);
        const colors = computeEffectiveColors(venueLayer);
        const data = colors === venueLayer.data.colors ? venueLayer.data : { ...venueLayer.data, colors };
        files[`${base}.spz`] = await buildSPZBytes(data, venueLayer.mesh?.matrixWorld || null, venueLayer.opacity ?? 1);
      }
      if (blueprint) {
        files[`${base}-blueprint.glb`] = new Uint8Array(await buildBlueprintGlbBytes(blueprint));
      }
      if (collision) {
        files[`${base}-collision.glb`] = new Uint8Array(await buildCollisionGlbBytes(collision));
      }
      // level:0 = store-only; SPZ/GLB payloads are already dense binary so deflate
      // buys little and costs time on what can be a multi-hundred-MB export.
      const zipped = zipSync(files, { level: 0 });
      downloadBlob(zipped, `${base}.zip`, 'application/zip');
      showToast('Export package downloaded', 'success');
      this.close();
    } catch (e) {
      showToast(`Export failed: ${e.message}`, 'error');
      console.error(e);
    } finally {
      hideLoading();
    }
  }

  // ── Render loop ────────────────────────────────────────────────
  _startLoop() {
    if (this._raf) return;
    const tick = () => {
      this._raf = requestAnimationFrame(tick);
      this.renderer.render(this.scene, this.camera);
      this.labelRenderer.render(this.scene, this.camera);
    };
    tick();
  }

  _stopLoop() {
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = null; }
  }
}
