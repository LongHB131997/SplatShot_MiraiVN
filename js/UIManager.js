/**
 * UI Manager for Splatshot
 * Handles the layer panel, properties panel, color picker, and status bar
 */

import { showContextMenu, showToast, showModal, dispatch, rebuildPointsDisplay, addAdjustment, openAdjustmentEditor } from './app.js';

export class UIManager {
  constructor(app) {
    this._app = app;

    // Foreground / background colors (0-1 range)
    this.fgColor = { r: 0, g: 0, b: 0 };
    this.bgColor = { r: 1, g: 1, b: 1 };

    this._hue   = 0;
    this._sat   = 1;
    this._val   = 0;
    this._alpha = 1;

    this._scaleLocked = false; // true → editing one Scale axis in the properties panel drives all three

    this._svDragging    = false;
    this._hueDragging   = false;
    this._alphaDragging = false;

    this._initColorPicker();
    this._initLayerDragDrop();
    this._initAdjDragDrop();
  }

  // ── Color Picker ──────────────────────────────────────────
  _initColorPicker() {
    const sv    = document.getElementById('color-sv');
    const hue   = document.getElementById('color-hue');

    // Resize canvas pixel buffers from width + fixed aspect ratio only.
    // Deliberately does NOT read sv.clientHeight: since the canvas has no CSS
    // height of its own, clientHeight just mirrors whatever was last written
    // to the height attribute — reading it back as input to the next write
    // is a self-reinforcing feedback loop (any inflated measurement becomes
    // permanent, and ResizeObserver keeps re-triggering it).
    const resizeColorCanvases = () => {
      const body = document.getElementById('color-body');
      if (!body || body.clientWidth === 0) return;
      const w = Math.max(60, body.clientWidth - 16); // 8px padding each side
      let svH = Math.round(w * 140 / 226);
      // Respect a CSS max-height constraint (e.g. the short-screen media queries)
      const maxH = parseFloat(getComputedStyle(sv).maxHeight);
      if (Number.isFinite(maxH)) svH = Math.min(svH, maxH);
      svH = Math.max(20, svH);
      const barH = Math.max(10, Math.round(w * 14 / 226));
      let changed = false;
      if (sv.width !== w || sv.height !== svH)    { sv.width = w;  sv.height = svH;   changed = true; }
      if (hue.width !== w || hue.height !== barH) { hue.width = w; hue.height = barH; changed = true; }
      if (changed) {
        this._drawHueBar(hue);
        this._drawSVRect(sv);
      }
    };
    this._resizeColorCanvases = resizeColorCanvases;

    // Observe the color body for size changes
    const ro = new ResizeObserver(() => requestAnimationFrame(resizeColorCanvases));
    ro.observe(document.getElementById('color-body'));
    requestAnimationFrame(resizeColorCanvases);

    this._drawHueBar(hue);
    this._drawSVRect(sv);
    this._updateSwatches();

    // SV canvas
    sv.addEventListener('mousedown', e => { this._svDragging = true; this._onSVInput(e, sv); });
    sv.addEventListener('mousemove', e => { if(this._svDragging) this._onSVInput(e, sv); });

    // Hue bar
    hue.addEventListener('mousedown', e => { this._hueDragging = true; this._onHueInput(e, hue); });
    hue.addEventListener('mousemove', e => { if(this._hueDragging) this._onHueInput(e, hue); });

    document.addEventListener('mouseup', () => {
      this._svDragging = this._hueDragging = this._alphaDragging = false;
    });

    // Hex input
    document.getElementById('hex-val').addEventListener('change', e => {
      const hex = e.target.value.replace(/[^0-9a-fA-F]/g,'').padEnd(6,'0');
      const r = parseInt(hex.slice(0,2),16)/255;
      const g = parseInt(hex.slice(2,4),16)/255;
      const b = parseInt(hex.slice(4,6),16)/255;
      this._setRGBInternal(r,g,b);
      this._syncSliders();
      this._drawSVRect(sv);
      this._updateSwatches();
    });

    // RGB sliders
    ['r','g','b'].forEach(ch => {
      const sl = document.getElementById(`sl-${ch}`);
      const nb = document.getElementById(`nb-${ch}`);
      sl.addEventListener('input', () => { nb.value = sl.value; this._updateFromRGBSliders(); });
      nb.addEventListener('input', () => { sl.value = nb.value; this._updateFromRGBSliders(); });
    });

    // Swatches
    document.getElementById('swatch-fg').addEventListener('click', () => {/* already fg */});
    document.getElementById('swatch-bg').addEventListener('click', () => this.colorSwap());

    // Update swatches colors
    this._updateSwatches();
  }

  _onSVInput(e, canvas) {
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top)  / rect.height));
    this._sat = x;
    this._val = 1 - y;
    this._fromHSV();
    this._syncSliders();
    this._drawSVRect(canvas);
    this._updateSwatches();
  }

  _onHueInput(e, canvas) {
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    this._hue = x;
    this._fromHSV();
    this._syncSliders();
    const sv = document.getElementById('color-sv');
    this._drawSVRect(sv);
    this._drawHueIndicator(canvas);
    this._updateSwatches();
  }

  _onAlphaInput(e, canvas) {
    const rect = canvas.getBoundingClientRect();
    this._alpha = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    this._updateSwatches();
  }

  _drawSVRect(canvas) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    const hue360 = this._hue * 360;

    ctx.clearRect(0,0,w,h);
    const sat = ctx.createLinearGradient(0,0,w,0);
    sat.addColorStop(0, `white`);
    sat.addColorStop(1, `hsl(${hue360},100%,50%)`);
    ctx.fillStyle = sat;
    ctx.fillRect(0,0,w,h);

    const val = ctx.createLinearGradient(0,0,0,h);
    val.addColorStop(0, 'transparent');
    val.addColorStop(1, 'black');
    ctx.fillStyle = val;
    ctx.fillRect(0,0,w,h);

    // Cursor
    const cx = this._sat * w;
    const cy = (1 - this._val) * h;
    ctx.beginPath();
    ctx.arc(cx, cy, 7, 0, Math.PI*2);
    ctx.strokeStyle = 'white';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 5, 0, Math.PI*2);
    ctx.strokeStyle = 'black';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  _drawHueBar(canvas) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    const grad = ctx.createLinearGradient(0,0,w,0);
    for (let i = 0; i <= 6; i++) grad.addColorStop(i/6, `hsl(${i*60},100%,50%)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0,0,w,h);
  }

  _drawHueIndicator(canvas) {
    this._drawHueBar(canvas);
    const ctx = canvas.getContext('2d');
    const x = this._hue * canvas.width;
    ctx.strokeStyle = 'white';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, canvas.height);
    ctx.stroke();
  }

  _drawAlphaBar(canvas) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    // Checkerboard
    for (let y = 0; y < h; y += 4) {
      for (let x = 0; x < w; x += 4) {
        ctx.fillStyle = ((Math.floor(x/4)+Math.floor(y/4)) % 2) ? '#666' : '#999';
        ctx.fillRect(x, y, 4, 4);
      }
    }
    const [r,g,b] = this._hsv2rgb(this._hue, this._sat, this._val);
    const grad = ctx.createLinearGradient(0,0,w,0);
    grad.addColorStop(0, `rgba(${Math.round(r*255)},${Math.round(g*255)},${Math.round(b*255)},0)`);
    grad.addColorStop(1, `rgba(${Math.round(r*255)},${Math.round(g*255)},${Math.round(b*255)},1)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0,0,w,h);
  }

  _fromHSV() {
    const [r,g,b] = this._hsv2rgb(this._hue, this._sat, this._val);
    this.fgColor = { r, g, b };
  }

  _setRGBInternal(r,g,b) {
    this.fgColor = { r,g,b };
    const [h,s,v] = this._rgb2hsv(r,g,b);
    this._hue = h; this._sat = s; this._val = v;
  }

  _updateFromRGBSliders() {
    const r = parseInt(document.getElementById('sl-r').value)/255;
    const g = parseInt(document.getElementById('sl-g').value)/255;
    const b = parseInt(document.getElementById('sl-b').value)/255;
    this._setRGBInternal(r,g,b);
    this._drawSVRect(document.getElementById('color-sv'));
    this._updateSwatches();
    this._updateHex();
  }

  _syncSliders() {
    const { r, g, b } = this.fgColor;
    const ri = Math.round(r*255), gi = Math.round(g*255), bi = Math.round(b*255);
    document.getElementById('sl-r').value = ri; document.getElementById('nb-r').value = ri;
    document.getElementById('sl-g').value = gi; document.getElementById('nb-g').value = gi;
    document.getElementById('sl-b').value = bi; document.getElementById('nb-b').value = bi;
    this._updateHex();
  }

  _updateHex() {
    const { r,g,b } = this.fgColor;
    const hex = [r,g,b].map(v=>Math.round(v*255).toString(16).padStart(2,'0')).join('');
    document.getElementById('hex-val').value = hex;
  }

  _updateSwatches() {
    const fg = this.fgColor;
    document.getElementById('swatch-fg').style.background =
      `rgb(${Math.round(fg.r*255)},${Math.round(fg.g*255)},${Math.round(fg.b*255)})`;
    const bg = this.bgColor;
    document.getElementById('swatch-bg').style.background =
      `rgb(${Math.round(bg.r*255)},${Math.round(bg.g*255)},${Math.round(bg.b*255)})`;
  }

  setFgColor(rgb) {
    this.fgColor = rgb;
    this._setRGBInternal(rgb.r, rgb.g, rgb.b);
    this._syncSliders();
    this._drawSVRect(document.getElementById('color-sv'));
    this._updateSwatches();
  }

  colorSwap() {
    [this.fgColor, this.bgColor] = [this.bgColor, this.fgColor];
    this.setFgColor(this.fgColor);
  }

  // ── HSV helpers ────────────────────────────────────────────
  _hsv2rgb(h, s, v) {
    const i = Math.floor(h*6), f = h*6-i;
    const p = v*(1-s), q = v*(1-f*s), t = v*(1-(1-f)*s);
    switch(i%6) {
      case 0: return [v,t,p]; case 1: return [q,v,p]; case 2: return [p,v,t];
      case 3: return [p,q,v]; case 4: return [t,p,v]; default: return [v,p,q];
    }
  }

  _rgb2hsv(r,g,b) {
    const max = Math.max(r,g,b), min = Math.min(r,g,b), d = max-min;
    let h = 0;
    if (d) {
      if (max===r)      h = ((g-b)/d)%6;
      else if (max===g) h = (b-r)/d+2;
      else              h = (r-g)/d+4;
      h /= 6; if(h<0) h+=1;
    }
    return [h, max ? d/max : 0, max];
  }

  // ── Layer panel ────────────────────────────────────────────
  renderLayers() {
    const list = document.getElementById('layers-list');
    list.innerHTML = '';
    const layers = this._app.layers.layers;
    const activeId = this._app.layers.activeId;

    if (!layers.length) {
      list.innerHTML = `<div class="panel-empty">No layers — import a PLY or SPZ file</div>`;
      return;
    }

    // Build group→children map in array order
    const childrenOf = new Map();
    const topLevel = [];
    for (const layer of layers) {
      if (layer.parentId) {
        if (!childrenOf.has(layer.parentId)) childrenOf.set(layer.parentId, []);
        childrenOf.get(layer.parentId).push(layer);
      } else {
        topLevel.push(layer);
      }
    }

    const render = (layer, depth) => {
      list.appendChild(this._buildLayerItem(layer, activeId, depth));
      // Non-destructive adjustment stack, nested directly under its splat layer —
      // meaningless for groups/GLB reference meshes, which have no color data.
      if (!layer.isGroup && !layer.isMesh && layer.adjustments?.length) {
        layer.adjustments.forEach(adj => list.appendChild(this._buildAdjItem(layer, adj, depth + 1)));
      }
      if (layer.isGroup && layer.expanded !== false) {
        (childrenOf.get(layer.id) || []).forEach(child => render(child, depth + 1));
      }
    };
    topLevel.forEach(layer => render(layer, 0));
  }

  // ── Adjustment layers (nested under their splat layer) ──────
  _buildAdjItem(layer, adj, depth) {
    const div = document.createElement('div');
    const editable = adj.params && Object.keys(adj.params).length > 0;
    div.className = `adj-item${adj.visible === false ? ' hidden-icon' : ''}${editable ? ' editable' : ''}`;
    div.dataset.layerId = layer.id;
    div.dataset.adjId = adj.id;
    div.draggable = true;
    div.style.paddingLeft = `${8 + depth * 16}px`;
    div.title = editable ? 'Click to edit' : adj.name;

    const drag = document.createElement('div');
    drag.className = 'adj-drag';
    drag.innerHTML = `<svg viewBox="0 0 10 16" width="8"><circle cx="2" cy="3" r="1.2" fill="currentColor"/><circle cx="7" cy="3" r="1.2" fill="currentColor"/><circle cx="2" cy="8" r="1.2" fill="currentColor"/><circle cx="7" cy="8" r="1.2" fill="currentColor"/><circle cx="2" cy="13" r="1.2" fill="currentColor"/><circle cx="7" cy="13" r="1.2" fill="currentColor"/></svg>`;
    div.appendChild(drag);

    const vis = document.createElement('div');
    vis.className = `adj-vis${adj.visible === false ? ' hidden-icon' : ''}`;
    vis.title = 'Toggle visibility';
    vis.innerHTML = adj.visible !== false
      ? `<svg viewBox="0 0 20 14" width="13"><path d="M10 1C5 1 1 7 1 7s4 6 9 6 9-6 9-6-4-6-9-6zm0 10a4 4 0 110-8 4 4 0 010 8zm0-6a2 2 0 100 4 2 2 0 000-4z" fill="currentColor"/></svg>`
      : `<svg viewBox="0 0 20 16" width="13"><path d="M1 1l18 14M7.5 4.5A8.6 8.6 0 0110 4c5 0 9 6 9 6a17 17 0 01-3 3.5M4 6.5A17 17 0 001 10s4 6 9 6c2 0 4-.7 5.5-1.8" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round"/></svg>`;
    vis.addEventListener('click', e => { e.stopPropagation(); this._toggleAdjustmentVisible(layer, adj); });
    div.appendChild(vis);

    const icon = document.createElement('div');
    icon.className = 'adj-icon';
    icon.innerHTML = `<svg viewBox="0 0 16 16" width="12" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="6.5"/><path d="M8 1.5A6.5 6.5 0 018 14.5" fill="currentColor" stroke="none"/></svg>`;
    div.appendChild(icon);

    const info = document.createElement('div');
    info.className = 'adj-info';
    const nameDiv = document.createElement('div');
    nameDiv.className = 'adj-name';
    nameDiv.textContent = adj.name;
    info.appendChild(nameDiv);
    div.appendChild(info);

    if (editable) {
      div.addEventListener('click', () => openAdjustmentEditor(layer.id, adj.id));
    }

    const del = document.createElement('div');
    del.className = 'adj-del';
    del.title = 'Delete';
    del.innerHTML = `<svg viewBox="0 0 14 16" width="11"><path d="M3 5h10M6 5V3h4v2M7 7v5M9 7v5" stroke="currentColor" stroke-width="1.2" fill="none"/><rect x="4" y="5" width="8" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>`;
    del.addEventListener('click', e => { e.stopPropagation(); this._deleteAdjustment(layer, adj); });
    div.appendChild(del);

    return div;
  }

  _toggleAdjustmentVisible(layer, adj) {
    this._app.undo?.push('Toggle Adjustment');
    adj.visible = adj.visible === false ? true : false;
    layer.rebuildMesh(true).then(() => this.renderLayers());
  }

  _deleteAdjustment(layer, adj) {
    if (!layer.adjustments) return;
    this._app.undo?.push('Delete Adjustment');
    layer.adjustments = layer.adjustments.filter(a => a !== adj);
    layer.rebuildMesh(true).then(() => this.renderLayers());
  }

  _reorderAdjustment(layerId, dragAdjId, targetAdjId, pos) {
    const layer = this._app.layers.getById(layerId);
    const list  = layer?.adjustments;
    if (!list) return;
    const from = list.findIndex(a => a.id === dragAdjId);
    let to     = list.findIndex(a => a.id === targetAdjId);
    if (from === -1 || to === -1 || from === to) return;
    this._app.undo?.push('Reorder Adjustment');
    const [moved] = list.splice(from, 1);
    to = list.findIndex(a => a.id === targetAdjId); // index may have shifted after the splice
    if (pos === 'after') to += 1;
    list.splice(to, 0, moved);
    layer.rebuildMesh(true).then(() => this.renderLayers());
  }

  // Drag-reorder scoped to a single layer's own adjustment stack — deliberately
  // separate from _initLayerDragDrop's listeners (bound to the same #layers-list
  // container via event delegation, but keyed off '.adj-item' instead of
  // '.layer-item', so the two never interfere with each other).
  _initAdjDragDrop() {
    let dragInfo = null; // { layerId, adjId }
    const list = document.getElementById('layers-list');

    list.addEventListener('dragstart', e => {
      const item = e.target.closest('.adj-item');
      if (!item) return;
      dragInfo = { layerId: item.dataset.layerId, adjId: item.dataset.adjId };
      item.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });

    list.addEventListener('dragover', e => {
      const item = e.target.closest('.adj-item');
      if (!item || !dragInfo || item.dataset.layerId !== dragInfo.layerId || item.dataset.adjId === dragInfo.adjId) return;
      e.preventDefault();
      const rect = item.getBoundingClientRect();
      const mid = rect.top + rect.height / 2;
      item.classList.toggle('drag-over-top',    e.clientY < mid);
      item.classList.toggle('drag-over-bottom', e.clientY >= mid);
    });

    list.addEventListener('dragleave', e => {
      const item = e.target.closest('.adj-item');
      if (item) item.classList.remove('drag-over-top', 'drag-over-bottom');
    });

    list.addEventListener('drop', e => {
      const item = e.target.closest('.adj-item');
      if (!item || !dragInfo || item.dataset.layerId !== dragInfo.layerId) { dragInfo = null; return; }
      item.classList.remove('drag-over-top', 'drag-over-bottom');
      if (item.dataset.adjId !== dragInfo.adjId) {
        const rect = item.getBoundingClientRect();
        const pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        this._reorderAdjustment(dragInfo.layerId, dragInfo.adjId, item.dataset.adjId, pos);
      }
      dragInfo = null;
    });

    list.addEventListener('dragend', () => {
      document.querySelectorAll('.adj-item.dragging').forEach(el => el.classList.remove('dragging'));
    });
  }

  _buildLayerItem(layer, activeId, depth = 0) {
    const div = document.createElement('div');
    div.className = `layer-item${(layer.id===activeId || this._app.layers._selected.has(layer.id))?' active':''}${layer.isGroup?' is-group':''}${layer.parentId?' layer-child':''}`;
    div.dataset.id = layer.id;
    div.draggable = true;
    if (depth > 0) div.style.paddingLeft = `${8 + depth * 16}px`;

    // Group collapse/expand toggle
    if (layer.isGroup) {
      const toggle = document.createElement('div');
      toggle.className = `group-toggle${layer.expanded === false ? ' collapsed' : ''}`;
      toggle.title = layer.expanded === false ? 'Expand group' : 'Collapse group';
      toggle.innerHTML = `<svg viewBox="0 0 10 6" width="8"><path d="M1 1l4 4 4-4" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
      toggle.addEventListener('click', e => {
        e.stopPropagation();
        layer.expanded = layer.expanded === false ? true : false;
        this.renderLayers();
      });
      div.appendChild(toggle);
    }

    // Visibility eye
    const vis = document.createElement('div');
    vis.className = `layer-vis${layer.visible?'':' hidden-icon'}`;
    vis.title = 'Toggle visibility';
    vis.innerHTML = layer.visible
      ? `<svg viewBox="0 0 20 14" width="16"><path d="M10 1C5 1 1 7 1 7s4 6 9 6 9-6 9-6-4-6-9-6zm0 10a4 4 0 110-8 4 4 0 010 8zm0-6a2 2 0 100 4 2 2 0 000-4z" fill="currentColor"/></svg>`
      : `<svg viewBox="0 0 20 16" width="16"><path d="M1 1l18 14M7.5 4.5A8.6 8.6 0 0110 4c5 0 9 6 9 6a17 17 0 01-3 3.5M4 6.5A17 17 0 001 10s4 6 9 6c2 0 4-.7 5.5-1.8" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round"/></svg>`;
    vis.addEventListener('click', e => { e.stopPropagation(); this._app.layers.toggleVisibility(layer.id); });
    div.appendChild(vis);

    // Thumbnail / icon
    const thumb = document.createElement('div');
    thumb.className = 'layer-thumb';
    const icon = document.createElement('div');
    icon.className = 'layer-thumb-icon';
    if (layer.isGroup) {
      icon.innerHTML = `<svg viewBox="0 0 16 16" width="14"><rect x="1" y="3" width="14" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M1 7h14" stroke="currentColor" stroke-width="1.5"/></svg>`;
    } else if (layer.isMesh) {
      icon.innerHTML = `<svg viewBox="0 0 16 16" width="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M8 1.5L14 5v6l-6 3.5L2 11V5z"/><path d="M2 5l6 3.5M8 8.5L14 5M8 8.5v5"/></svg>`;
    } else {
      icon.innerHTML = `<svg viewBox="0 0 16 16" width="14"><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="2" fill="currentColor"/></svg>`;
    }
    thumb.appendChild(icon);
    div.appendChild(thumb);

    // Name & meta
    const info = document.createElement('div');
    info.className = 'layer-info';

    const nameDiv = document.createElement('div');
    nameDiv.className = 'layer-name';
    nameDiv.textContent = layer.name;
    nameDiv.addEventListener('dblclick', e => { e.stopPropagation(); this._startRename(nameDiv, layer); });
    info.appendChild(nameDiv);

    if (layer.isMesh) {
      const meta = document.createElement('div');
      meta.className = 'layer-meta';
      meta.textContent = 'glTF mesh · GLB';
      info.appendChild(meta);
    } else if (!layer.isGroup && layer.data) {
      const meta = document.createElement('div');
      meta.className = 'layer-meta';
      meta.textContent = `${(layer.data.numSplats||0).toLocaleString()} splats · ${layer.format?.toUpperCase()||'PLY'}`;
      info.appendChild(meta);
    }
    div.appendChild(info);

    // Points color swatch (splat layers only — meaningless for a GLB reference mesh)
    if (!layer.isGroup && !layer.isMesh) {
      const swatch = document.createElement('input');
      swatch.type  = 'color';
      swatch.className = 'layer-color-dot';
      swatch.value = layer.pointsColor || '#4499ff';
      swatch.title = 'Points overlay color';
      let colorRecorded = false;
      swatch.addEventListener('change', () => { colorRecorded = false; });
      swatch.addEventListener('click',  e => e.stopPropagation());
      swatch.addEventListener('input',  e => {
        if (!colorRecorded) { this._app.undo?.push('Points Color', 'metadata'); colorRecorded = true; }
        layer.pointsColor = e.target.value;
        this._app.renderer.setDirty();
        // Update live material color without rebuilding geometry
        const pm = this._app.pointsMeshes?.get(layer.id);
        if (pm) pm.material.color.set(e.target.value);
        else rebuildPointsDisplay();
      });
      div.appendChild(swatch);
    }

    // Lock
    const lock = document.createElement('div');
    lock.className = `layer-lock${layer.locked?' locked':''}`;
    lock.title = 'Toggle lock';
    lock.innerHTML = layer.locked
      ? `<svg viewBox="0 0 14 16" width="12"><rect x="2" y="7" width="10" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M4 7V5a3 3 0 016 0v2" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`
      : `<svg viewBox="0 0 14 16" width="12"><rect x="2" y="7" width="10" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.5" opacity=".4"/><path d="M4 7V5a3 3 0 016 0" fill="none" stroke="currentColor" stroke-width="1.5" opacity=".4"/></svg>`;
    lock.addEventListener('click', e => { e.stopPropagation(); this._app.layers.toggleLock(layer.id); });
    div.appendChild(lock);

    // Points opacity sub-row (splat layers only — meaningless for a GLB reference mesh)
    if (!layer.isGroup && !layer.isMesh) {
      const pct = Math.round((layer.pointsOpacity ?? 1) * 100);
      const sub = document.createElement('div');
      sub.className = 'layer-pts-sub';
      sub.innerHTML = `
        <span class="layer-pts-label">Pts α</span>
        <input type="range" class="layer-pts-slider" min="0" max="100" step="1" value="${pct}">
        <span class="layer-pts-val">${pct}%</span>
      `;
      sub.addEventListener('click', e => e.stopPropagation());
      const slider = sub.querySelector('.layer-pts-slider');
      const valEl  = sub.querySelector('.layer-pts-val');
      // The item's draggable=true (for layer reordering) hijacks the slider thumb's own
      // drag gesture in most browsers. Disable it for the duration of the thumb drag —
      // the global mouseup listener in _initLayerDragDrop() restores it afterward.
      slider.addEventListener('mousedown', () => { div.draggable = false; });
      let pointsOpacityRecorded = false;
      slider.addEventListener('change', () => { pointsOpacityRecorded = false; });
      slider.addEventListener('input', e => {
        if (!pointsOpacityRecorded) { this._app.undo?.push('Points Opacity', 'metadata'); pointsOpacityRecorded = true; }
        const v = parseInt(e.target.value) / 100;
        layer.pointsOpacity = v;
        this._app.renderer.setDirty();
        valEl.textContent = `${Math.round(v * 100)}%`;
        const pm = this._app.pointsMeshes?.get(layer.id);
        if (pm) {
          pm.material.opacity      = v;
          pm.material.transparent  = true;
          pm.material.needsUpdate  = true;
        } else {
          rebuildPointsDisplay();
        }
      });
      div.appendChild(sub);
    }

    // Click to activate. Picking a different layer while the Blueprint tool is
    // already active switches which layer's lines are being edited too — but only
    // for this deliberate user click, not every internal setActive() call (several
    // unrelated code paths — e.g. removeSilently reselecting a neighbor while a
    // blueprint layer is being regenerated — call setActive as a side effect, and
    // reacting to those was hijacking the draft mid-regenerate).
    div.addEventListener('click', e => {
      this._app.layers.selectLayer(layer.id, e);
      this.renderLayers();
      if (this._app.tools?.tool === 'blueprint') {
        this._app.blueprint?.resumeFromActiveLayer();
        this._app.tools._updateOptionsBar(); // reflect the loaded plan's own workflow/mode
      }
    });

    // Context menu
    div.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      this._app.layers.setActive(layer.id);
      this.renderLayers();
      if (this._app.tools?.tool === 'blueprint') {
        this._app.blueprint?.resumeFromActiveLayer();
        this._app.tools._updateOptionsBar();
      }
      const menuItems = [
        { label: 'Rename',          action: () => {
            const nameEl = document.querySelector(`.layer-item[data-id="${layer.id}"] .layer-name`);
            if (nameEl) this._startRename(nameEl, layer);
          }
        },
        '-',
      ];

      if (layer.isGroup) {
        menuItems.push(
          { label: 'Ungroup',         action: () => this._app.layers.ungroupActive() },
          { label: 'Delete Group',    action: () => this._app.layers.deleteActive() },
          '-',
          { label: layer.visible ? 'Hide Group' : 'Show Group',
            action: () => this._app.layers.toggleVisibility(layer.id) },
          { label: layer.locked ? 'Unlock Group' : 'Lock Group',
            action: () => this._app.layers.toggleLock(layer.id) },
        );
      } else {
        // Group membership options
        const groups = this._app.layers.layers.filter(l => l.isGroup);
        if (layer.parentId) {
          const parentGroup = this._app.layers.getById(layer.parentId);
          menuItems.push({
            label: `Remove from "${parentGroup?.name ?? 'Group'}"`,
            action: () => this._app.layers.setParent(layer.id, null),
          });
        }
        if (groups.length) {
          groups.filter(g => g.id !== layer.parentId).forEach(g => {
            menuItems.push({
              label: `Move to "${g.name}"`,
              action: () => this._app.layers.setParent(layer.id, g.id),
            });
          });
        }
        if (layer.parentId || groups.length) menuItems.push('-');

        menuItems.push(
          { label: 'Duplicate Selection (Ctrl+J)', action: () => this._app.layers.duplicateSelection() },
          { label: 'Duplicate Layer', action: () => this._app.layers.duplicateActive() },
          { label: 'Delete Layer',    action: () => this._app.layers.deleteActive() },
          '-',
        );

        if (layer.isMesh) {
          menuItems.push(
            { label: layer.visible ? 'Hide Layer' : 'Show Layer',
              action: () => this._app.layers.toggleVisibility(layer.id) },
            { label: layer.locked ? 'Unlock Layer' : 'Lock Layer',
              action: () => this._app.layers.toggleLock(layer.id) },
            '-',
            { label: 'Export as GLB…', action: () => { this._app.layers.setActive(layer.id); dispatch('export-glb'); } },
          );
        } else {
          menuItems.push(
            { label: 'Merge Down',      action: () => this._app.layers.mergeDown() },
            '-',
            { label: layer.visible ? 'Hide Layer' : 'Show Layer',
              action: () => this._app.layers.toggleVisibility(layer.id) },
            { label: layer.locked ? 'Unlock Layer' : 'Lock Layer',
              action: () => this._app.layers.toggleLock(layer.id) },
            '-',
            { label: 'Export as PLY…',  action: () => { this._app.layers.setActive(layer.id); dispatch('export-ply'); } },
            { label: 'Export as SPZ…',  action: () => { this._app.layers.setActive(layer.id); dispatch('export-spz'); } },
            { label: 'Export as E57…',  action: () => { this._app.layers.setActive(layer.id); dispatch('export-e57'); } },
            { label: 'Export SOG / LOD…',  action: () => { this._app.layers.setActive(layer.id); dispatch('export-sog'); } },
            '-',
            { label: 'Add Brightness / Contrast…', action: () => addAdjustment(layer, 'brightness-contrast') },
            { label: 'Add Hue / Saturation…',      action: () => addAdjustment(layer, 'hue-saturation') },
            { label: 'Add Color Balance…',         action: () => addAdjustment(layer, 'color-balance') },
            { label: 'Add Invert',                 action: () => addAdjustment(layer, 'invert') },
            { label: 'Add Desaturate',             action: () => addAdjustment(layer, 'desaturate') },
          );
        }
      }

      showContextMenu(e.clientX, e.clientY, menuItems);
    });

    return div;
  }

  startRenameActive() {
    const layer = this._app.layers.getActive();
    if (!layer) return;
    const nameEl = document.querySelector(`.layer-item[data-id="${layer.id}"] .layer-name`);
    if (nameEl) this._startRename(nameEl, layer);
  }

  _startRename(el, layer) {
    const input = document.createElement('input');
    input.className = 'layer-name-input';
    input.value = layer.name;
    el.replaceWith(input);
    input.focus();
    input.select();
    let _committed = false;
    const commit = () => {
      // Removing the focused input below fires a native 'blur', which would
      // otherwise re-enter commit() and try to replaceWith() an already-detached node.
      if (_committed) return;
      _committed = true;
      const name = input.value.trim() || layer.name;
      if (name !== layer.name) this._app.undo?.push('Rename', 'metadata');
      layer.name = name;
      input.replaceWith(el);
      el.textContent = name;
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') commit();
      if (e.key === 'Escape') { input.value = layer.name; commit(); }
    });
  }

  setActiveLayer(id) {
    this._app.layers.setActive(id);
    document.querySelectorAll('.layer-item').forEach(el => {
      el.classList.toggle('active', el.dataset.id === id);
    });
    this.updatePropertiesPanel();
    this._app.layers._updateStatus();
  }

  // ── Properties panel ───────────────────────────────────────
  // During a drag, update values without rebuilding controls and listeners.
  syncTransformFields() {
    const mesh = this._app.layers.getActive()?.mesh;
    if (!mesh) return;
    for (const axis of ['x','y','z']) {
      for (const [prefix, value] of [['p', mesh.position[axis]], ['r', mesh.rotation[axis]*180/Math.PI], ['s', mesh.scale[axis]]]) {
        const field = document.getElementById('pr-' + prefix + axis);
        if (field && field !== document.activeElement) field.value = value.toFixed(prefix === 'r' ? 2 : 4);
      }
    }
  }

  updatePropertiesPanel() {
    // If the panel body has a stale inline max-height (set by a previous collapse/expand
    // cycle), reset it so newly rendered rows (Position, Rotation, Scale) are never clipped.
    const propsBody = document.getElementById('props-body');
    if (propsBody && propsBody.style.maxHeight !== '0px') {
      propsBody.style.maxHeight = '2000px';
      propsBody.style.overflow  = '';
    }

    const body = document.getElementById('props-content');
    const layer = this._app.layers.getActive();

    if (!layer) {
      body.innerHTML = `<p class="panel-empty">Select a layer</p>`;
      return;
    }

    if (layer.isGroup) {
      body.innerHTML = `
        <div class="prop-section">Group</div>
        <div class="prop-row"><label class="prop-label">Name</label><input class="prop-val" id="pr-name"></div>
        <div class="prop-row"><label class="prop-label">Layers</label><span>${this._app.layers.getChildren(layer.id).length}</span></div>
      `;
      document.getElementById('pr-name').value = layer.name;
      document.getElementById('pr-name').addEventListener('change', e => { this._app.undo?.push('Rename', 'metadata'); layer.name = e.target.value; this.renderLayers(); });
      return;
    }

    const n = layer.data?.numSplats || 0;
    const mesh = layer.mesh;
    const pos  = mesh ? `${mesh.position.x.toFixed(3)}, ${mesh.position.y.toFixed(3)}, ${mesh.position.z.toFixed(3)}` : '-';
    const rot  = mesh ? `${(mesh.rotation.x*180/Math.PI).toFixed(1)}°, ${(mesh.rotation.y*180/Math.PI).toFixed(1)}°, ${(mesh.rotation.z*180/Math.PI).toFixed(1)}°` : '-';
    const scl  = mesh ? `${mesh.scale.x.toFixed(3)}, ${mesh.scale.y.toFixed(3)}, ${mesh.scale.z.toFixed(3)}` : '-';

    body.innerHTML = `
      <div class="prop-section">Layer</div>
      <div class="prop-row">
        <label class="prop-label">Name</label>
        <input class="prop-val" id="pr-name">
      </div>
      <div class="prop-row">
        <label class="prop-label">Format</label>
        <span class="prop-badge ${layer.format}">${layer.format?.toUpperCase()}</span>
      </div>
      <div class="prop-row">
        <label class="prop-label">${layer.isMesh ? 'Type' : 'Splats'}</label>
        <span>${layer.isMesh ? 'glTF mesh' : n.toLocaleString()}</span>
      </div>
      <div class="prop-section" style="margin-top:8px">Transform</div>
      <div class="prop-row">
        <label class="prop-label">Position</label>
        <div class="prop-xyz">
          <div class="xyz-row"><span class="xyz-lbl">X</span><input id="pr-px" type="number" step="0.0001" value="${mesh?.position.x.toFixed(4)||0}"></div>
          <div class="xyz-row"><span class="xyz-lbl">Y</span><input id="pr-py" type="number" step="0.0001" value="${mesh?.position.y.toFixed(4)||0}"></div>
          <div class="xyz-row"><span class="xyz-lbl">Z</span><input id="pr-pz" type="number" step="0.0001" value="${mesh?.position.z.toFixed(4)||0}"></div>
        </div>
      </div>
      <div class="prop-row">
        <label class="prop-label">Rotation</label>
        <div class="prop-xyz">
          <div class="xyz-row"><span class="xyz-lbl">X</span><input id="pr-rx" type="number" step="0.0001" value="${mesh?(mesh.rotation.x*180/Math.PI).toFixed(1):0}"></div>
          <div class="xyz-row"><span class="xyz-lbl">Y</span><input id="pr-ry" type="number" step="0.0001" value="${mesh?(mesh.rotation.y*180/Math.PI).toFixed(1):0}"></div>
          <div class="xyz-row"><span class="xyz-lbl">Z</span><input id="pr-rz" type="number" step="0.0001" value="${mesh?(mesh.rotation.z*180/Math.PI).toFixed(1):0}"></div>
        </div>
      </div>
      <div class="prop-row">
        <label class="prop-label">Scale</label>
        <div class="prop-xyz">
          <div class="xyz-row"><span class="xyz-lbl">X</span><input id="pr-sx" type="number" step="0.0001" value="${mesh?.scale.x.toFixed(4)||1}"></div>
          <div class="xyz-row"><span class="xyz-lbl">Y</span><input id="pr-sy" type="number" step="0.0001" value="${mesh?.scale.y.toFixed(4)||1}"></div>
          <div class="xyz-row"><span class="xyz-lbl">Z</span><input id="pr-sz" type="number" step="0.0001" value="${mesh?.scale.z.toFixed(4)||1}"></div>
        </div>
        <button class="scale-lock-btn ${this._scaleLocked?'active':''}" id="pr-scale-lock" title="Lock proportions — editing one axis scales X/Y/Z together">
          <svg viewBox="0 0 24 24" width="12" height="12"><path fill="currentColor" d="M12 17a2 2 0 002-2 2 2 0 00-2-2 2 2 0 00-2 2 2 2 0 002 2zm6-9h-1V6a5 5 0 00-10 0h1.9a3.1 3.1 0 016.2 0v2H6a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2V10a2 2 0 00-2-2z"/></svg>
        </button>
      </div>
    `;

    // Wire name change
    document.getElementById('pr-name').value = layer.name;
    document.getElementById('pr-name')?.addEventListener('change', e => {
      this._app.undo?.push('Rename', 'metadata');
      layer.name = e.target.value; this.renderLayers();
    });

    // Wire transform inputs (disabled for locked layers)
    if (mesh) {
      if (this._app.layers.isLocked(layer)) {
        ['pr-px','pr-py','pr-pz','pr-rx','pr-ry','pr-rz','pr-sx','pr-sy','pr-sz'].forEach(id => {
          const el = document.getElementById(id);
          if (el) el.disabled = true;
        });
        const lockBtn = document.getElementById('pr-scale-lock');
        if (lockBtn) lockBtn.disabled = true;
      } else {
        for (const axis of ['x', 'y', 'z']) {
          for (const [key, label] of [['p','Move'], ['r','Rotate'], ['s','Scale']]) {
            const field = document.getElementById('pr-' + key + axis);
            if (key === 's') field.min = '0.001';
            let recorded = false;
            field.addEventListener('input', () => {
              if (this._app.undo._busy || this._app.layers.isLocked(layer)) return;
              const value = field.valueAsNumber;
              if (!Number.isFinite(value) || (key === 's' && value < 0.001)) return;
              const current = key === 'p' ? mesh.position[axis] :
                key === 'r' ? mesh.rotation[axis] * 180 / Math.PI : mesh.scale[axis];
              if (value === current) return;
              if (!recorded) {
                this._app.undo.push(label, 'transform');
                recorded = true;
              }
              const pivot = layer.pivot && mesh.position.clone().fromArray(layer.pivot);
              if (key === 'p') {
                if (pivot) layer.pivot['xyz'.indexOf(axis)] += value - mesh.position[axis];
                mesh.position[axis] = value;
              } else if (key === 'r') {
                const inverse = mesh.quaternion.clone().invert();
                mesh.rotation[axis] = value * Math.PI / 180;
                if (pivot) mesh.position.sub(pivot).applyQuaternion(mesh.quaternion.clone().multiply(inverse)).add(pivot);
              } else {
                const previous = mesh.scale.clone();
                if (this._scaleLocked) mesh.scale.multiplyScalar(value / previous[axis]);
                else mesh.scale[axis] = value;
                if (pivot) {
                  mesh.position.sub(pivot).applyQuaternion(mesh.quaternion.clone().invert())
                    .multiply(mesh.scale).divide(previous).applyQuaternion(mesh.quaternion).add(pivot);
                }
              }
              mesh.updateMatrixWorld(true);
              this.syncTransformFields();
              this._app.renderer.setDirty();
            });
            field.addEventListener('blur', () => { recorded = false; this.syncTransformFields(); });
          }
        }

        document.getElementById('pr-scale-lock')?.addEventListener('click', () => {
          this._scaleLocked = !this._scaleLocked;
          this.updatePropertiesPanel();
        });
      }
    }
  }

  // ── Status bar ─────────────────────────────────────────────
  updateStatusBar() {
    // Zoom estimate from camera distance
    const dist = this._app.camera.position.distanceTo(this._app.orbit.target);
    const zoom = Math.round(100 / (dist / 3));
    const el = document.getElementById('sb-zoom');
    const text = `${Math.max(1, Math.min(9999, zoom))}%`;
    if (el && el.textContent !== text) el.textContent = text;
  }

  // ── Layer drag-and-drop reordering ─────────────────────────
  _initLayerDragDrop() {
    let dragId = null;

    // Restores draggable on any layer item temporarily disabled by a slider thumb drag
    // (see the Pts α slider in _buildLayerItem). Registered once, not per render.
    document.addEventListener('mouseup', () => {
      document.querySelectorAll('.layer-item').forEach(el => { el.draggable = true; });
    });

    document.getElementById('layers-list').addEventListener('dragstart', e => {
      const item = e.target.closest('.layer-item');
      if (!item) return;
      dragId = item.dataset.id;
      item.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });

    document.getElementById('layers-list').addEventListener('dragover', e => {
      e.preventDefault();
      const item = e.target.closest('.layer-item');
      if (!item || item.dataset.id === dragId) return;
      const rect = item.getBoundingClientRect();

      // Dropping a (non-group) layer on the middle band of a group header moves it
      // inside that group; the top/bottom bands insert it as a sibling of the group.
      const draggedLayer = this._app.layers.getById(dragId);
      const targetLayer  = this._app.layers.getById(item.dataset.id);
      if (targetLayer?.isGroup && draggedLayer && !draggedLayer.isGroup) {
        const topQ = rect.top + rect.height * 0.25;
        const botQ = rect.top + rect.height * 0.75;
        item.classList.toggle('drag-over-top',    e.clientY < topQ);
        item.classList.toggle('drag-over-bottom',  e.clientY > botQ);
        item.classList.toggle('drag-over-inside',  e.clientY >= topQ && e.clientY <= botQ);
      } else {
        const mid = rect.top + rect.height / 2;
        item.classList.remove('drag-over-inside');
        item.classList.toggle('drag-over-top',    e.clientY < mid);
        item.classList.toggle('drag-over-bottom',  e.clientY >= mid);
      }
    });

    document.getElementById('layers-list').addEventListener('dragleave', e => {
      const item = e.target.closest('.layer-item');
      if (item) { item.classList.remove('drag-over-top','drag-over-bottom','drag-over-inside'); }
    });

    document.getElementById('layers-list').addEventListener('drop', e => {
      e.preventDefault();
      const target = e.target.closest('.layer-item');
      if (!target || !dragId || target.dataset.id === dragId) return;
      if (target.classList.contains('drag-over-inside')) {
        this._app.layers.moveIntoGroup(dragId, target.dataset.id);
      } else {
        const rect = target.getBoundingClientRect();
        const pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        this._app.layers.reorder(dragId, target.dataset.id, pos);
      }
      target.classList.remove('drag-over-top','drag-over-bottom','drag-over-inside');
      dragId = null;
    });

    document.getElementById('layers-list').addEventListener('dragend', () => {
      document.querySelectorAll('.layer-item').forEach(el => {
        el.classList.remove('dragging','drag-over-top','drag-over-bottom','drag-over-inside');
      });
      dragId = null;
    });
  }
}
