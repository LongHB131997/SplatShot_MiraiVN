/**
 * Layer system for Splatshot
 * Each splat layer owns editable CPU arrays and an editor transform.
 */

import * as THREE from 'three';
import { createSplatData, mergeSplatData, showToast, rebuildPointsDisplay, computeEffectiveColors } from './app.js';

let _idCounter = 0;
const genId = () => `layer_${++_idCounter}`;
/** After loading a project with forced IDs, bump the counter past the highest seen ID. */
export function bumpIdCounter(n) { if (n > _idCounter) _idCounter = n; }

// ─── Layer class ──────────────────────────────────────────────
export class Layer {
  constructor(name, data, format = 'ply') {
    this.id          = genId();
    this.name        = name;
    this.data        = data;    // SplatData object
    this.format      = format;  // 'ply' | 'spz'
    this.visible     = true;
    this.locked      = false;
    this.opacity     = 1.0;
    this.blendMode   = 'normal';
    this.isGroup     = false;
    this.parentId    = null;    // id of parent LayerGroup, or null
    this.mesh        = null;    // Transform and selection proxy (THREE.Object3D)
    this.fileBytes   = null;    // Original import bytes (cleared after first edit)
    this.pointsColor   = Layer._randomColor();
    this.pointsOpacity = 1.0;
    // Non-destructive color adjustment stack (Photoshop-style): [{id, type, name,
    // visible, params}], applied in order over `data.colors` (the raw/base colors
    // painting and the eyedropper read and write) by computeEffectiveColors() —
    // never baked into `data.colors` itself except by Merge Down/Merge Visible/Flatten.
    this.adjustments = [];
    this._adjSeq     = 0; // local counter for adjustment ids, unique within this layer
    this._app        = null;
    this._building   = false;
  }

  static _randomColor() {
    const c = new THREE.Color().setHSL(Math.random(), 0.85, 0.60);
    return `#${c.getHexString()}`;
  }

  async buildMesh(colorsOnly = false) {
    // GPU upload is synchronous. Keep the editor object and its children stable
    // across paint strokes, filter previews, restores and size changes.
    if (!this.data?.numSplats) {
      this.dispose();
      return;
    }
    this.uploadColors(colorsOnly);
    if (!this.mesh) {
      this.mesh = new THREE.Object3D();
      this._app.helpers.add(this.mesh);
    }
    this.mesh.visible = this.visible;
    this.mesh.opacity = this.opacity;
    this.mesh.updateMatrixWorld(true);
  }

  uploadColors(colorsOnly) {
    const renderer=this._app.renderer;
    const indices=colorsOnly instanceof Uint32Array &&
      renderer.layers.get(this)?.resource.numSplats===this.data.numSplats ? colorsOnly : null;
    renderer.upload(this,computeEffectiveColors(this,indices),colorsOnly);
  }

  rebuildMesh(colorsOnly = false) {
    this.fileBytes = null;
    return this.buildMesh(colorsOnly);
  }

  setVisible(v) {
    this.visible = v;
    if (this.mesh) this.mesh.visible = v;
    this._app?.renderer?.setDirty?.();
  }

  setOpacity(op) {
    this.opacity = op;
    if (this.mesh) this.mesh.opacity = op;
    this._app?.renderer?.setDirty?.();
  }

  dispose() {
    this._app?.renderer?.remove(this);
    this.mesh?.removeFromParent();
    this.mesh = null;
  }
}

// Recursively frees geometries/materials/textures of an imported glTF hierarchy.
function _disposeObject3D(obj) {
  obj.traverse(child => {
    child.geometry?.dispose?.();
    const mats = child.material ? (Array.isArray(child.material) ? child.material : [child.material]) : [];
    mats.forEach(m => {
      Object.values(m).forEach(v => { if (v?.isTexture) v.dispose?.(); });
      m.dispose?.();
    });
  });
}

// ─── Mesh (GLB) layer class ────────────────────────────────────
// A regular textured THREE.Object3D (imported from a .glb), kept alongside splat
// layers for reference geometry. Plugs into the existing pivot/transform-control
// flow generically since that code only ever touches `layer.mesh`.
export class MeshLayer {
  constructor(name, object3D, fileBytes = null) {
    this.id          = genId();
    this.name        = name;
    this.format      = 'glb';
    this.visible     = true;
    this.locked      = false;
    this.opacity     = 1.0;
    this.blendMode   = 'normal';
    this.isGroup     = false;
    this.isMesh      = true;
    this.parentId    = null;
    this.mesh        = object3D;  // THREE.Group from GLTFLoader
    this.data        = null;      // no splat data
    this.fileBytes   = fileBytes; // original .glb bytes — kept for undo-restore re-parsing
    this._app        = null;
  }

  setVisible(v) {
    this.visible = v;
    if (this.mesh) this.mesh.visible = v;
    this._app?.renderer?.setDirty?.();
  }

  // A GLB/glTF import is a group of ordinary meshes. Opacity has
  // to be set on each child's material, and `transparent` must be enabled or the
  // material ignores alpha entirely and always renders fully opaque.
  setOpacity(op) {
    this.opacity = op;
    if (this.mesh) {
      this.mesh.traverse(child => {
        if (!child.isMesh) return;
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        mats.forEach(m => {
          if (!m) return;
          m.transparent = op < 1;
          m.opacity = op;
        });
      });
    }
    this._app?.renderer?.setDirty?.();
  }

  dispose() {
    if (this.mesh && this._app) {
      this._app.scene.remove(this.mesh);
      _disposeObject3D(this.mesh);
    }
    this.mesh = null;
  }
}

// ─── Group class ──────────────────────────────────────────────
export class LayerGroup {
  constructor(name) {
    this.id       = genId();
    this.name     = name;
    this.children = [];  // Layer or LayerGroup ids (legacy, parentId is authoritative)
    this.visible  = true;
    this.locked   = false;
    this.expanded = true;
    this.isGroup  = true;
    this.parentId = null;
    this.mesh     = null;
    this.data     = null;
    this._app     = null;
  }

  setVisible(v) {
    this.visible = v;
    this._app?.renderer?.setDirty?.();
  }

  dispose() {}
}

// ─── LayerManager ─────────────────────────────────────────────
export class LayerManager {
  constructor(app) {
    this._app      = app;
    this._layers   = [];   // ordered list of Layer | LayerGroup (top = first)
    this._selected = new Set();
    this._active   = null; // active layer id
  }

  // ── CRUD ───────────────────────────────────────────────────
  async addLayer(name, data, format = 'ply', fileBytes = null) {
    const layer = new Layer(name, data, format);
    layer._app = this._app;
    layer.fileBytes = fileBytes; // store for initial mesh build
    await layer.buildMesh();
    this._layers.unshift(layer);
    this._active = layer.id;
    this._app.ui.renderLayers();
    this._app.ui.setActiveLayer(layer.id);
    this._updateStatus();
    return layer;
  }

  addEmptyLayer() {
    this._app.undo?.push('New Layer');
    const data = createSplatData(0);
    return this.addLayer('Empty Layer', data, 'ply');
  }

  // Adds an imported glTF/GLB hierarchy as a reference-mesh layer (no splat data).
  addMeshLayer(name, object3D, fileBytes = null) {
    const layer = new MeshLayer(name, object3D, fileBytes);
    layer._app = this._app;
    this._layers.unshift(layer);
    this._active = layer.id;

    this._app.scene.add(object3D);
    this._app.ui.renderLayers();
    this._app.ui.setActiveLayer(layer.id);
    this._updateStatus();
    this._app.renderer?.setDirty?.();
    return layer;
  }

  addGroup(name = 'Group') {
    this._app.undo?.push('New Group');
    const g = new LayerGroup(name);
    g._app = this._app;
    this._layers.unshift(g);
    this.setActive(g.id);
    this._app.ui.renderLayers();
    return g;
  }

  getActive() { return this._layers.find(l => l.id === this._active) || null; }
  getById(id) { return this._layers.find(l => l.id === id) || null; }

  getSelectedLayers() {
    const ids = this._selected.size ? this._selected : new Set([this._active]);
    return this._layers.filter(l => ids.has(l.id) && l.mesh && !l.isGroup && !this.isLocked(l) && this.isVisible(l));
  }

  isVisible(layer) {
    const visited = new Set();
    for (let l = layer; l; l = this.getById(l.parentId)) {
      if (!l.visible || visited.has(l.id)) return false;
      visited.add(l.id);
    }
    return true;
  }

  isLocked(layer) {
    const visited = new Set();
    for (let l = layer; l; l = this.getById(l.parentId)) {
      if (l.locked || visited.has(l.id)) return true;
      visited.add(l.id);
    }
    return false;
  }

  syncVisibility() {
    for (const l of this._layers) if (l.mesh) l.mesh.visible = this.isVisible(l);
  }

  selectLayer(id, event = {}) {
    if (event.shiftKey && this._active) {
      const a = this._layers.findIndex(l => l.id === this._active);
      const b = this._layers.findIndex(l => l.id === id);
      this._layers.slice(Math.min(a,b), Math.max(a,b)+1).forEach(l => this._selected.add(l.id));
    } else if (event.ctrlKey || event.metaKey) {
      this._selected.has(id) ? this._selected.delete(id) : this._selected.add(id);
      id = this._selected.has(id) ? id : [...this._selected].at(-1) ?? null;
    } else this._selected = new Set([id]);
    this.setActive(id);
  }

  setActive(id, refreshSelection = true) {
    if (!this._selected.has(id)) this._selected = new Set(id ? [id] : []);
    this._active = id;
    if (refreshSelection) this._app.tools?._updateSelectionOverlay();
    const l = this.getActive();
    if (this._app.tools) this._app.tools._pivotSet = !!l?.pivot;
    if (l?.pivot && this._app.pivotHelper) this._app.pivotHelper.position.fromArray(l.pivot);

    this._app.transformCtrl?.sync();
    this._app.renderer.setDirty();

    // Update layer controls UI
    if (l) {
      document.getElementById('lc-opacity').value     = Math.round(l.opacity * 100);
      document.getElementById('lc-opacity-num').value = Math.round(l.opacity * 100);
      document.getElementById('lc-blend').value        = l.blendMode || 'normal';
    }
    this._app.ui.updatePropertiesPanel();
  }

  getVisibleLayers() {
    return this._layers.filter(l => !l.isGroup && l.data?.numSplats && this.isVisible(l));
  }

  // ── Group helpers ──────────────────────────────────────────
  getChildren(groupId) {
    return this._layers.filter(l => l.parentId === groupId);
  }

  setParent(layerId, groupId) {
    const layer = this.getById(layerId);
    if (!layer || layer.isGroup) return;
    const group = groupId ? this.getById(groupId) : null;
    if (groupId && (!group || !group.isGroup)) return;
    if (layer.parentId === (groupId || null)) return;
    this._app.undo?.push('Move to Group', 'metadata');
    layer.parentId = groupId || null;
    this.syncVisibility();
    rebuildPointsDisplay();
    this._app.ui.renderLayers();
  }

  ungroupActive() {
    const g = this.getActive();
    if (!g?.isGroup) return;
    this._app.undo?.push('Ungroup');
    this.getChildren(g.id).forEach(c => { c.parentId = null; });
    g.dispose();
    const idx = this._layers.indexOf(g);
    this._layers.splice(idx, 1);
    if (this._layers.length) {
      this._active = this._layers[Math.min(idx, this._layers.length - 1)].id;
    } else {
      this._active = null;
    }
    this._app.ui.renderLayers();
    this._app.ui.setActiveLayer(this._active);
    this._updateStatus();
  }

  // ── Visibility / lock ──────────────────────────────────────
  toggleVisibility(id) {
    const l = this.getById(id);
    if (!l) return;
    this._app.undo?.push('Visibility', 'metadata');
    l.setVisible(!l.visible);
    this.syncVisibility();
    this._app.ui.renderLayers();
    rebuildPointsDisplay();
  }

  toggleLock(id) {
    const l = this.getById(id);
    if (!l) return;
    this._app.undo?.push('Lock', 'metadata');
    l.locked = !l.locked;
    this._app.transformCtrl?.sync();
    this._app.ui.renderLayers();
    this._app.ui.updatePropertiesPanel();
  }

  // ── Delete ─────────────────────────────────────────────────
  deleteActive() {
    const l = this.getActive();
    if (!l) return;
    if (this.isLocked(l)) { showToast('Layer is locked', 'error'); return; }
    this._app.undo?.push('Delete Layer');
    if (l.isGroup) {
      this.getChildren(l.id).forEach(c => { c.parentId = null; });
    }
    l.dispose();
    const idx = this._layers.indexOf(l);
    this._layers.splice(idx, 1);
    this._selected.delete(l.id);
    rebuildPointsDisplay();

    // Select neighbour
    if (this._layers.length) {
      this._active = this._layers[Math.min(idx, this._layers.length-1)].id;
    } else {
      this._active = null;
    }
    this._app.ui.renderLayers();
    this._app.ui.setActiveLayer(this._active);
    this._updateStatus();
  }

  deleteById(id) {
    const l = this.getById(id);
    if (!l) return;
    if (l.id === this._active) { this.deleteActive(); return; }
    this._app.undo?.push('Delete Layer');
    l.dispose();
    this._layers.splice(this._layers.indexOf(l), 1);
    this._selected.delete(l.id);
    rebuildPointsDisplay();
    this._app.ui.renderLayers();
    this._updateStatus();
  }

  // Removes a layer without pushing undo — for discarding a not-yet-committed
  // preview layer (e.g. the wall tool's Cancel, or right before re-adding it on
  // Apply so the undo snapshot correctly reflects "no wall yet").
  removeSilently(id) {
    const l = this.getById(id);
    if (!l) return;
    l.dispose();
    const idx = this._layers.indexOf(l);
    this._layers.splice(idx, 1);
    rebuildPointsDisplay();
    if (this._active === id) {
      this._active = this._layers.length ? this._layers[Math.min(idx, this._layers.length - 1)].id : null;
      this._app.ui.setActiveLayer(this._active);
    }
    this._app.ui.renderLayers();
    this._updateStatus();
  }

  // ── Duplicate ──────────────────────────────────────────────
  async duplicateSelection() {
    const l = this.getActive();
    if (!l?.data?.selection.some(Boolean)) return this.duplicateActive();
    this._app.undo?.push('Duplicate Selection');
    const indices = Array.from(l.data.selection.keys()).filter(i => l.data.selection[i]);
    const d = createSplatData(indices.length);
    for (const [key, width] of Object.entries({positions:3, scales:3, rotations:4, colors:3, opacities:1, selection:1})) {
      indices.forEach((si, di) => d[key].set(l.data[key].subarray(si*width, (si+1)*width), di*width));
    }
    const dup = await this.addLayer(`${l.name} selection`, d, l.format);
    dup.parentId = l.parentId;
    dup.opacity = l.opacity;
    dup.adjustments = structuredClone(l.adjustments ?? []);
    if (l.mesh && dup.mesh) {
      dup.mesh.position.copy(l.mesh.position);
      dup.mesh.quaternion.copy(l.mesh.quaternion);
      dup.mesh.scale.copy(l.mesh.scale);
    }
    if (dup.adjustments.length) await dup.rebuildMesh();
    dup.setOpacity(dup.opacity);
    this.setActive(dup.id);
    this._app.tools.setTool('transform');
    rebuildPointsDisplay();
    this._app.ui.renderLayers();
    return dup;
  }

  async duplicateActive() {
    const l = this.getActive();
    if (!l) return;

    if (l.isMesh) {
      this._app.undo?.push('Duplicate');
      const dup = this.addMeshLayer(`${l.name} copy`, l.mesh.clone(true), l.fileBytes);
      dup.mesh.traverse(child => {
        if (child.geometry) child.geometry = child.geometry.clone();
        if (child.material) child.material = Array.isArray(child.material) ? child.material.map(m => m.clone()) : child.material.clone();
        for (const material of (Array.isArray(child.material) ? child.material : [child.material])) {
          if (!material) continue;
          for (const [key, value] of Object.entries(material)) if (value?.isTexture) material[key] = value.clone();
        }
      });
      dup.blueprintData = l.blueprintData ? structuredClone(l.blueprintData) : null;
      dup.pivot = l.pivot ? [...l.pivot] : null;
      dup.setOpacity(l.opacity);
      dup.parentId = l.parentId;
      this._app.ui.renderLayers();
      return dup;
    }
    if (!l?.data) return;
    this._app.undo?.push('Duplicate');
    const d = { ...l.data,
      positions: l.data.positions.slice(),
      scales:    l.data.scales.slice(),
      rotations: l.data.rotations.slice(),
      colors:    l.data.colors.slice(),
      opacities: l.data.opacities.slice(),
      selection: l.data.selection.slice(),
    };
    const dup = await this.addLayer(`${l.name} copy`, d, l.format);
    dup.pivot = l.pivot ? [...l.pivot] : null;
    dup.setOpacity(l.opacity);
    dup.blendMode = l.blendMode;
    dup.parentId = l.parentId; // keep the duplicate in the same group as the source
    // Copy transform from the source layer (matrixAutoUpdate recomputes .matrix from
    // position/quaternion/scale every frame, so those must be copied, not .matrix itself)
    if (l.mesh && dup.mesh) {
      dup.mesh.position.copy(l.mesh.position);
      dup.mesh.quaternion.copy(l.mesh.quaternion);
      dup.mesh.scale.copy(l.mesh.scale);
    }
    // Carry the source's adjustment stack over too — addLayer() already built dup's
    // mesh from the raw copied colors (adjustments was still empty at that point),
    // so it needs a rebuild now to actually show them.
    if (l.adjustments?.length) {
      dup.adjustments = JSON.parse(JSON.stringify(l.adjustments));
      await dup.rebuildMesh();
    }
    this.setActive(dup.id);
    this._app.ui.renderLayers();
    rebuildPointsDisplay();
    return dup;
  }

  // ── Merge ──────────────────────────────────────────────────
  // Bakes each source layer's adjustment stack into the merged colors (same as
  // Photoshop's Merge Down/Merge Visible flattening any adjustment layers into the
  // result) — the merged layer starts with an empty stack of its own.
  _mergeSource(l) {
    l.mesh?.updateMatrixWorld(true);
    const colors = computeEffectiveColors(l);
    const data = colors === l.data.colors ? l.data : { ...l.data, colors };
    return { data, mat: l.mesh?.matrixWorld || null, opacity: l.opacity ?? 1 };
  }

  async mergeDown() {
    const idx = this._layers.findIndex(l => l.id === this._active);
    if (idx < 0 || idx >= this._layers.length - 1) { return; }
    const top = this._layers[idx];
    const bot = this._layers[idx + 1];
    if (top.isGroup || bot.isGroup || !top.data || !bot.data) return;
    if (this.isLocked(top) || this.isLocked(bot)) { showToast('Layer is locked', 'error'); return; }
    this._app.undo?.push('Merge Down');

    const merged = mergeSplatData([this._mergeSource(top), this._mergeSource(bot)]);
    top.dispose();
    bot.dispose();
    this._layers.splice(idx, 2);

    await this.addLayer(`${bot.name}`, merged, bot.format);
  }

  async mergeVisible() {
    const visible = this.getVisibleLayers();
    if (visible.length < 2) return;
    if (visible.some(l => this.isLocked(l))) { showToast('Layer is locked', 'error'); return; }
    this._app.undo?.push('Merge Visible');
    const merged = mergeSplatData(visible.map(l => this._mergeSource(l)));
    visible.forEach(l => { l.dispose(); this._layers.splice(this._layers.indexOf(l), 1); });
    await this.addLayer('Merged', merged, 'ply');
  }

  async flatten() {
    const all = this._layers.filter(l => !l.isGroup && l.data);
    if (all.length < 2) return;
    if (all.some(l => this.isLocked(l))) { showToast('Layer is locked', 'error'); return; }
    this._app.undo?.push('Flatten');
    const merged = mergeSplatData(all.map(l => this._mergeSource(l)));
    this.clearAll();
    await this.addLayer('Flattened', merged, 'ply');
  }

  // ── Split by selection ─────────────────────────────────────
  async splitBySelection() {
    const l = this.getActive();
    if (!l?.data) { showToast('No active layer', 'error'); return; }
    if (this.isLocked(l)) { showToast('Layer is locked', 'error'); return; }
    const sel = l.data.selection;
    const hasSelection = sel.some(v => v);
    if (!hasSelection) { showToast('Nothing selected — use box or sphere select first', 'error'); return; }

    const insideIdx  = [], outsideIdx = [];
    for (let i = 0; i < l.data.numSplats; i++) {
      (sel[i] ? insideIdx : outsideIdx).push(i);
    }
    if (!insideIdx.length || !outsideIdx.length) { showToast('Selection covers all or nothing', 'error'); return; }
    this._app.undo?.push('Split Layer');

    const extract = (indices) => {
      const d = createSplatData(indices.length);
      indices.forEach((si, di) => {
        d.positions[di*3]=l.data.positions[si*3]; d.positions[di*3+1]=l.data.positions[si*3+1]; d.positions[di*3+2]=l.data.positions[si*3+2];
        d.scales[di*3]=l.data.scales[si*3]; d.scales[di*3+1]=l.data.scales[si*3+1]; d.scales[di*3+2]=l.data.scales[si*3+2];
        d.rotations[di*4]=l.data.rotations[si*4]; d.rotations[di*4+1]=l.data.rotations[si*4+1]; d.rotations[di*4+2]=l.data.rotations[si*4+2]; d.rotations[di*4+3]=l.data.rotations[si*4+3];
        d.colors[di*3]=l.data.colors[si*3]; d.colors[di*3+1]=l.data.colors[si*3+1]; d.colors[di*3+2]=l.data.colors[si*3+2];
        d.opacities[di]=l.data.opacities[si];
        d.selection[di]=l.data.selection[si];
      });
      return d;
    };

    const nameSrc = l.name;
    const origPos   = l.mesh?.position.clone();
    const origQuat  = l.mesh?.quaternion.clone();
    const origScale = l.mesh?.scale.clone();
    l.dispose();
    this._layers.splice(this._layers.indexOf(l), 1);

    const applyTransform = (layer) => {
      layer.parentId = l.parentId;
      layer.opacity = l.opacity;
      layer.visible = l.visible;
      layer.blendMode = l.blendMode;
      layer.setOpacity(l.opacity);
      layer.setVisible(l.visible);
      if (layer.mesh && origPos) {
        layer.mesh.position.copy(origPos);
        layer.mesh.quaternion.copy(origQuat);
        layer.mesh.scale.copy(origScale);
      }
    };
    // Both halves keep looking the way the whole layer did before the split —
    // same adjustment stack carried onto each, same as duplicateActive.
    const srcAdjustments = l.adjustments || [];
    const carryAdjustments = async (layer) => {
      if (!srcAdjustments.length) return;
      layer.adjustments = JSON.parse(JSON.stringify(srcAdjustments));
      await layer.rebuildMesh();
    };

    const outLayer = await this.addLayer(`${nameSrc} (outside)`, extract(outsideIdx), l.format);
    applyTransform(outLayer);
    await carryAdjustments(outLayer);
    const inLayer = await this.addLayer(`${nameSrc} (inside)`, extract(insideIdx), l.format);
    applyTransform(inLayer);
    await carryAdjustments(inLayer);
    this.setActive(inLayer.id);
    this._app.tools.setTool('transform');
    this._app.ui.renderLayers();
  }

  // ── Split by axis (Split-by-Axis tool) ─────────────────────
  // Screen-space divide: upperIdx/lowerIdx are splat indices already classified
  // by which side of the on-screen split line they fall on.
  async splitByAxisLine(upperIdx, lowerIdx) {
    const l = this.getActive();
    if (!l?.data) { showToast('No active layer', 'error'); return; }
    if (this.isLocked(l)) { showToast('Layer is locked', 'error'); return; }
    if (!upperIdx.length || !lowerIdx.length) { showToast('Line does not divide the layer', 'error'); return; }
    this._app.undo?.push('Split by Axis');

    const extract = (indices) => {
      const d = createSplatData(indices.length);
      indices.forEach((si, di) => {
        d.positions[di*3]=l.data.positions[si*3]; d.positions[di*3+1]=l.data.positions[si*3+1]; d.positions[di*3+2]=l.data.positions[si*3+2];
        d.scales[di*3]=l.data.scales[si*3]; d.scales[di*3+1]=l.data.scales[si*3+1]; d.scales[di*3+2]=l.data.scales[si*3+2];
        d.rotations[di*4]=l.data.rotations[si*4]; d.rotations[di*4+1]=l.data.rotations[si*4+1]; d.rotations[di*4+2]=l.data.rotations[si*4+2]; d.rotations[di*4+3]=l.data.rotations[si*4+3];
        d.colors[di*3]=l.data.colors[si*3]; d.colors[di*3+1]=l.data.colors[si*3+1]; d.colors[di*3+2]=l.data.colors[si*3+2];
        d.opacities[di]=l.data.opacities[si];
        d.selection[di]=l.data.selection[si];
      });
      return d;
    };

    const nameSrc = l.name;
    const origPos   = l.mesh?.position.clone();
    const origQuat  = l.mesh?.quaternion.clone();
    const origScale = l.mesh?.scale.clone();
    l.dispose();
    this._layers.splice(this._layers.indexOf(l), 1);

    const applyTransform = (layer) => {
      layer.parentId = l.parentId;
      layer.opacity = l.opacity;
      layer.visible = l.visible;
      layer.blendMode = l.blendMode;
      layer.setOpacity(l.opacity);
      layer.setVisible(l.visible);
      if (layer.mesh && origPos) {
        layer.mesh.position.copy(origPos);
        layer.mesh.quaternion.copy(origQuat);
        layer.mesh.scale.copy(origScale);
      }
    };
    // Both halves keep looking the way the whole layer did before the split —
    // same adjustment stack carried onto each, same as duplicateActive.
    const srcAdjustments = l.adjustments || [];
    const carryAdjustments = async (layer) => {
      if (!srcAdjustments.length) return;
      layer.adjustments = JSON.parse(JSON.stringify(srcAdjustments));
      await layer.rebuildMesh();
    };

    const downLayer = await this.addLayer(`${nameSrc}_down`, extract(lowerIdx), l.format);
    applyTransform(downLayer);
    await carryAdjustments(downLayer);
    const upperLayer = await this.addLayer(`${nameSrc}_upper`, extract(upperIdx), l.format);
    applyTransform(upperLayer);
    await carryAdjustments(upperLayer);
  }

  // ── Delete selected splats ─────────────────────────────────
  async deleteSelectedSplats() {
    const l = this.getActive();
    if (!l?.data) return;
    if (this.isLocked(l)) { showToast('Layer is locked', 'error'); return; }
    const keep = [];
    for (let i = 0; i < l.data.numSplats; i++) {
      if (!l.data.selection[i]) keep.push(i);
    }
    if (keep.length === l.data.numSplats) return;
    this._app.undo?.push('Delete Selected');
    const d = createSplatData(keep.length);
    keep.forEach((si, di) => {
      d.positions[di*3]=l.data.positions[si*3]; d.positions[di*3+1]=l.data.positions[si*3+1]; d.positions[di*3+2]=l.data.positions[si*3+2];
      d.scales[di*3]=l.data.scales[si*3]; d.scales[di*3+1]=l.data.scales[si*3+1]; d.scales[di*3+2]=l.data.scales[si*3+2];
      d.rotations[di*4]=l.data.rotations[si*4]; d.rotations[di*4+1]=l.data.rotations[si*4+1]; d.rotations[di*4+2]=l.data.rotations[si*4+2]; d.rotations[di*4+3]=l.data.rotations[si*4+3];
      d.colors[di*3]=l.data.colors[si*3]; d.colors[di*3+1]=l.data.colors[si*3+1]; d.colors[di*3+2]=l.data.colors[si*3+2];
      d.opacities[di]=l.data.opacities[si];
    });
    l.data = d;
    await l.rebuildMesh();
    this.setActive(l.id);
    this._app.ui.renderLayers();
    this._updateStatus();
  }

  // ── Reorder (drag-and-drop) ────────────────────────────────
  // Drops the dragged layer beside `toId` and adopts its group membership, so
  // dropping next to a layer inside a group moves the dragged layer into that
  // group too (and dropping beside a top-level layer/group ungroups it).
  reorder(fromId, toId, position = 'before') {
    const fi = this._layers.findIndex(l => l.id === fromId);
    const ti = this._layers.findIndex(l => l.id === toId);
    if (fi < 0 || ti < 0 || fi === ti) return;
    this._app.undo?.push('Reorder', 'metadata');
    const item   = this._layers[fi];
    const target = this._layers[ti];
    if (!item.isGroup) item.parentId = target.parentId ?? null;
    this._layers.splice(fi, 1);
    const newTi  = this._layers.findIndex(l => l.id === toId);
    const insertAt = position === 'before' ? newTi : newTi + 1;
    this._layers.splice(insertAt, 0, item);
    this.syncVisibility();
    rebuildPointsDisplay();
    this._app.ui.renderLayers();
  }

  // Drops the dragged layer directly onto a group header, making it that
  // group's first child (and expanding the group so the result is visible).
  moveIntoGroup(layerId, groupId) {
    const layer = this.getById(layerId);
    const group = this.getById(groupId);
    if (!layer || layer.isGroup || !group?.isGroup || layer.id === groupId) return;
    this._app.undo?.push('Reorder', 'metadata');
    layer.parentId = group.id;
    const fi = this._layers.indexOf(layer);
    this._layers.splice(fi, 1);
    const gi = this._layers.indexOf(group);
    this._layers.splice(gi + 1, 0, layer);
    if (group.expanded === false) group.expanded = true;
    this.syncVisibility();
    rebuildPointsDisplay();
    this._app.ui.renderLayers();
  }

  // ── Clear all ──────────────────────────────────────────────
  clearAll() {
    this._layers.forEach(l => l.dispose());
    this._layers = [];
    this._active = null;
    this._selected.clear();
    this._app.transformCtrl?.detach();
    this._app.tools?._updateSelectionOverlay();
    rebuildPointsDisplay();
  }

  // ── Status update ──────────────────────────────────────────
  _updateStatus() {
    const total = this._layers.reduce((s,l) => s + (l.data?.numSplats||0), 0);
    const el = document.getElementById('sb-splats');
    if (el) el.textContent = `${total.toLocaleString()} splats`;
    const el2 = document.getElementById('sb-info');
    if (el2) el2.textContent = `${this._layers.length} layer${this._layers.length!==1?'s':''}`;
  }

  get layers() { return this._layers; }
  get activeId() { return this._active; }
}
