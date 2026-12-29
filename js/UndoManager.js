/**
 * UndoManager — full-state snapshot undo/redo for Splatshot.
 *
 * Up to 100 undo/redo entries sharing a 1 GiB retained-history budget.
 * Brush strokes store sparse channels, selections store masks, and layer properties
 * store metadata. Structural edits keep complete snapshots.
 * The newest entry is always kept, even if it alone exceeds the budget.
 * Live scene/GPU data and temporary restore allocations are additional.
 *
 * Splat cost: 57 bytes/splat
 *   positions 12 + scales 12 + rotations 16 + colors 12 + opacities 4 + selection 1
 */

import { Layer, LayerGroup, MeshLayer } from './LayerManager.js';
// Circular with app.js (app.js imports UndoManager) — safe because this is only ever
// called from inside _restoreMeshLayer, well after both modules have finished
// evaluating, exactly like BlueprintTool.js already imports from app.js the same way.
import { regenerateBlueprintGeometry } from './app.js';

export class UndoManager {
  /**
   * @param {object} app
   * @param {{createSplatData, rebuildPointsDisplay, showToast, loadGlbMesh}} fns
   */
  constructor(app, { createSplatData, rebuildPointsDisplay, showToast, loadGlbMesh }) {
    this._app   = app;
    this._csd   = createSplatData;
    this._rpd   = rebuildPointsDisplay;
    this._toast = showToast;
    this._loadGlb = loadGlbMesh;
    this._stack = [];   // [{label, snap}]  undo history (oldest first)
    this._redo  = [];   // [{label, snap}]  redo history
    this._busy  = false;
    this.maxSteps = 100;
    this.maxBytes = 1024 * 1024 * 1024;
  }

  get canUndo()   { return this._stack.length > 0; }
  get canRedo()   { return this._redo.length  > 0; }
  get undoLabel() { return this._stack.at(-1)?.label ?? null; }
  get redoLabel() { return this._redo.at(-1)?.label  ?? null; }

  // ── Public API ──────────────────────────────────────────────
  /**
   * Call BEFORE the mutation.
   * @param {string} label  shown in the toast
   * @param {'data'|'transform'|'selection'|'metadata'} kind
   *   'data'      — splat positions/colors/etc changed; full mesh rebuild on restore
   *   'transform' — only mesh position/rotation changed; fast restore, no rebuild
   */
  push(label = 'Edit', kind = 'data') {
    if (this._busy) return;
    this.pushSnapshot(label, this._capture(kind), kind);
  }

  // Record each touched point once even when many brush dabs overlap.
  // Only indices and original channel values survive a completed stroke.
  beginStroke(layer, erase) {
    const key = erase ? 'opacities' : 'colors', stride = erase ? 1 : 3;
    const channel = layer.data[key];
    const touched = new Uint8Array(Math.ceil(layer.data.numSplats / 8));
    let ids = new Uint32Array(512), values = new Float32Array(512*stride), size = 0;
    return {
      id: layer.id, key,
      record(i) {
        const mask = 1 << (i & 7);
        if (touched[i >> 3] & mask) return;
        touched[i >> 3] |= mask;
        if (size === ids.length) {
          const next = new Uint32Array(2*size), more = new Float32Array(2*values.length);
          next.set(ids); more.set(values); ids=next; values=more;
        }
        ids[size] = i;
        for(let j=0;j<stride;j++) values[size*stride+j] = channel[i*stride+j];
        size++;
      },
      finish() {
        let n=0;
        for(let i=0;i<size;i++) {
          const id=ids[i];
          let changed=false;
          for(let j=0;j<stride;j++) if(channel[id*stride+j]!==values[i*stride+j]) changed=true;
          if(!changed) continue;
          ids[n]=id;
          for(let j=0;j<stride;j++) values[n*stride+j]=values[i*stride+j];
          n++;
        }
        return {indices: ids.slice(0,n), values: values.slice(0,n*stride)};
      },
    };
  }

  commitStroke(stroke, remaining) {
    const lm=this._app.layers, layer=lm.getById(stroke.id);
    const data=stroke.finish();
    if (!layer || !data.indices.length) return;
    this.pushSnapshot(stroke.key==='colors' ? 'Paint' : 'Erase', {
      activeId:stroke.id, selectedIds:[...lm._selected],
      layers:[{id:stroke.id,key:stroke.key,data}],
    },'stroke');
    // A live drag can already have presented all the final values.
    if (remaining?.length===0) return;
    return layer.rebuildMesh(remaining ?? data.indices);
  }

  _captureStroke(template) {
    const lm=this._app.layers;
    const {id,key,data}=template.layers[0], stride=key==='colors'?3:1;
    const channel=lm.getById(id).data[key], indices=data.indices;
    const values=new Float32Array(indices.length*stride);
    for(let i=0;i<indices.length;i++) {
      if(indices[i]*stride>=channel.length) throw Error('Stroke no longer matches the layer');
      for(let j=0;j<stride;j++) values[i*stride+j]=channel[indices[i]*stride+j];
    }
    return {activeId:lm._active,selectedIds:[...lm._selected],layers:[{id,key,data:{indices,values}}]};
  }

  // Confirm a preview using the state from before the preview was opened.
  pushSnapshot(label, snap, kind = 'data') {
    if (this._busy) return;
    this._stack.push({ label, kind, snap });
    this._redo = [];
    this._trim();
    this._syncUI();
  }

  undo() { return this._travel(this._stack, this._redo, 'Undo'); }

  redo() { return this._travel(this._redo, this._stack, 'Redo'); }

  async _travel(source, destination, action) {
    if (this._busy || this._app.transformCtrl?.dragging || this._app.tools?.brushing || !source.length) return;
    this._busy = true;
    this._syncUI();
    const entry = source.at(-1);
    let current;
    try {
      current = entry.kind==='stroke' ? this._captureStroke(entry.snap) : this._capture(entry.kind);
      await this._restore(entry.snap, entry.kind);
      source.pop();
      destination.push({ label: entry.label, kind: entry.kind, snap: current });
      this._trim();
      this._toast(`${action}: ${entry.label}`, 'info', 1500);
    } catch (error) {
      console.error(`${action} failed`, error);
      if (current) {
        try { await this._restore(current, entry.kind); } catch (rollbackError) { console.error('History rollback failed', rollbackError); }
      }
      this._toast(`${action} failed. History retained; please retry.`, 'error');
    } finally {
      this._busy = false;
      this._app.transformCtrl?.sync();
      this._syncUI();
    }
  }

  clear() {
    this._stack = [];
    this._redo  = [];
    this._syncUI();
  }

  // ── Snapshot ────────────────────────────────────────────────
  _capture(kind = 'data') {
    const lm = this._app.layers;
    return {
      activeId: lm._active,
      selectedIds: [...(lm._selected ?? [])],
      layers:   lm._layers.map(l => this._snapLayer(l, kind)),
    };
  }

  _snapLayer(l, kind = 'data') {
    if (kind === 'selection') {
      return { id: l.id, data: l.data ? { selection: l.data.selection.slice() } : null };
    }
    const base = {
      id:       l.id,
      name:     l.name,
      visible:  l.visible,
      locked:   l.locked,
      parentId: l.parentId ?? null,
      isGroup:  !!l.isGroup,
      isMesh:   !!l.isMesh,
      format:   l.format ?? 'ply',
      pivot: l.pivot ? [...l.pivot] : null,
      expanded: l.expanded,
      adjSeq: l._adjSeq ?? 0,
    };
    if (l.isGroup) return base;
    if (kind === 'metadata') return {
      ...base, opacity:l.opacity, blendMode:l.blendMode,
      pointsColor:l.pointsColor, pointsOpacity:l.pointsOpacity,
    };

    const meshTransform = l.mesh ? {
      px: l.mesh.position.x,   py: l.mesh.position.y,   pz: l.mesh.position.z,
      qx: l.mesh.quaternion.x, qy: l.mesh.quaternion.y,
      qz: l.mesh.quaternion.z, qw: l.mesh.quaternion.w,
      sx: l.mesh.scale.x,      sy: l.mesh.scale.y,      sz: l.mesh.scale.z,
    } : null;

    // Move/rotate/reset/pivot changes do not modify splat arrays or geometry.
    // Keep these entries small, including their redo and failed-restore snapshots.
    if (kind === 'transform') return { ...base, meshTransform };

    if (l.isMesh) {
      // GLB bytes are immutable once imported — share the reference rather than
      // deep-cloning (unlike splat data, which is mutable and must be copied per snapshot).
      // blueprintData (a Blueprint/Collision plan's editable source — lines/thickness/
      // direction/workflow) IS mutable across edits (e.g. corner-align), so it's deep-
      // cloned per snapshot the same way splat data is — otherwise a later edit to the
      // live plan would silently rewrite an "earlier" undo snapshot's data out from
      // under it. Plain JSON-safe data (same shape already round-tripped through
      // JSON.stringify by the .sshot project format), so JSON clone is safe and cheap.
      // Without this, undoing a Blueprint/Collision layer's creation and then redoing
      // it would recreate the layer with no mesh and no blueprintData at all — see
      // _restoreMeshLayer below, which is the only place a MeshLayer's geometry can be
      // rebuilt from when its live object was disposed by the undo in between.
      const blueprintData = l.blueprintData ? JSON.parse(JSON.stringify(l.blueprintData)) : null;
      return { ...base, meshTransform, fileBytes: l.fileBytes, opacity: l.opacity ?? 1, blendMode: l.blendMode, blueprintData };
    }

    return {
      ...base,
      opacity:       l.opacity   ?? 1,
      blendMode:     l.blendMode ?? 'normal',
      pointsColor:   l.pointsColor,
      pointsOpacity: l.pointsOpacity ?? 1,
      // The non-destructive adjustment stack — mutable across edits (add/remove/
      // reorder/toggle/edit-params) the same way blueprintData is, so it's deep-
      // cloned per snapshot rather than shared by reference.
      adjustments:   l.adjustments ? JSON.parse(JSON.stringify(l.adjustments)) : [],
      fileBytes: !l.data?.numSplats ? l.fileBytes : null,
      meshTransform,
      data: l.data ? {
        numSplats: l.data.numSplats,
        positions: l.data.positions.slice(),
        scales:    l.data.scales.slice(),
        rotations: l.data.rotations.slice(),
        colors:    l.data.colors.slice(),
        opacities: l.data.opacities.slice(),
        selection: l.data.selection.slice(),
      } : null,
    };
  }

  // ── Restore ──────────────────────────────────────────────────
  async _restore(snap, kind = 'data') {
    const lm = this._app.layers;
    lm._selected = new Set(snap.selectedIds ?? [snap.activeId]);

    if (kind === 'stroke') {
      const {id,key,data}=snap.layers[0], stride=key==='colors'?3:1;
      const layer=lm.getById(id), channel=layer.data[key];
      for(let i=0;i<data.indices.length;i++) {
        for(let j=0;j<stride;j++) channel[data.indices[i]*stride+j]=data.values[i*stride+j];
      }
      await layer.rebuildMesh(data.indices);
      lm.setActive(snap.activeId,lm._active!==snap.activeId);
      this._app.ui.renderLayers();
      return;
    }

    if (kind === 'metadata') {
      let refreshPoints=false;
      const layers = snap.layers.map(s => lm.getById(s.id));
      if (layers.some(l=>!l) || layers.length!==lm._layers.length) throw Error('Missing layer');
      snap.layers.forEach((s,i)=>{
        const l=layers[i];
        if(l.visible!==s.visible || l.parentId!==s.parentId || l.pointsColor!==s.pointsColor ||
            l.pointsOpacity!==s.pointsOpacity) refreshPoints=true;
        l.name=s.name; l.visible=s.visible; l.parentId=s.parentId; l.locked=s.locked; l.expanded=s.expanded;
        if (l.isGroup) return;
        l.blendMode=s.blendMode;
        if(l.opacity!==s.opacity) l.setOpacity(s.opacity);
        if (!l.isMesh) {
          l.pointsColor=s.pointsColor;
          l.pointsOpacity=s.pointsOpacity;
        }
      });
      lm._layers=layers;
      lm.syncVisibility();
      lm.setActive(snap.activeId,lm._active!==snap.activeId);
      this._app.ui.renderLayers();
      if(refreshPoints) this._rpd();
      return;
    }

    // The overlay is the only geometry affected by selecting points.
    if (kind === 'selection') {
      for (const s of snap.layers) {
        if (s.data) lm.getById(s.id).data.selection.set(s.data.selection);
      }
      lm.setActive(snap.activeId);
      this._app.ui.renderLayers();
      lm._updateStatus();
      return;
    }

    // Transform-only changes have no effect on the splat buffers.
    if (kind === 'transform') {
      for (const s of snap.layers) {
        const l = lm.getById(s.id);
        if (!l || l.isGroup) continue;
        l.name    = s.name;
        l.visible = s.visible;
        l.locked  = s.locked;
        l.pivot = s.pivot ? [...s.pivot] : null;
        if (l.mesh) {
          l.mesh.visible = s.visible;
          if (s.meshTransform) {
            const t = s.meshTransform;
            l.mesh.position.set(t.px, t.py, t.pz);
            l.mesh.quaternion.set(t.qx, t.qy, t.qz, t.qw);
            l.mesh.scale.set(t.sx, t.sy, t.sz);
            l.mesh.updateMatrixWorld();
          }
        }
      }
      lm.setActive(snap.activeId, lm._active !== snap.activeId);
      this._app.ui.renderLayers();
      lm._updateStatus();
      this._app.renderer?.setDirty?.();
      return;
    }

    const bp = this._app.blueprint;
    const draftId = bp?._committedLayerId;
    const oldPlan = draftId && lm.getById(draftId)?.blueprintData;
    const cur     = new Map(lm._layers.map(l => [l.id, l]));
    const snapIds = new Set(snap.layers.map(s => s.id));

    // 1. Dispose layers absent from the snapshot
    for (const [id, l] of cur) {
      if (!snapIds.has(id)) l.dispose();
    }

    // 2. Build ordered layer list and restore data
    const newList      = [];
    const rebuilds     = [];  // {layer, transform}             — splat layers
    const meshRebuilds = [];  // {layer, transform, fileBytes, blueprintData} — GLB layers missing
                               // a mesh, or any Blueprint/Collision layer (always rebuilt in place)

    for (const s of snap.layers) {
      let l = cur.get(s.id);

      if (!l) {
        // Recreate a layer that was deleted since the snapshot
        l = s.isGroup ? new LayerGroup(s.name)
          : s.isMesh  ? new MeshLayer(s.name, null, s.fileBytes)
          : new Layer(s.name, null, s.format);
        l.id   = s.id;
        l._app = this._app;
      }

      l.name     = s.name;
      l.visible  = s.visible;
      l.locked   = s.locked;
      l.parentId = s.parentId;
      l.pivot = s.pivot ? [...s.pivot] : null;
      l.expanded = s.expanded;
      l._adjSeq = s.adjSeq ?? 0;

      if (s.isMesh) {
        l.opacity = s.opacity ?? 1;
        l.blendMode = s.blendMode ?? 'normal';
        // Keep the Blueprint/Collision plan's editable source in sync with this
        // snapshot too — not just its baked mesh — so a later Edit-mode session
        // (or a re-Generate) has the right lines/tags/thickness to work from,
        // and so the mesh can be rebuilt from it below if it's gone missing.
        l.blueprintData = s.blueprintData ? structuredClone(s.blueprintData) : null;
        if (s.blueprintData) {
          // A Blueprint/Collision plan can be edited in place (corner-align,
          // vertex/segment delete, re-Generate) WITHOUT the Layer object itself
          // ever being disposed — so `l.mesh` already being present proves
          // nothing about whether its geometry still matches THIS snapshot's
          // plan. Always regenerate from blueprintData rather than just
          // repositioning, or Undo/Redo would silently leave the current
          // (wrong) geometry on screen.
          meshRebuilds.push({ layer: l, transform: s.meshTransform, fileBytes: null, blueprintData: s.blueprintData });
        } else if (!l.mesh) {
          meshRebuilds.push({ layer: l, transform: s.meshTransform, fileBytes: s.fileBytes, blueprintData: null });
        } else if (s.meshTransform) {
          const t = s.meshTransform;
          l.mesh.position.set(t.px, t.py, t.pz);
          l.mesh.quaternion.set(t.qx, t.qy, t.qz, t.qw);
          l.mesh.scale.set(t.sx, t.sy, t.sz);
        }
      } else if (!s.isGroup) {
        l.opacity       = s.opacity;
        l.blendMode     = s.blendMode;
        l.pointsColor   = s.pointsColor;
        l.pointsOpacity = s.pointsOpacity;
        l.adjustments   = s.adjustments ? JSON.parse(JSON.stringify(s.adjustments)) : [];

        if (s.data) {
          if (!l.data || l.data.numSplats !== s.data.numSplats) {
            l.data = this._csd(s.data.numSplats);
          }
          l.data.positions.set(s.data.positions);
          l.data.scales.set(s.data.scales);
          l.data.rotations.set(s.data.rotations);
          l.data.colors.set(s.data.colors);
          l.data.opacities.set(s.data.opacities);
          l.data.selection.set(s.data.selection);
          l.fileBytes = s.fileBytes ?? null;
          rebuilds.push({ layer: l, transform: s.meshTransform });
        } else {
          l.data = null;
        }
      }

      newList.push(l);
    }

    // 3. Apply saved transform to old mesh BEFORE rebuild
    //    so buildMesh() copies the position/rotation/scale to the new mesh
    for (const { layer, transform } of rebuilds) {
      if (transform && layer.mesh) {
        layer.mesh.position.set(transform.px, transform.py, transform.pz);
        layer.mesh.quaternion.set(transform.qx, transform.qy, transform.qz, transform.qw);
        layer.mesh.scale.set(transform.sx, transform.sy, transform.sz);
      }
    }

    // 4. Swap layer list, then rebuild meshes in parallel
    lm._layers = newList;
    await Promise.all([
      ...rebuilds.map(({ layer }) => layer.fileBytes ? layer.buildMesh() : layer.rebuildMesh()),
      ...meshRebuilds.map(({ layer, transform, fileBytes, blueprintData }) => this._restoreMeshLayer(layer, transform, fileBytes, blueprintData)),
    ]);
    // Recreated layers had no old mesh from which buildMesh could copy a transform.
    for (const { layer, transform: t } of rebuilds) {
      if (!t || !layer.mesh) continue;
      layer.mesh.position.set(t.px, t.py, t.pz);
      layer.mesh.quaternion.set(t.qx, t.qy, t.qz, t.qw);
      layer.mesh.scale.set(t.sx, t.sy, t.sz);
      layer.mesh.updateMatrixWorld(true);
    }

    // 5. Sync mesh visibility/opacity on newly created meshes. setOpacity() is
    // polymorphic — splats use a per-layer uniform,
    // MeshLayer (GLB/Blueprint/Collision) instead walks its child meshes' materials,
    // which a raw `l.mesh.opacity = ...` poke would silently no-op for.
    for (const l of newList) {
      if (!l.isGroup && l.mesh) {
        l.mesh.visible = l.visible;
        l.setOpacity?.(l.opacity);
      }
    }

    // Keep an open draft in step with edits to its committed plan. Leave
    // uncommitted changes alone when undoing an unrelated operation.
    const committed = draftId && lm.getById(draftId);
    if (committed?.blueprintData && JSON.stringify(oldPlan) !== JSON.stringify(committed.blueprintData)) {
      bp._loadFromLayer(committed, true);
      if (this._app.tools.tool === 'blueprint') this._app.tools._updateOptionsBar();
    }

    // 6. Restore active layer (also syncs TC and UI controls)
    lm.setActive(snap.activeId);

    // 7. Rebuild UI
    this._app.ui.renderLayers();
    this._rpd();
    lm._updateStatus();
    this._app.renderer?.setDirty?.();
  }

  // Rebuilds a MeshLayer's geometry. Two independent sources, tried in order:
  //  - fileBytes: an imported GLB reference mesh — re-parsed from its retained bytes.
  //    Only ever used when `layer.mesh` is missing (deleted since the snapshot),
  //    since a plain GLB's content can't otherwise change out from under its layer.
  //  - blueprintData: a Blueprint/Collision plan — regenerated from its retained
  //    lines/thickness/direction/workflow via the same buildGeometry() path Generate
  //    and Export already use. Called unconditionally for blueprintData restores
  //    (even when `layer.mesh` already exists — see the call site in _restore) because
  //    the plan can be edited in place without the Layer object ever being disposed;
  //    without this, an undo/redo across such an edit would silently leave the wrong
  //    geometry on screen. Also covers the fully-disposed case (a Blueprint/Collision
  //    layer undo/redo recreated from scratch), which would otherwise come back with
  //    no mesh AND no blueprintData — a dead, unrecoverable layer.
  async _restoreMeshLayer(layer, transform, fileBytes, blueprintData) {
    if (!this._loadGlb) return;
    try {
      let obj;
      if (fileBytes) {
        obj = await this._loadGlb(fileBytes);
      } else if (blueprintData) {
        obj = regenerateBlueprintGeometry(blueprintData);
      }
      if (!obj) return;
      if (transform) {
        obj.position.set(transform.px, transform.py, transform.pz);
        obj.quaternion.set(transform.qx, transform.qy, transform.qz, transform.qw);
        obj.scale.set(transform.sx, transform.sy, transform.sz);
      }
      obj.visible = layer.visible;
      const old = layer.mesh;
      if (old) {
        this._app.scene.remove(old);
        old.traverse(c => {
          c.geometry?.dispose?.();
          (Array.isArray(c.material) ? c.material : [c.material]).forEach(m => m?.dispose?.());
        });
      }
      layer.mesh = obj;
      this._app.scene.add(obj);
    } catch (e) {
      console.error(`MeshLayer ${layer.name} restore failed:`, e);
      throw e;
    }
  }

  // Count actual retained arrays across both stacks, including immutable imports.
  // Shared file buffers are counted once. Metadata gets a conservative estimate.
  _snapBytes(snap, seen = new Set()) {
    let bytes = 256;
    for (const l of snap.layers) {
      bytes += 512 + (l.name?.length ?? 0) * 2;
      for (const value of [...Object.values(l.data ?? {}), l.fileBytes]) {
        const buffer = value?.buffer ?? (value instanceof ArrayBuffer ? value : null);
        if (buffer && !seen.has(buffer)) { seen.add(buffer); bytes += buffer.byteLength; }
      }
      for (const value of [l.adjustments, l.blueprintData]) {
        if (value) bytes += JSON.stringify(value).length * 2;
      }
    }
    return bytes;
  }

  _maxStepsFor(bytesPerSnap) {
    return Math.max(1, Math.min(this.maxSteps, Math.floor(this.maxBytes / Math.max(1, bytesPerSnap))));
  }

  get historyBytes() {
    const seen = new Set();
    return [...this._stack, ...this._redo].reduce((bytes, entry) => bytes + this._snapBytes(entry.snap, seen), 0);
  }

  _trim() {
    while (this._stack.length + this._redo.length > 1 &&
      (this._stack.length + this._redo.length > this.maxSteps || this.historyBytes > this.maxBytes)) {
      // Prefer dropping the oldest past state; if none remains, drop the
      // farthest future state. Never leave a gap in either traversal order.
      if (this._stack.length) this._stack.shift();
      else this._redo.shift();
    }
  }

  // ── UI tooltip sync ──────────────────────────────────────────
  _syncUI() {
    const zu = document.querySelector('[data-cmd="undo"]');
    const zr = document.querySelector('[data-cmd="redo"]');
    if (zu) {
      zu.disabled = this._busy || !this.canUndo;
      zu.title    = this.canUndo ? `Undo: ${this.undoLabel} (Ctrl+Z)` : 'Nothing to undo';
    }
    if (zr) {
      zr.disabled = this._busy || !this.canRedo;
      zr.title    = this.canRedo ? `Redo: ${this.redoLabel} (Ctrl+Y / Ctrl+Shift+Z)` : 'Nothing to redo';
    }
  }
}
