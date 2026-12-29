import { indexFor } from './SpatialIndex.js';
import { BrushCadence, DirtyPoints, sweepBrush } from './BrushStroke.js';
import { SelectionOverlay } from './SelectionOverlay.js';
/**
 * Tool system for Splatshot
 * Handles paint, erase, select, transform, zoom, color-pick
 */

import * as THREE from 'three';
import { pushUndo, showToast, rebuildPointsDisplay, createSplatData, openWallPanel, openBlueprintPanel, TYPE_COLORS, _bakeScaleNow } from './app.js';

export class ToolManager {
  constructor(app) {
    this._app       = app;
    this._tool      = 'orbit';
    this._brushR    = 0.15;    // world-space brush radius (paint/erase)
    this._circleR   = 50;      // pixel radius for circle select
    this._brushOp   = 0.5;    // brush opacity/strength
    this._brushHard = 0.8;    // hardness 0-1
    this._painting  = false;
    this.liveBrush = true;
    this._gesture = null;
    this._paintMode = 'color';
    this._selecting = false;
    this._selStart  = null;
    this._selRect   = { x:0, y:0, w:0, h:0 };
    this._raycaster = new THREE.Raycaster();
    this._mouse     = new THREE.Vector2();
    this._lastBrushWorld = null;
    this._overlayCtx = null;
    this._selectionOverlay = null;
    this._pivotSet     = false;    // true when user explicitly set a pivot point
    this._pickingPivot = false;    // true while in "pick pivot" mode
    this._snapPoint    = null;     // nearest splat world pos while picking
    this._snapScreenX  = 0;
    this._snapScreenY  = 0;
    this._lassoPoints  = [];       // screen-space {x,y} polygon vertices
    this._lassoActive  = false;    // true while building the lasso polygon
    this._lassoDragging = false;   // true while a freehand lasso stroke is being dragged
    this._wallDragging = false;    // true while drawing wall rectangle
    this._wallStart    = null;     // {x,y} screen start corner
    this._wallEnd      = null;     // {x,y} screen end corner (tracks mouse)
    this._wallSpacing  = 0.07;    // world-space distance between splat centers (slider shows ×10⁻³, default 70)
    this._cubeInited   = false;    // true once the cube-select gizmo has been placed for the first time

    this._splitAxisAngle = 0;              // degrees, rotated in 5° steps via mouse wheel before cutting
    this._splitAxisMouse = { x: 0, y: 0 }; // last cursor position, so a wheel tick can redraw the line immediately

    this._measurePoints = [];      // [Vector3, Vector3] world-space points picked (Measure tool)
    this._measureBalls  = [];      // THREE.Mesh sphere markers, one per picked point
    this._measureLine   = null;    // THREE.Line connecting the two picked points

    this._setupCanvas();
  }

  get tool() { return this._tool; }
  get brushing() { return !!this._gesture; }

  setLiveBrush(enabled) {
    this.liveBrush=enabled;
    const menu=document.getElementById('menu-live-brush');
    menu.textContent=(enabled?'✓ ':'')+'Live Brush Preview';
    menu.setAttribute('aria-checked',String(enabled));
    const toggle=document.getElementById('opt-live-brush');
    if(toggle) toggle.checked=enabled;
  }

  _setupCanvas() {
    const canvas  = this._app.canvas;
    const overlay = this._app.overlay;

    this._overlayCtx = overlay.getContext('2d');

    // Mouse events
    canvas.addEventListener('mousedown',  e => this._onDown(e));
    canvas.addEventListener('mousemove',  e => this._onMove(e));
    canvas.addEventListener('mouseup',    e => this._onUp(e));
    canvas.addEventListener('mouseleave', e => this._onUp(e));
    window.addEventListener('blur', () => this.endBrush(true));
    canvas.addEventListener('pointercancel', () => this.endBrush(true));
    canvas.addEventListener('touchcancel', () => this.endBrush(true));
    canvas.addEventListener('dblclick',   e => this._onDblClick(e));
    canvas.addEventListener('contextmenu', e => e.preventDefault());

    // Capture-phase pointerdown fires BEFORE OrbitControls' bubble-phase handler,
    // guaranteeing orbit is disabled before it can start tracking a drag.
    canvas.addEventListener('pointerdown', () => {
      if (this._tool !== 'orbit' && this._tool !== 'zoom' && this._tool !== 'transform' && this._tool !== 'select-cube' &&
          this._tool !== 'select-box' && this._tool !== 'select-circle' && this._tool !== 'select-lasso' &&
          this._tool !== 'select-lasso-free' && this._tool !== 'split-axis' && this._tool !== 'blueprint' &&
          this._tool !== 'measure' &&
          this._tool !== 'paint' && this._tool !== 'erase' && this._tool !== 'colorpick') {
        this._app.orbit.enabled = false;
      }
    }, { capture: true });

    // Touch events
    canvas.addEventListener('touchstart', e => { e.preventDefault(); this._onDown(this._touchEvt(e)); }, { passive: false });
    canvas.addEventListener('touchmove',  e => { e.preventDefault(); this._onMove(this._touchEvt(e)); }, { passive: false });
    canvas.addEventListener('touchend',   e => { e.preventDefault(); this._onUp(this._touchEvt(e)); },  { passive: false });

    // Scroll-to-zoom
    canvas.addEventListener('wheel', e => { e.preventDefault(); this._onWheel(e); }, { passive: false });
  }

  _touchEvt(e) {
    const t = e.touches[0] || e.changedTouches[0];
    return { clientX: t.clientX, clientY: t.clientY, button: 0, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey };
  }

  // Shift = add to selection, Ctrl = subtract, otherwise fall back to the New/Add/Subtract toggle buttons.
  _selMode(e) {
    if (e?.shiftKey) return 'add';
    if (e?.ctrlKey)  return 'sub';
    if (document.getElementById('opt-sel-add')?.classList.contains('active')) return 'add';
    if (document.getElementById('opt-sel-sub')?.classList.contains('active')) return 'sub';
    return 'new';
  }

  setTool(name) {
    this._app.transformCtrl.end(true);
    this._app.renderer.setDirty();
    if (this.brushing) this.endBrush();
    if (name === 'transform') this._app.transformCtrl.setMode('all');
    if (this._lassoActive) this.cancelLasso();
    // Fresh horizontal line each time the tool is (re)selected; wheel-rotated
    // angle otherwise persists across consecutive cuts within the same session.
    if (name === 'split-axis' && this._tool !== name) this._splitAxisAngle = 0;
    this._tool = name;
    document.querySelectorAll('.tool-btn[data-tool]').forEach(b => {
      b.classList.toggle('active', b.dataset.tool === name);
    });
    this._updateOptionsBar();
    this._updateCursor();
    const el = document.getElementById('sb-tool');
    if (el) el.textContent = { orbit:'Orbit', paint:'Brush', erase:'Eraser', transform:'Transform',
      colorpick:'Eyedropper', 'select-box':'Box Select', 'select-circle':'Circle Select',
      'select-lasso':'Lasso Select', 'select-lasso-free':'Freehand Lasso Select',
      'select-cube':'Cube Select', wall:'Splat Wall', 'split-axis':'Split by Axis', blueprint:'Blueprint',
      measure:'Measure & Scale', zoom:'Zoom' }[name] || name;

    // Picked points/balls are a one-shot calibration draft tied to this tool session —
    // leaving Measure without applying discards them, same as Blueprint's own drafts.
    if (name !== 'measure') this._clearMeasure();

    // The multi-gizmo manages its own pointer events.
    if (name !== 'transform') {
      if (this._pickingPivot) this._exitPickPivot();
      // Cube select also reserves LMB for its TC gizmo — restore defaults only for other tools
      if (name === 'select-box' || name === 'select-circle' || name === 'select-lasso' ||
          name === 'select-lasso-free' || name === 'split-axis' || name === 'measure' || name === 'blueprint' ||
          name === 'paint' || name === 'erase' || name === 'colorpick') {
        // LMB is reserved for the tool's own action (drag-select / brush / pick);
        // MMB-press orbits, RMB pans, wheel still zooms natively.
        this._app.orbit.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.PAN };
      } else if (name !== 'select-cube') {
        this._app.orbit.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
      }
    } else {
      const l = this._app.layers.getActive();
      if (l && this._app.layers.isLocked(l)) showToast('Layer is locked', 'error');
      this._app.orbit.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    }

    // Cube-select gizmo visibility. Position/rotation/scale are only ever set on
    // first creation (see below) or via the explicit "Reset Cube" option — switching
    // tools away and back must never move the cube, so the user's placement sticks.
    const cube   = this._app.cubeGizmo;
    const cubeTC = this._app.cubeTC;
    if (name === 'select-cube') {
      if (cube) {
        if (!this._cubeInited) {
          cube.position.copy(this._app.orbit.target);
          cube.quaternion.set(0, 0, 0, 1);
          cube.scale.set(1, 1, 1);
          this._cubeInited = true;
        }
        cube.visible = true;
      }
      if (cubeTC && cube) {
        cubeTC.enabled = true;
        cubeTC.attach(cube);
        cubeTC.setMode('translate');
        const obj = cubeTC.getHelper?.() ?? cubeTC;
        if (obj) obj.visible = true;
      }
      this._app.orbit.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
    } else {
      if (cube) cube.visible = false;
      if (cubeTC) {
        cubeTC.enabled = false;
        cubeTC.detach();
        const obj = cubeTC.getHelper?.() ?? cubeTC;
        if (obj) obj.visible = false;
      }
    }

    this._app.orbit.enabled = (name === 'orbit' || name === 'zoom' || name === 'transform' || name === 'select-cube' ||
      name === 'select-box' || name === 'select-circle' || name === 'select-lasso' || name === 'select-lasso-free' ||
      name === 'paint' || name === 'erase' || name === 'colorpick' || name === 'split-axis' || name === 'blueprint' ||
      name === 'measure');
    // Split by Axis reserves the wheel for rotating the split line — native
    // dolly-zoom would otherwise fight it on every scroll tick.
    this._app.orbit.enableZoom = (name !== 'split-axis');
    this._clearOverlay();
    this._app.transformCtrl.sync();

    if (name === 'blueprint') {
      this._app.blueprint?.enterTopDown();
      this._app.blueprint?.resumeFromActiveLayer();
      this._updateOptionsBar(); // resumeFromActiveLayer may have changed the loaded plan's workflow/mode
    } else {
      this._app.blueprint?.exitTopDown();
    }
  }

  setTransformMode(mode) {
    const tc = this._app.transformCtrl;
    if (!tc) return;
    tc.setMode(mode);
    this._updateOptionsBar();
  }

  adjustBrushSize(delta) {
    if (this._tool === 'select-circle') {
      this._circleR = Math.max(5, Math.min(300, this._circleR + delta));
    } else {
      this._brushR = Math.max(0.01, Math.min(2, this._brushR + delta * 0.01));
    }
    this._updateOptionsBar();
  }

  // ── Options bar ────────────────────────────────────────────
  _updateOptionsBar() {
    const bar = document.getElementById('tool-options-content');
    bar.innerHTML = '';

    const add = (html) => { bar.insertAdjacentHTML('beforeend', html); };

    if (['paint','erase','select-circle'].includes(this._tool)) {
      add(`<div class="topt-group">
        <label title="Show edits during strokes. Turn off to update on release.">
          <input type="checkbox" id="opt-live-brush" ${this.liveBrush?'checked':''}> Live preview
        </label>
      </div>`);
      document.getElementById('opt-live-brush').onchange=e=>this.setLiveBrush(e.target.checked);
    }

    switch (this._tool) {
      case 'paint':
      case 'erase': {
        add(`
          <div class="topt-group">
            <span class="topt-label">Size</span>
            <input type="range" class="topt-slider" id="opt-size" min="1" max="200" value="${Math.round(this._brushR*100)}">
            <input type="number" class="topt-num" id="opt-size-n" min="1" max="200" value="${Math.round(this._brushR*100)}">
          </div>
          <div class="topt-group">
            <span class="topt-label">Opacity</span>
            <input type="range" class="topt-slider" id="opt-op" min="1" max="100" value="${Math.round(this._brushOp*100)}">
            <input type="number" class="topt-num" id="opt-op-n" min="1" max="100" value="${Math.round(this._brushOp*100)}">
          </div>
          <div class="topt-group">
            <span class="topt-label">Hardness</span>
            <input type="range" class="topt-slider" id="opt-hard" min="1" max="100" value="${Math.round(this._brushHard*100)}">
            <input type="number" class="topt-num" id="opt-hard-n" min="1" max="100" value="${Math.round(this._brushHard*100)}">
          </div>
          ${this._tool==='paint' ? `
          <div class="topt-group">
            <span class="topt-label">Mode</span>
            <select class="topt-select" id="opt-mode">
              <option value="color">Color</option>
              <option value="black">Black</option>
              <option value="white">White</option>
            </select>
          </div>` : ''}
        `);
        const mode=document.getElementById('opt-mode');
        if(mode) {
          mode.value=this._paintMode;
          mode.onchange=()=>{this._paintMode=mode.value;};
        }
        this._wireSlider('opt-size',  'opt-size-n',  v => { this._brushR = v/100; });
        this._wireSlider('opt-op',    'opt-op-n',    v => { this._brushOp = v/100; });
        this._wireSlider('opt-hard',  'opt-hard-n',  v => { this._brushHard = v/100; });
        break;
      }
      case 'orbit':
      case 'transform': {
        const tc = this._app.transformCtrl;
        add(`
          <div class="topt-group">
            <button class="topt-btn ${tc.mode==='all'?'active':''}" id="opt-all" title="Show all handles at full brightness (T)">All</button>
            <button class="topt-btn ${tc.mode==='translate'?'active':''}" id="opt-move" title="Highlight the arrows and center dot">Move</button>
            <button class="topt-btn ${tc?.mode==='rotate'?'active':''}" id="opt-rot" title="Highlight the rotation rings">Rotate</button>
            <button class="topt-btn ${tc?.mode==='scale'?'active':''}" id="opt-scl" title="Local axis boxes · White diamond scales uniformly">Scale</button>
          </div>
          <div class="topt-group">
            <button class="topt-btn ${tc?.space==='world'?'active':''}" id="opt-world">World</button>
            <button class="topt-btn ${tc?.space==='local'?'active':''}" id="opt-local">Local</button>
          </div>
          <div class="topt-group">
            <button class="topt-btn ${this._pickingPivot?'active':''}" id="opt-pick-pivot">Pick Pivot</button>
            <button class="topt-btn" id="opt-reset-pivot">Reset Pivot</button>
            <label><input type="checkbox" id="opt-individual" ${this._app.individualPivots?'checked':''}> Individual pivots</label>
            <label><input type="checkbox" id="opt-hide-points" ${this._app.hidePointsMoving?'checked':''}> Hide points while dragging</label>
          </div>
          <div class="topt-group">
            <button class="topt-btn" id="opt-reset-xf">Reset Transform</button>
            <button class="topt-btn" id="opt-bake-xf">Bake Transform</button>
          </div>
        `);
        ['opt-all','opt-move','opt-rot','opt-scl'].forEach((id,i) => {
          document.getElementById(id)?.addEventListener('click', () => {
            const modes = ['all','translate','rotate','scale'];
            this.setTransformMode(modes[i]);
          });
        });
        document.getElementById('opt-world')?.addEventListener('click', () => { if(tc){tc.setSpace('world'); this._updateOptionsBar();} });
        document.getElementById('opt-local')?.addEventListener('click', () => { if(tc){tc.setSpace('local'); this._updateOptionsBar();} });
        document.getElementById('opt-individual')?.addEventListener('change', e => { this._app.individualPivots = e.target.checked; });
        document.getElementById('opt-hide-points')?.addEventListener('change', e => { this._app.hidePointsMoving = e.target.checked; });
        document.getElementById('opt-pick-pivot')?.addEventListener('click', () => { if (this._tool === 'orbit') this.setTool('transform'); this._togglePickPivot(); });
        document.getElementById('opt-reset-pivot')?.addEventListener('click', () => { this._clearPivot(); this._updateOptionsBar(); });
        document.getElementById('opt-reset-xf')?.addEventListener('click', () => this._resetTransform());
        document.getElementById('opt-bake-xf')?.addEventListener('click', () => this._bakeTransform());
        break;
      }
      case 'select-box':
      case 'select-circle':
      case 'select-lasso':
      case 'select-lasso-free': {
        add(`
          <div class="topt-group">
            <button class="topt-btn active" id="opt-sel-new">New</button>
            <button class="topt-btn" id="opt-sel-add">Add</button>
            <button class="topt-btn" id="opt-sel-sub">Subtract</button>
          </div>
          <div class="topt-group">
            <button class="topt-btn" id="opt-sel-invert">Invert</button>
            <button class="topt-btn" id="opt-sel-clear">Clear</button>
          </div>
          ${this._tool==='select-lasso'?`
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Click to place vertices · Click start point or double-click to close · Esc to cancel</span>
          </div>` : ''}
          ${this._tool==='select-lasso-free'?`
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Drag to draw freehand · Click start point or double-click to close · Esc to cancel</span>
          </div>` : ''}
          ${this._tool==='select-circle'?`
          <div class="topt-group">
            <span class="topt-label">Radius (px)</span>
            <input type="range" class="topt-slider" id="opt-sr" min="5" max="300" value="${Math.round(this._circleR)}">
            <input type="number" class="topt-num" id="opt-sr-n" min="5" max="300" value="${Math.round(this._circleR)}">
          </div>` : ''}
        `);
        // Wire mode toggle buttons
        ['opt-sel-new','opt-sel-add','opt-sel-sub'].forEach(id => {
          document.getElementById(id)?.addEventListener('click', () => {
            ['opt-sel-new','opt-sel-add','opt-sel-sub'].forEach(mid =>
              document.getElementById(mid)?.classList.remove('active'));
            document.getElementById(id)?.classList.add('active');
          });
        });
        document.getElementById('opt-sel-invert')?.addEventListener('click', () => this._invertSelection());
        document.getElementById('opt-sel-clear')?.addEventListener('click', () => this.deselect());
        if (this._tool==='select-circle')
          this._wireSlider('opt-sr', 'opt-sr-n', v => { this._circleR = v; });
        break;
      }
      case 'select-cube': {
        const tc = this._app.cubeTC;
        add(`
          <div class="topt-group">
            <button class="topt-btn ${tc?.mode==='translate'?'active':''}" id="opt-cube-move">Move</button>
            <button class="topt-btn ${tc?.mode==='rotate'?'active':''}" id="opt-cube-rot">Rotate</button>
            <button class="topt-btn ${tc?.mode==='scale'?'active':''}" id="opt-cube-scale">Scale</button>
          </div>
          <div class="topt-group">
            <span class="topt-label">Test</span>
            <button class="topt-btn active" id="opt-cube-center">Center</button>
            <button class="topt-btn" id="opt-cube-bounds">Bounds</button>
          </div>
          <div class="topt-group">
            <button class="topt-btn" id="opt-cube-inside">Select Inside</button>
            <button class="topt-btn" id="opt-cube-outside">Select Outside</button>
          </div>
          <div class="topt-group">
            <button class="topt-btn" id="opt-cube-invert">Invert</button>
            <button class="topt-btn" id="opt-cube-clear">Clear</button>
          </div>
          <div class="topt-group">
            <button class="topt-btn" id="opt-cube-reset">Reset Cube</button>
          </div>
        `);
        ['opt-cube-move','opt-cube-rot','opt-cube-scale'].forEach((id, i) => {
          document.getElementById(id)?.addEventListener('click', () => {
            const modes = ['translate', 'rotate', 'scale'];
            if (tc) { tc.setMode(modes[i]); this._updateOptionsBar(); }
          });
        });
        ['opt-cube-center','opt-cube-bounds'].forEach(id => {
          document.getElementById(id)?.addEventListener('click', () => {
            document.getElementById('opt-cube-center')?.classList.remove('active');
            document.getElementById('opt-cube-bounds')?.classList.remove('active');
            document.getElementById(id)?.classList.add('active');
          });
        });
        document.getElementById('opt-cube-inside')?.addEventListener('click', () => {
          const bounds = document.getElementById('opt-cube-bounds')?.classList.contains('active');
          this._applyCubeSelection(true, bounds);
        });
        document.getElementById('opt-cube-outside')?.addEventListener('click', () => {
          const bounds = document.getElementById('opt-cube-bounds')?.classList.contains('active');
          this._applyCubeSelection(false, bounds);
        });
        document.getElementById('opt-cube-invert')?.addEventListener('click', () => this._invertSelection());
        document.getElementById('opt-cube-clear')?.addEventListener('click', () => this.deselect());
        document.getElementById('opt-cube-reset')?.addEventListener('click', () => this._resetCubeGizmo());
        break;
      }
      case 'wall': {
        const spacingVal = Math.round(this._wallSpacing * 1000);
        add(`
          <div class="topt-group">
            <span class="topt-label">Spacing</span>
            <input type="range" class="topt-slider" id="opt-wall-sp" min="1" max="200" value="${spacingVal}">
            <input type="number" class="topt-num" id="opt-wall-sp-n" min="1" max="200" value="${spacingVal}">
            <span class="topt-label" style="margin-left:2px">×10⁻³</span>
          </div>
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Uses foreground color · Click &amp; drag to place</span>
          </div>
        `);
        this._wireSlider('opt-wall-sp', 'opt-wall-sp-n', v => { this._wallSpacing = v / 1000; });
        break;
      }
      case 'split-axis': {
        add(`
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Move cursor to position the split line · Scroll to rotate (5° steps) · Click to split into _upper / _down layers</span>
          </div>
          <div class="topt-group">
            <span class="topt-label">Angle</span>
            <span class="topt-label" style="min-width:34px;text-align:right">${this._splitAxisAngle}°</span>
          </div>
        `);
        break;
      }
      case 'measure': {
        const n = this._measurePoints.length;
        const dist = this._measuredDistance();
        add(`
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">${
              n === 0 ? 'Click a splat on the active layer to set Point 1' :
              n === 1 ? 'Click another splat to set Point 2' :
              'Both points set — enter the real-world distance and apply'
            }</span>
          </div>
          ${n === 2 ? `
          <div class="topt-group">
            <span class="topt-label">Measured</span>
            <span class="topt-label">${dist.toFixed(4)} m</span>
          </div>
          <div class="topt-group">
            <span class="topt-label">Target m</span>
            <input type="number" class="topt-num" id="opt-measure-target" min="0.0001" step="0.01" value="${dist.toFixed(4)}">
          </div>
          <div class="topt-group">
            <button class="topt-btn" id="opt-measure-apply">Apply Scale</button>
            <button class="topt-btn" id="opt-measure-clear">Clear</button>
          </div>` : n > 0 ? `
          <div class="topt-group">
            <button class="topt-btn" id="opt-measure-clear">Clear</button>
          </div>` : ''}
        `);
        document.getElementById('opt-measure-apply')?.addEventListener('click', () => {
          const v = parseFloat(document.getElementById('opt-measure-target').value);
          if (Number.isFinite(v) && v > 0) this._applyMeasureScale(v);
          else showToast('Enter a positive target distance', 'error');
        });
        document.getElementById('opt-measure-clear')?.addEventListener('click', () => { this._clearMeasure(); this._updateOptionsBar(); });
        break;
      }
      case 'blueprint': {
        const bp = this._app.blueprint;
        const hex = c => '#' + c.toString(16).padStart(6, '0');
        const selSeg = bp.mode === 'tag' ? bp.getSelectedSegment() : null;
        const cornerSel = bp.mode === 'edit' ? bp.getSelectedCornerVertex() : null;
        const editDeleteLabel = bp.mode === 'edit' ? (bp._selectedVertex ? 'Delete Vertex' : bp._selectedEdge ? 'Delete Edge' : null) : null;
        const modeContent = bp.mode === 'tag' ? `
          ${bp.selectedSegments.length > 1 ? `
          <div class="topt-group">
            <span class="topt-label">${bp.selectedSegments.length} selected</span>
          </div>` : ''}
          <div class="topt-group">
            <button class="topt-btn ${bp.tagWholeLoop?'active':''}" id="opt-bp-whole-loop" title="Apply the next category to every segment of the selected line(s)">Whole Loop</button>
          </div>
          <div class="topt-group">
            <button class="topt-btn" id="opt-bp-tag-wall"     style="border-bottom:2px solid ${hex(TYPE_COLORS.walls)}">Wall</button>
            <button class="topt-btn" id="opt-bp-tag-window"   style="border-bottom:2px solid ${hex(TYPE_COLORS.glasses)}">Window</button>
            <button class="topt-btn" id="opt-bp-tag-obstacle" style="border-bottom:2px solid ${hex(TYPE_COLORS.obstacles)}">Obstacle</button>
            <button class="topt-btn" id="opt-bp-tag-door"     style="border-bottom:2px solid ${hex(TYPE_COLORS.lines)}">Door</button>
          </div>
          ${(() => {
            const wallSegs = bp.selectedSegments
              .map(({ line, segIdx }) => line.segments[segIdx])
              .filter(s => s.tag === 'wall');
            if (!wallSegs.length) return '';
            const allOpen = wallSegs.every(s => s.open);
            return `
          <div class="topt-group">
            <button class="topt-btn ${allOpen?'active':''}" id="opt-bp-tag-open" title="No geometry here, but still counts as a wall for corners, floor closure and loop shape — useful for stair openings, obstacle gaps or doorless exits">Open</button>
          </div>`;
          })()}
          ${selSeg?.tag === 'door' ? `
          <div class="topt-group">
            <span class="topt-label">Door</span>
            <button class="topt-btn ${(selSeg.doorType||'simple')==='simple'?'active':''}" id="opt-bp-door-simple">Simple</button>
            <button class="topt-btn ${selSeg.doorType==='double'?'active':''}" id="opt-bp-door-double">Double</button>
          </div>
          <div class="topt-group" ${selSeg.doorType==='double'?'style="display:none"':''}>
            <span class="topt-label">Hinge</span>
            <button class="topt-btn ${(selSeg.doorHinge||'start')==='start'?'active':''}" id="opt-bp-door-hinge-start">Start</button>
            <button class="topt-btn ${selSeg.doorHinge==='end'?'active':''}" id="opt-bp-door-hinge-end">End</button>
          </div>
          <div class="topt-group">
            <span class="topt-label">Swing</span>
            <button class="topt-btn ${(selSeg.doorSwing||'inside')==='inside'?'active':''}" id="opt-bp-door-swing-in">Inside</button>
            <button class="topt-btn ${selSeg.doorSwing==='outside'?'active':''}" id="opt-bp-door-swing-out">Outside</button>
          </div>` : ''}
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Click a segment, then a category · Shift+click to add/remove more segments · Whole Loop applies it to every selected line</span>
          </div>` : bp.mode === 'cut' ? `
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Click anywhere along a line to split it into two segments there</span>
          </div>` : bp.mode === 'edit' ? `
          ${cornerSel ? `
          <div class="topt-group">
            <span class="topt-label">Corner</span>
            <button class="topt-btn ${cornerSel.align==='normal'?'active':''}" id="opt-bp-corner-normal" title="Closes normally (default)">Normal</button>
            <button class="topt-btn ${cornerSel.align==='x'?'active':''}"  id="opt-bp-corner-x">Align X</button>
            <button class="topt-btn ${cornerSel.align==='-x'?'active':''}" id="opt-bp-corner-nx">Align -X</button>
            <button class="topt-btn ${cornerSel.align==='z'?'active':''}"  id="opt-bp-corner-z">Align Z</button>
            <button class="topt-btn ${cornerSel.align==='-z'?'active':''}" id="opt-bp-corner-nz">Align -Z</button>
          </div>
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">This is a wall/window/door/opening corner — pick how it squares off when solidified, instead of closing normally. Re-solidifies immediately.</span>
          </div>` : ''}
          ${editDeleteLabel ? `
          <div class="topt-group">
            <button class="topt-btn" id="opt-bp-delete-vertex-edge" title="Delete the selected ${bp._selectedVertex ? 'vertex' : 'edge'} (Del)" style="color:#ff6b6b">${editDeleteLabel}</button>
          </div>` : ''}
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Drag a vertex to move it, or drag an edge to move both its endpoints together${editDeleteLabel ? ' · Delete removes the selected one' : ''}</span>
          </div>` : bp.mode === 'bevel' ? `
          <div class="topt-group">
            <span class="topt-label">Bevel mm</span>
            <input type="range" class="topt-slider" id="opt-bevel-size" min="10" max="1000" value="${Math.round(bp.bevelSize*1000)}">
            <input type="number" class="topt-num" id="opt-bevel-size-n" min="10" max="1000" value="${Math.round(bp.bevelSize*1000)}">
          </div>
          <div class="topt-group">
            <span class="topt-label" title="Number of straight sub-edges across the corner — 1 is a flat chamfer cut, higher rounds it into a facetted fillet">Segments</span>
            <input type="number" class="topt-num" id="opt-bevel-segs" min="1" max="24" value="${bp.bevelSegments}">
          </div>
          <div class="topt-group">
            <button class="topt-btn" id="opt-bevel-apply" ${!bp._bevelSelection.length?'disabled':''}>Apply Bevel${bp._bevelSelection.length?` (${bp._bevelSelection.length})`:''}</button>
            <button class="topt-btn" id="opt-bevel-cancel" ${!bp._bevelSelection.length?'disabled':''}>Cancel</button>
          </div>
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Click vertices to select (click again to deselect) · adjust the size and segments · Apply chamfers/rounds all selected at once</span>
          </div>` : bp.mode === 'stairs' ? (bp._stairDraft ? `
          <div class="topt-group">
            <span class="topt-label">Steps</span>
            <input type="number" class="topt-num" id="opt-stair-steps" min="1" max="100" value="${bp.stairSteps}">
          </div>
          <div class="topt-group">
            <span class="topt-label">Axis</span>
            <button class="topt-btn ${bp.stairAxis==='x'?'active':''}" id="opt-stair-axis-x">X</button>
            <button class="topt-btn ${bp.stairAxis==='z'?'active':''}" id="opt-stair-axis-z">Z</button>
          </div>
          <div class="topt-group">
            <button class="topt-btn" id="opt-stair-accept">Accept Stairs</button>
            <button class="topt-btn" id="opt-stair-cancel">Cancel</button>
          </div>
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Adjust steps/axis, then Accept — the perimeter becomes a line that skips floor generation</span>
          </div>` : `
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Click to draw the stair's perimeter (same as Draw) · Close Loop when done</span>
          </div>`) : bp.workflow === 'collision' ? `
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Draw the walkable floor as a closed loop, then any holes as additional closed loops · Close Loop closes each one · Solidify auto-generates walls around every loop</span>
          </div>` : `
          <div class="topt-group">
            <span class="topt-label" style="color:var(--text-dim);font-size:10px">Click to place points · Hold Shift to snap · Click near start (or Close Loop) to close · Smart Snap joins nearby points and squares off corners</span>
          </div>`;
        add(`
          <div class="topt-group">
            <button class="topt-btn ${bp.workflow==='blueprint'?'active':''}" id="opt-bp-wf-blueprint" title="Draw &amp; tag walls, windows, obstacles and doors">Blueprint</button>
            <button class="topt-btn ${bp.workflow==='collision'?'active':''}" id="opt-bp-wf-collision" title="Draw the walkable floor and its holes — walls are generated automatically around every loop">Collision</button>
          </div>
          <div class="topt-group">
            <button class="topt-btn ${bp.mode==='draw'?'active':''}" id="opt-bp-draw">Draw</button>
            <button class="topt-btn ${bp.mode==='edit'?'active':''}" id="opt-bp-edit" title="Drag existing vertices or edges to reposition them">Edit</button>
            <button class="topt-btn ${bp.mode==='bevel'?'active':''}" id="opt-bp-bevel" title="Click a vertex to chamfer/bevel its corner">Bevel</button>
            <button class="topt-btn ${bp.mode==='cut'?'active':''}" id="opt-bp-cut">Cut</button>
            ${bp.workflow === 'blueprint' ? `<button class="topt-btn ${bp.mode==='stairs'?'active':''}" id="opt-bp-stairs" title="Draw a stair perimeter and generate its step divisions">Stairs</button>` : ''}
            ${bp.workflow === 'blueprint' ? `<button class="topt-btn ${bp.mode==='tag'?'active':''}" id="opt-bp-tag">Tag</button>` : ''}
          </div>
          <div class="topt-group">
            <button class="topt-btn" id="opt-bp-new-plan" title="Start a new, independent plan as its own layer">+ New Plan</button>
          </div>
          <div class="topt-group">
            <button class="topt-btn ${bp.smartSnap?'active':''}" id="opt-bp-smart" title="Join onto nearby points; snap corners to a perfect 90° off the previous segment">Smart Snap</button>
            <button class="topt-btn" id="opt-bp-close">Close Loop</button>
            <button class="topt-btn" id="opt-bp-join" title="Weld any points that are on top of each other and close loops that end up meeting">Join Vertices</button>
            <button class="topt-btn" id="opt-bp-new">New Line</button>
            <button class="topt-btn" id="opt-bp-clear">Clear</button>
          </div>
          ${modeContent}
          <div class="topt-group">
            <button class="topt-btn" id="opt-bp-generate">Solidify / Generate…</button>
          </div>
        `);
        document.getElementById('opt-bp-wf-blueprint')?.addEventListener('click', () => { bp.setWorkflow('blueprint'); this._updateOptionsBar(); });
        document.getElementById('opt-bp-wf-collision')?.addEventListener('click', () => { bp.setWorkflow('collision'); this._updateOptionsBar(); });
        // Switching modes clears any Edit-mode drag/hover state, the pending Bevel-mode
        // selection, and the Tag-mode selection so nothing highlighted (or queued) in
        // one mode lingers stale into another — leaving Bevel mode without hitting
        // Apply is an implicit Cancel. Same for a pending Stairs draft, but only when
        // actually LEAVING Stairs mode — re-clicking the Stairs tab while already on
        // it must never wipe out a perimeter that's mid-configuration.
        const setBpMode = (m) => {
          if (bp.mode === 'stairs' && m !== 'stairs') bp._stairDraft = null;
          bp.mode = m;
          bp._dragVertex = null; bp._dragEdge = null; bp._hoverVertex = null; bp._hoverEdge = null;
          bp._selectedVertex = null;
          bp._selectedEdge = null;
          bp._bevelSelection = [];
          bp._rebuildHelper();
          this._updateOptionsBar();
        };
        document.getElementById('opt-bp-draw')?.addEventListener('click',  () => setBpMode('draw'));
        document.getElementById('opt-bp-edit')?.addEventListener('click',  () => setBpMode('edit'));
        document.getElementById('opt-bp-bevel')?.addEventListener('click', () => setBpMode('bevel'));
        document.getElementById('opt-bp-cut')?.addEventListener('click',   () => setBpMode('cut'));
        document.getElementById('opt-bp-stairs')?.addEventListener('click', () => setBpMode('stairs'));
        document.getElementById('opt-bp-tag')?.addEventListener('click',   () => setBpMode('tag'));
        // Re-renders the live 3D preview on every drag tick without rebuilding the
        // whole options bar (the Apply-count label doesn't depend on the size value).
        this._wireSlider('opt-bevel-size', 'opt-bevel-size-n', v => { bp.bevelSize = v / 1000; bp._rebuildHelper(); });
        document.getElementById('opt-bevel-segs')?.addEventListener('input', e => {
          const v = parseInt(e.target.value, 10);
          if (Number.isFinite(v) && v > 0) bp.bevelSegments = v;
          bp._rebuildHelper();
        });
        document.getElementById('opt-bevel-apply')?.addEventListener('click',  () => { bp.applyBevelSelection(); this._updateOptionsBar(); });
        document.getElementById('opt-bevel-cancel')?.addEventListener('click', () => { bp.cancelBevelSelection(); this._updateOptionsBar(); });
        document.getElementById('opt-bp-new-plan')?.addEventListener('click', () => { bp.newPlan(); this._updateOptionsBar(); });
        document.getElementById('opt-bp-smart')?.addEventListener('click', () => { bp.smartSnap = !bp.smartSnap; this._updateOptionsBar(); });
        // Refreshes the options bar too: in Stairs mode this is what swaps the
        // drawing instructions over to the Steps/Axis/Accept controls once the
        // perimeter closes (canvas-click auto-close gets the same refresh below).
        document.getElementById('opt-bp-close')?.addEventListener('click', () => { bp.closeLoop(); this._updateOptionsBar(); });
        document.getElementById('opt-bp-join')?.addEventListener('click',  () => { bp.weldNearbyVertices(); this._updateOptionsBar(); });
        document.getElementById('opt-bp-new')?.addEventListener('click',   () => bp.finishLine());
        document.getElementById('opt-bp-clear')?.addEventListener('click', () => { bp.clear(); this._updateOptionsBar(); });
        document.getElementById('opt-stair-steps')?.addEventListener('input', e => {
          const v = parseInt(e.target.value, 10);
          if (Number.isFinite(v) && v > 0) bp.stairSteps = v;
          bp._rebuildHelper();
        });
        document.getElementById('opt-stair-axis-x')?.addEventListener('click', () => { bp.stairAxis = 'x'; bp._rebuildHelper(); this._updateOptionsBar(); });
        document.getElementById('opt-stair-axis-z')?.addEventListener('click', () => { bp.stairAxis = 'z'; bp._rebuildHelper(); this._updateOptionsBar(); });
        document.getElementById('opt-stair-accept')?.addEventListener('click', () => { bp.acceptStairDraft(); this._updateOptionsBar(); });
        document.getElementById('opt-stair-cancel')?.addEventListener('click', () => { bp.cancelStairDraft(); this._updateOptionsBar(); });
        document.getElementById('opt-bp-generate')?.addEventListener('click', () => {
          // Without this guard the panel still opens on an empty draft (e.g. right
          // after + New Plan, before drawing anything) with no vert count shown, and
          // Apply silently no-ops — confusing, and leaves a permanently empty layer.
          if (!bp.lines.length) { showToast('Draw at least one line before generating', 'error'); return; }
          openBlueprintPanel();
        });
        document.getElementById('opt-bp-whole-loop')?.addEventListener('click', () => {
          bp.tagWholeLoop = !bp.tagWholeLoop;
          bp._rebuildHelper();
          this._updateOptionsBar();
        });
        ['wall', 'window', 'obstacle', 'door'].forEach(tag => {
          document.getElementById(`opt-bp-tag-${tag}`)?.addEventListener('click', () => { bp.setSegmentTag(tag); this._updateOptionsBar(); });
        });
        document.getElementById('opt-bp-tag-open')?.addEventListener('click', () => {
          const wallSegs = bp.selectedSegments.map(({line,segIdx}) => line.segments[segIdx]).filter(s => s.tag === 'wall');
          const allOpen = wallSegs.length && wallSegs.every(s => s.open);
          bp.setSegmentOpen(!allOpen);
          this._updateOptionsBar();
        });
        document.getElementById('opt-bp-door-simple')?.addEventListener('click', () => { bp.setDoorType('simple'); this._updateOptionsBar(); });
        document.getElementById('opt-bp-door-double')?.addEventListener('click', () => { bp.setDoorType('double'); this._updateOptionsBar(); });
        document.getElementById('opt-bp-door-hinge-start')?.addEventListener('click', () => { bp.setDoorHinge('start'); this._updateOptionsBar(); });
        document.getElementById('opt-bp-door-hinge-end')?.addEventListener('click',   () => { bp.setDoorHinge('end');   this._updateOptionsBar(); });
        document.getElementById('opt-bp-door-swing-in')?.addEventListener('click',    () => { bp.setDoorSwing('inside');  this._updateOptionsBar(); });
        document.getElementById('opt-bp-door-swing-out')?.addEventListener('click',   () => { bp.setDoorSwing('outside'); this._updateOptionsBar(); });
        document.getElementById('opt-bp-corner-normal')?.addEventListener('click', () => { bp.setSelectedCornerAlign('normal'); this._updateOptionsBar(); });
        document.getElementById('opt-bp-corner-x')?.addEventListener('click',      () => { bp.setSelectedCornerAlign('x');      this._updateOptionsBar(); });
        document.getElementById('opt-bp-corner-nx')?.addEventListener('click',     () => { bp.setSelectedCornerAlign('-x');     this._updateOptionsBar(); });
        document.getElementById('opt-bp-corner-z')?.addEventListener('click',      () => { bp.setSelectedCornerAlign('z');      this._updateOptionsBar(); });
        document.getElementById('opt-bp-corner-nz')?.addEventListener('click',     () => { bp.setSelectedCornerAlign('-z');     this._updateOptionsBar(); });
        document.getElementById('opt-bp-delete-vertex-edge')?.addEventListener('click', () => {
          if (bp._selectedVertex) bp.deleteSelectedVertex();
          else if (bp._selectedEdge) bp.deleteSelectedEdge();
          this._updateOptionsBar();
        });
        break;
      }
    }
  }

  _wireSlider(sliderId, numId, onChange) {
    const sl = document.getElementById(sliderId);
    const nb = document.getElementById(numId);
    if (!sl || !nb) return;
    sl.addEventListener('input', () => { nb.value = sl.value; onChange(parseFloat(sl.value)); });
    nb.addEventListener('input', () => {
      if(!Number.isFinite(nb.valueAsNumber)) return;
      sl.value=nb.value;
      onChange(Number(sl.value));
    });
    nb.addEventListener('change',()=>{nb.value=sl.value;});
  }

  _updateCursor() {
    const canvas = this._app.canvas;
    const cursors = { orbit:'grab', paint:'crosshair', erase:'crosshair',
      transform:'default', colorpick:'crosshair', 'select-box':'crosshair',
      'select-circle':'crosshair', 'select-lasso':'crosshair', 'select-lasso-free':'crosshair',
      'select-cube':'default', wall:'crosshair', 'split-axis':'crosshair', blueprint:'crosshair',
      measure:'crosshair', zoom:'zoom-in' };
    canvas.style.cursor = cursors[this._tool] || 'default';
  }

  // ── Mouse handlers ─────────────────────────────────────────
  _onDown(e) {
    if (this._app.undo?._busy || this.brushing) return;
    const [mx, my] = this._getXY(e);
    this._mouse.set(...this._toNDC(mx, my));

    switch (this._tool) {
      case 'paint':
      case 'erase':
        if (e.button !== 0) return; // LMB only — MMB rotates, RMB pans
        if (!this._canPaintActive()) return;
        this._startBrush(mx,my,e);
        break;

      case 'select-box':
        if (e.button !== 0) return; // LMB only — RMB/MMB are reserved for camera controls
        this._selecting = true;
        this._selStart = { x: mx, y: my };
        break;

      case 'select-circle': {
        if (e.button !== 0) return; // LMB only — RMB/MMB are reserved for camera controls
        if (!this._app.layers.getActive()?.data) return;
        this._startBrush(mx,my,e);
        break;
      }

      case 'transform': {
        if (!this._pickingPivot) break; // let TC handle the click normally
        if (this._snapPoint) this._setPivot(this._snapPoint.clone());
        // Always exit pick mode after a click (whether a splat was found or not)
        this._exitPickPivot();
        break;
      }

      case 'select-lasso':
      case 'select-lasso-free': {
        if (e.button !== 0) return; // LMB only — RMB/MMB are reserved for camera controls
        // Check if clicking near the first vertex to close (needs ≥3 vertices)
        if (this._lassoActive && this._lassoPoints.length >= 3) {
          const fp = this._lassoPoints[0];
          if ((mx - fp.x) ** 2 + (my - fp.y) ** 2 < 12 * 12) {
            this._applyLassoSelection(e);
            return;
          }
        }
        if (!this._lassoActive) { this._lassoActive = true; this._lassoPoints = []; }
        this._lassoPoints.push({ x: mx, y: my });
        if (this._tool === 'select-lasso-free') this._lassoDragging = true;
        break;
      }

      case 'colorpick':
        if (e.button !== 0) return; // LMB only — MMB rotates, RMB pans
        this._pickColor(mx, my);
        break;

      case 'split-axis':
        if (e.button !== 0) return; // LMB only — MMB rotates, RMB pans
        this._splitByAxisAt(mx, my);
        break;

      case 'blueprint':
        this._app.blueprint?.onDown(mx, my, e);
        // Bevel mode's Apply/Cancel buttons and its selected-count label depend on
        // _bevelSelection, which this click may have just changed; Stairs mode's
        // Steps/Axis/Accept controls only appear once closing the loop (via
        // click-near-start) creates a draft, so it needs the same refresh. Tag
        // mode's own selected-count label and door sub-controls (which hide once
        // more than one segment is selected) depend on selectedSegments the same way.
        // Edit mode's corner-align buttons depend on which vertex (if any) was just
        // picked — only shown for a wall/window boundary corner.
        if (this._app.blueprint?.mode === 'bevel' || this._app.blueprint?.mode === 'stairs' ||
            this._app.blueprint?.mode === 'tag' || this._app.blueprint?.mode === 'edit') this._updateOptionsBar();
        break;

      case 'measure':
        if (e.button !== 0) return; // LMB only — MMB rotates, RMB pans
        this._pickMeasurePoint(mx, my);
        break;

      case 'wall':
        this._wallDragging = true;
        this._wallStart    = { x: mx, y: my };
        this._wallEnd      = { x: mx, y: my };
        this._app.orbit.enabled = false;
        break;

      case 'zoom':
        if (e.button === 2) this._app.orbit.enabled = false;
        break;
    }
  }

  _onMove(e) {
    const [mx, my] = this._getXY(e);
    this._mouse.set(...this._toNDC(mx, my));
    this._splitAxisMouse.x = mx;
    this._splitAxisMouse.y = my;

    // Snap detection — active while in "pick pivot" mode, or always for Measure
    // (restricted to the active layer, so both calibration points always come off it).
    if (this._tool === 'transform' && this._pickingPivot) {
      this._snapPoint = this._findNearestSplat(mx, my);
    } else if (this._tool === 'measure') {
      if (this._app.isOrtho) {
        // Depth is visually ambiguous in an orthographic view, so nearest-splat
        // snapping can silently land on a splat behind/in front of the intended
        // one — skip it and place the point directly on a screen-facing plane
        // instead (the orbit target's depth for the first point, the first
        // point's own plane for the second, so both points always stay coplanar).
        const planePoint = this._measurePoints.length ? this._measurePoints[0] : this._app.orbit.target;
        this._snapPoint = this._planePointAt(mx, my, planePoint);
        this._snapScreenX = mx;
        this._snapScreenY = my;
      } else {
        const l = this._app.layers.getActive();
        this._snapPoint = l?.data?.numSplats ? this._findNearestSplat(mx, my, [l]) : null;
      }
    } else {
      this._snapPoint = null;
    }

    this._updateBrushOverlay(mx, my);

    switch (this._tool) {
      case 'paint':
      case 'erase':
        if (this._painting) this._continueBrush(mx,my,e);
        break;

      case 'wall':
        if (this._wallDragging && this._wallStart) {
          this._wallEnd = { x: mx, y: my };
          this._drawWallOverlay();
        }
        break;

      case 'select-box':
        if (this._selecting && this._selStart) {
          this._selRect = { x: this._selStart.x, y: this._selStart.y,
            w: mx - this._selStart.x, h: my - this._selStart.y };
          this._drawSelRect();
        }
        break;

      case 'select-circle':
        if (this._selecting) this._continueBrush(mx,my,e);
        break;

      case 'select-lasso-free':
        if (this._lassoDragging && this._lassoActive && this._lassoPoints.length) {
          const last = this._lassoPoints[this._lassoPoints.length - 1];
          const dx = mx - last.x, dy = my - last.y;
          if (dx * dx + dy * dy >= 16) this._lassoPoints.push({ x: mx, y: my }); // ~4px min spacing
        }
        break;

      case 'blueprint':
        this._app.blueprint?.onMove(mx, my, e);
        break;
    }
  }

  _onUp(e) {
    // Lasso is click-based — preserve polygon state between clicks
    if (this._tool === 'select-lasso' || this._tool === 'select-lasso-free') {
      this._lassoDragging = false;
      return;
    }

    if (this._tool === 'blueprint') this._app.blueprint?.onUp();

    if (this.brushing) {
      if(e.type==='mouseup' && e.button!==0) return;
      if(e.type!=='mouseleave') {
        const [mx,my]=this._getXY(e);
        this._continueBrush(mx,my,e);
      }
      this.endBrush();
    }
    this._selecting = false;

    // A click without a rectangle makes no edit and must preserve redo.
    if (this._tool === 'select-box' && this._selStart && this._selRect.w && this._selRect.h && this._app.layers.getActive()?.data) {
      this._app.undo.push('Select', 'selection');
      this._applyBoxSelection(e);
    }
    // Wall: generate on drag-end
    if (this._tool === 'wall' && this._wallDragging && this._wallStart && this._wallEnd) {
      const dx = this._wallEnd.x - this._wallStart.x;
      const dy = this._wallEnd.y - this._wallStart.y;
      if (Math.sqrt(dx*dx + dy*dy) > 5) {
        this._buildWall(this._wallStart.x, this._wallStart.y, this._wallEnd.x, this._wallEnd.y);
      }
      this._wallDragging = false;
      this._wallStart    = null;
      this._wallEnd      = null;
    }

    this._selStart = null;
    this._selRect  = { x:0, y:0, w:0, h:0 };
    this._clearOverlay();

    // Re-enable orbit after the action ends. Box/Circle select keep LEFT mapped to
    // null (see setTool), so this doesn't let LMB drags orbit the camera.
    this._app.orbit.enabled = true;
  }

  _onDblClick(e) {
    if (this._tool === 'blueprint') { this._app.blueprint?.finishLine(); return; }
    if (this._tool !== 'select-lasso' && this._tool !== 'select-lasso-free') return;
    if (!this._lassoActive) return;
    e.preventDefault();
    if (this._lassoPoints.length >= 3) this._applyLassoSelection(e);
    else this.cancelLasso();
  }

  _onWheel(e) {
    if (this._tool === 'zoom') {
      const factor = e.deltaY > 0 ? 1.1 : 0.9;
      this._activeCamera.position.multiplyScalar(factor);
      this._app.orbit.update();
    } else if (this._tool === 'split-axis') {
      this._splitAxisAngle = (this._splitAxisAngle + (e.deltaY > 0 ? 5 : -5) + 360) % 360;
      this._updateBrushOverlay(this._splitAxisMouse.x, this._splitAxisMouse.y);
      this._updateOptionsBar();
    }
  }

  // ── Brush paint / erase ────────────────────────────────────
  _canPaintActive() {
    const l = this._app.layers.getActive();
    if (!l?.data?.numSplats || !l.mesh || !this._app.layers.isVisible(l)) { showToast('No paintable layer active', 'error'); return false; }
    if (this._app.layers.isLocked(l)) { showToast('Layer is locked', 'error'); return false; }
    return true;
  }

  _startBrush(mx,my,e) {
    const {layers,undo}=this._app, layer=layers.getActive();
    const circle=this._tool==='select-circle';
    this._selecting=circle;
    this._painting=!circle;
    const g=this._gesture={
      layer, circle, pending:new DirtyPoints(layer.data.numSplats),
      cadence:new BrushCadence(), previous:null, clear:false,
      displayed:false, retry:false,
    };
    if(circle) {
      g.before=undo._capture('selection');
      g.original=g.before.layers.find(l=>l.id===layer.id).data.selection;
      g.clear=this._selMode(e)==='new';
      if(g.clear) layer.data.selection.fill(0);
    } else {
      g.stroke=undo.beginStroke(layer,this._tool==='erase');
    }
    this._continueBrush(mx,my,e);
  }

  _continueBrush(mx,my,e) {
    const g=this._gesture;
    if(!g || g.layer!==this._app.layers.getActive()) return;
    if(g.x===mx && g.y===my) return;
    if(g.circle) this._applyCircleSel(mx,my,e);
    else this._applyBrush(mx,my);
    g.x=mx;
    g.y=my;
  }

  // Called before the shared rendering pass. Each animation frame can
  // consume at most one batch, regardless of the input device polling rate.
  presentBrush(now) {
    const g=this._gesture;
    if(!g || !this.liveBrush || g.retry || !g.cadence.due(now)) return;
    if(!g.clear && !g.pending.size) return;
    const start=performance.now();
    try {
      if(g.circle) this._flushCircle(g);
      else g.layer.uploadColors(g.pending.take());
      g.displayed=true;
    } catch (error) {
      g.retry=true;
      showToast('Live preview paused. Retrying on release. '+error.message,'error');
    }
    g.cadence.presented(now,performance.now()-start);
  }

  endBrush(cancel=false) {
    const g=this._gesture;
    if(!g) return;
    this._gesture=null;
    this._painting=this._selecting=false;
    const {layer}=g, {undo,layers}=this._app;
    if(layers.getById(layer.id)!==layer) return;
    if(g.circle) {
      const mask=layer.data.selection;
      if(cancel) {
        mask.set(g.original);
        if(g.displayed || g.retry) this._updateSelectionOverlay();
        return;
      }
      if(g.retry) this._updateSelectionOverlay();
      else this._flushCircle(g);
      for(let i=0;i<mask.length;i++) {
        if(mask[i]!==g.original[i]) {
          undo.pushSnapshot('Select',g.before,'selection');
          break;
        }
      }
      return;
    }
    if(cancel) {
      const {indices,values}=g.stroke.finish();
      const channel=layer.data[g.stroke.key], width=g.stroke.key==='colors'?3:1;
      for(let j=0;j<indices.length;j++) {
        for(let k=0;k<width;k++) channel[indices[j]*width+k]=values[j*width+k];
      }
      if((g.displayed || g.retry) && indices.length) layer.uploadColors(indices);
      return;
    }
    undo.commitStroke(g.stroke,g.retry ? undefined : g.pending.take())?.catch(error => {
      showToast('Brush display update failed. You can undo the stroke. ' + error.message, 'error');
    });
  }

  _applyBrush(mx,my) {
    const g=this._gesture, {layer}=g, {mesh,data}=layer;
    const ray=this._screenRay(mx,my).clone();
    const inverse=mesh.quaternion.clone().invert();
    ray.origin.sub(mesh.position).applyQuaternion(inverse);
    ray.direction.applyQuaternion(inverse);
    const erase=this._tool==='erase', mode=this._paintMode;
    const {r,g:green,b}=mode==='color' ? this._app.ui.fgColor :
      (mode==='black' ? {r:0,g:0,b:0} : {r:1,g:1,b:1});
    const radius=this._brushR, hard=this._brushHard, opacity=this._brushOp;
    sweepBrush(indexFor(data),data.positions,mesh.scale,radius,ray,g.previous,this._app.isOrtho,(i,d2)=>{
      const strength=opacity*(hard>.99 ? 1 : 1-Math.pow(Math.sqrt(d2)/radius,1/(hard+.001)));
      if(!strength) return;
      if(erase) {
        if(!data.opacities[i]) return;
        g.stroke.record(i);
        data.opacities[i]*=1-strength;
      } else {
        const c=data.colors,k=3*i;
        if(c[k]===r && c[k+1]===green && c[k+2]===b) return;
        g.stroke.record(i);
        c[k]+=(r-c[k])*strength;
        c[k+1]+=(green-c[k+1])*strength;
        c[k+2]+=(b-c[k+2])*strength;
      }
      g.pending.add(i);
    });
    g.previous=ray;
  }

  // ── Screen → world ─────────────────────────────────────────
  _screenRay(mx, my) {
    const ndcX = (mx / this._app.canvas.clientWidth)  * 2 - 1;
    const ndcY = -(my / this._app.canvas.clientHeight) * 2 + 1;
    this._raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this._activeCamera);
    return this._raycaster.ray;
  }

  // Unprojects a screen point onto a screen-facing plane through `planePoint` —
  // used by Measure in orthographic views (see _pickMeasurePoint) where depth is
  // visually ambiguous, so snapping to the nearest splat can land on the wrong one.
  _planePointAt(mx, my, planePoint) {
    const ray = this._screenRay(mx, my);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
      this._activeCamera.getWorldDirection(new THREE.Vector3()),
      planePoint
    );
    const hit = new THREE.Vector3();
    return ray.intersectPlane(plane, hit) ? hit : null;
  }

  _screenToWorld(mx, my, layer) {
    const ray = this._screenRay(mx, my);

    if (layer.data?.numSplats > 0) {
      // Sample closest splat along ray
      const best = this._closestSplatOnRay(ray, layer.data, layer.mesh?.matrixWorld || new THREE.Matrix4());
      if (best) return best;
    }

    // Fallback: hit a virtual plane at the orbit target
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
      this._activeCamera.getWorldDirection(new THREE.Vector3()),
      this._app.orbit.target
    );
    const hit = new THREE.Vector3();
    ray.intersectPlane(plane, hit);
    return hit;
  }

  _closestSplatOnRay(ray, data, matWorld) {
    // Sample in world space so the preview radius follows nonuniform scaling.
    // Reuse the two vectors across all samples instead of allocating per point.
    const p=new THREE.Vector3(), delta=new THREE.Vector3();
    const n = data.numSplats;
    let bestDist = Infinity, best = -1;
    const sampleStep = Math.max(1, Math.floor(n / 5000));
    const radius2=4*this._brushR*this._brushR;
    for (let i = 0; i < n; i += sampleStep) {
      p.fromArray(data.positions,i*3).applyMatrix4(matWorld);
      delta.subVectors(p,ray.origin);
      const proj=delta.dot(ray.direction);
      if(proj>=0 && proj<bestDist && delta.lengthSq()-proj*proj<radius2) {
        bestDist=proj;
        best=i;
      }
    }
    return best<0 ? null : p.fromArray(data.positions,best*3).applyMatrix4(matWorld);
  }

  // ── Selection ──────────────────────────────────────────────
  _applyBoxSelection(e) {
    const layer = this._app.layers.getActive();
    if (!layer?.data) return;

    const { x: sx, y: sy, w: sw, h: sh } = this._selRect;
    const x0 = Math.min(sx, sx+sw), x1 = Math.max(sx, sx+sw);
    const y0 = Math.min(sy, sy+sh), y1 = Math.max(sy, sy+sh);

    this._selectRegion(layer, e, [x0,y0,x1,y1]);
  }

  _projected(layer, bounds, visit) {
    const cam=this._activeCamera;
    cam.updateMatrixWorld();
    layer.mesh?.updateMatrixWorld(true);
    const mvp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix,cam.matrixWorldInverse);
    if (layer.mesh) mvp.multiply(layer.mesh.matrixWorld);
    const [x0,y0,x1,y1]=bounds;
    const {clientWidth:w,clientHeight:h}=this._app.canvas;
    const p=layer.data.positions, m=mvp.elements;
    indexFor(layer.data).screen(m,w,h,x0,y0,x1,y1,i=>{
      const x=p[3*i],y=p[3*i+1],z=p[3*i+2];
      const inv=1/(m[3]*x+m[7]*y+m[11]*z+m[15]);
      const depth=(m[2]*x+m[6]*y+m[10]*z+m[14])*inv;
      if (inv<=0 || depth < -1 || depth > 1) return;
      const sx=((m[0]*x+m[4]*y+m[8]*z+m[12])*inv+1)*w/2;
      const sy=(1-(m[1]*x+m[5]*y+m[9]*z+m[13])*inv)*h/2;
      if(sx>=x0 && sx<=x1 && sy>=y0 && sy<=y1) visit(i,sx,sy);
    });
  }

  _selectRegion(layer,e,bounds,polygon=null) {
    const {selection}=layer.data, mode=this._selMode(e);
    if(mode==='new') selection.fill(0);
    this._projected(layer,bounds,(i,x,y)=>{
      if(!polygon || _pointInPolygon(x,y,polygon)) selection[i]=mode==='sub'?0:1;
    });
    const count=this._updateSelectionOverlay() || 0;
    showToast(`${count.toLocaleString()} splats selected`, 'info', 2000);
  }

  // ── Split by axis ──────────────────────────────────────────
  // Screen-space divide: classifies every splat by which side of the line
  // through screen point (originX, originY) — rotatable in 5° steps via mouse
  // wheel (_splitAxisAngle) before the cutting click — its projected position
  // falls on, then hands the two index lists off to LayerManager to build the
  // _upper / _down layers.
  _splitByAxisAt(originX, originY) {
    const layer = this._app.layers.getActive();
    if (!layer?.data?.numSplats) { showToast('No splat layer active', 'error'); return; }
    if (this._app.layers.isLocked(layer)) { showToast('Layer is locked', 'error'); return; }

    const cam  = this._activeCamera;
    cam.updateMatrixWorld();
    const data = layer.data;
    const mat  = layer.mesh?.matrixWorld || new THREE.Matrix4();
    const proj = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    const cw   = this._app.canvas.clientWidth;
    const ch   = this._app.canvas.clientHeight;

    // Line direction in screen space; angle=0 reproduces the old horizontal-row split.
    const rad = this._splitAxisAngle * Math.PI / 180;
    const dx  = Math.cos(rad), dy = Math.sin(rad);

    const upperIdx = [], lowerIdx = [];
    for (let i = 0; i < data.numSplats; i++) {
      const wp = new THREE.Vector3(data.positions[i*3], data.positions[i*3+1], data.positions[i*3+2]).applyMatrix4(mat);
      const clip = wp.clone().applyMatrix4(proj);
      const sx = ( clip.x * 0.5 + 0.5) * cw;
      const sy = (-clip.y * 0.5 + 0.5) * ch;
      // 2D cross of the line direction with the point's offset from the origin —
      // sign tells which side of the (rotated) line the splat projects onto.
      const side = dx * (sy - originY) - dy * (sx - originX);
      (side < 0 ? upperIdx : lowerIdx).push(i);
    }

    this._app.layers.splitByAxisLine(upperIdx, lowerIdx).then(() => rebuildPointsDisplay());
  }

  // Screen-space circle select: projects each splat to pixels and tests 2D distance
  _applyCircleSel(mx,my,e) {
    const layer=this._app.layers.getActive();
    if(!layer?.data) return;
    const g=this._gesture;
    const x0=g?.x??mx, y0=g?.y??my, dx=mx-x0, dy=my-y0;
    const len2=dx*dx+dy*dy, r=this._circleR;
    const mask=layer.data.selection, value=this._selMode(e)==='sub'?0:1;
    const bounds=[Math.min(mx,x0)-r,Math.min(my,y0)-r,Math.max(mx,x0)+r,Math.max(my,y0)+r];
    this._projected(layer,bounds,(i,x,y)=>{
      if(mask[i]===value) return;
      const t=len2 ? Math.max(0,Math.min(1,((x-x0)*dx+(y-y0)*dy)/len2)) : 0;
      if((x-x0-t*dx)**2+(y-y0-t*dy)**2>r*r) return;
      mask[i]=value;
      g?.pending.add(i);
    });
  }

  // ── Lasso (polygonal) select ───────────────────────────────
  _drawLassoOverlay(mx, my) {
    const ctx = this._overlayCtx;
    const pts = this._lassoPoints;
    if (!ctx || !pts.length) return;

    const nearClose = pts.length >= 3 && (mx - pts[0].x) ** 2 + (my - pts[0].y) ** 2 < 12 * 12;

    // Fill the polygon area (include rubber-band segment to cursor)
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    if (!nearClose) ctx.lineTo(mx, my);
    ctx.closePath();
    ctx.fillStyle = 'rgba(74,158,255,0.1)';
    ctx.fill();

    // Placed edge segments (dashed blue)
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.strokeStyle = 'rgba(74,158,255,0.9)';
    ctx.lineWidth   = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Rubber-band from last vertex to cursor (lighter, only when not near close)
    if (!nearClose && pts.length >= 1) {
      const last = pts[pts.length - 1];
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(mx, my);
      ctx.strokeStyle = 'rgba(74,158,255,0.45)';
      ctx.lineWidth   = 1;
      ctx.setLineDash([3, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // First-vertex close indicator — glows yellow when cursor is near enough
    ctx.beginPath();
    ctx.arc(pts[0].x, pts[0].y, nearClose ? 7 : 5, 0, Math.PI * 2);
    ctx.fillStyle   = nearClose ? 'rgba(255,217,61,0.4)' : 'rgba(74,158,255,0.25)';
    ctx.strokeStyle = nearClose ? '#ffd93d'               : 'rgba(74,158,255,0.9)';
    ctx.lineWidth   = 2;
    ctx.fill();
    ctx.stroke();
  }

  _applyLassoSelection(e) {
    const layer = this._app.layers.getActive();
    if (!layer?.data || this._lassoPoints.length < 3) { this.cancelLasso(); return; }
    this._app.undo?.push('Select', 'selection');

    const poly=this._lassoPoints;
    let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
    for (const {x,y} of poly) {
      x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x);y1=Math.max(y1,y);
    }
    this._selectRegion(layer,e,[x0,y0,x1,y1],poly);
    this.cancelLasso();
  }

  cancelLasso() {
    this._lassoPoints = [];
    this._lassoActive = false;
    this._lassoDragging = false;
    this._clearOverlay();
  }

  _invertSelection() {
    const l = this._app.layers.getActive();
    if (!l?.data) return;
    this._app.undo?.push('Invert Selection', 'selection');
    for (let i = 0; i < l.data.numSplats; i++) l.data.selection[i] ^= 1;
    this._updateSelectionOverlay();
  }

  selectAll() {
    const l = this._app.layers.getActive();
    if (!l?.data || !l.data.selection.includes(0)) return;
    this._app.undo?.push('Select All', 'selection');
    l.data.selection.fill(1);
    showToast(`${l.data.numSplats.toLocaleString()} splats selected`, 'info', 2000);
    this._updateSelectionOverlay();
  }

  deselect() {
    const l = this._app.layers.getActive();
    if (!l?.data || !l.data.selection.includes(1)) return;
    this._app.undo?.push('Deselect', 'selection');
    l.data.selection.fill(0);
    this._updateSelectionOverlay();
  }

  // ── Color picker ───────────────────────────────────────────
  _pickColor(mx, my) {
    const pixels = new Uint8Array(4);
    const gl  = this._app.glRenderer.getContext();
    const dpr = this._app.glRenderer.getPixelRatio();
    const ch  = this._app.canvas.height; // physical buffer height
    gl.readPixels(Math.round(mx * dpr), ch - Math.round(my * dpr), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    if (pixels[3] < 10) return;
    const r = pixels[0]/255, g = pixels[1]/255, b = pixels[2]/255;
    this._app.ui.setFgColor({ r, g, b });
    showToast(`Picked #${toHex(pixels[0])}${toHex(pixels[1])}${toHex(pixels[2])}`, 'info', 1500);
  }

  // ── Pivot snap ─────────────────────────────────────────────
  // Search expanding screen regions. Once the nearest point is inside the
  // inscribed circle, points outside the square cannot beat it.
  _findNearestSplat(mx,my,layers=this._app.layers.getVisibleLayers()) {
    let best=Infinity, winner=null, idx=-1;
    const {clientWidth:w,clientHeight:h}=this._app.canvas;
    const limit=Math.max(mx,my,w-mx,h-my);
    for(let r=3; ;r*=4) {
      const bounds=[Math.max(0,mx-r),Math.max(0,my-r),Math.min(w,mx+r),Math.min(h,my+r)];
      for (const layer of layers) {
        this._projected(layer,bounds,(i,x,y)=>{
          const dist=(x-mx)**2+(y-my)**2;
          if(dist<best || (dist===best && winner===layer && i<idx)){
            best=dist;winner=layer;idx=i;
            this._snapScreenX=x;this._snapScreenY=y;
          }
        });
      }
      if(best<=r*r || r>=limit) break;
    }
    if(!winner) return null;
    const pos=new THREE.Vector3().fromArray(winner.data.positions,idx*3);
    return winner.mesh ? pos.applyMatrix4(winner.mesh.matrixWorld) : pos;
  }

  _togglePickPivot() {
    if (this._pickingPivot) this._exitPickPivot();
    else {
      this._pickingPivot = true;
      this._app.canvas.style.cursor = 'crosshair';
      document.getElementById('opt-pick-pivot')?.classList.add('active');
    }
  }

  _exitPickPivot() {
    this._pickingPivot = false;
    this._snapPoint = null;
    this._app.canvas.style.cursor = 'default';
    document.getElementById('opt-pick-pivot')?.classList.remove('active');
    this._clearOverlay();
  }

  _setPivot(worldPos) {
    const l = this._app.layers.getActive();
    if (!l?.mesh || this._app.layers.isLocked(l)) { showToast('Layer is locked', 'error'); return; }
    const ph = this._app.pivotHelper;
    if (!ph) return;
    this._app.undo?.push('Set Pivot', 'transform');
    if (l) l.pivot = worldPos.toArray();
    ph.position.copy(worldPos);
    ph.quaternion.set(0, 0, 0, 1);
    ph.scale.set(1, 1, 1);
    this._pivotSet = true;
    this._app.transformCtrl.sync();
    showToast('Pivot set — drag gizmo to transform around this point', 'info', 1500);
  }

  _clearPivot(record = true) {
    const active = this._app.layers.getActive();
    if (record && (!active?.pivot || this._app.layers.isLocked(active))) return;
    if (record) this._app.undo?.push('Reset Pivot', 'transform');
    if (active) active.pivot = null;
    this._pivotSet = false;
    this._snapPoint = null;
    if (this._pickingPivot) this._exitPickPivot();
    // Re-sync pivot helper to current layer mesh center
    const l  = this._app.layers.getActive();
    const ph = this._app.pivotHelper;
    if (ph && l?.mesh) {
      ph.position.copy(l.mesh.position);
      ph.quaternion.set(0, 0, 0, 1);
      ph.scale.set(1, 1, 1);
    }
  }

  // ── Measure & Scale ────────────────────────────────────────
  // Snaps to the nearest splat on the active layer (same two-pass search Pick Pivot
  // uses, just scoped to one layer) and drops a small sphere marker there. Two
  // points define a segment whose real-world length the user then dials in via the
  // options bar, driving _applyMeasureScale. In an orthographic view, skips that
  // snap entirely (see the ortho branch in _onMove) and unprojects straight onto a
  // screen-facing plane instead, so both picked points always land on the same
  // plane rather than risking a depth-mismatched pair from ambiguous ortho picking.
  _pickMeasurePoint(mx, my) {
    if (this._measurePoints.length >= 2) { showToast('Clear before picking new points', 'info', 1500); return; }
    const l = this._app.layers.getActive();
    if (!l?.data?.numSplats) { showToast('Select a splat layer first', 'error'); return; }

    let world;
    if (this._app.isOrtho) {
      const planePoint = this._measurePoints.length ? this._measurePoints[0] : this._app.orbit.target;
      world = this._planePointAt(mx, my, planePoint);
      if (!world) { showToast('View is edge-on to that plane — orbit to tilt it', 'error'); return; }
    } else {
      world = this._findNearestSplat(mx, my, [l]);
      if (!world) { showToast('No splat nearby', 'info', 1500); return; }
    }

    const ball = this._makeMeasureBall(world);
    this._app.helpers.add(ball);
    this._measureBalls.push(ball);
    this._measurePoints.push(world.clone());

    if (this._measurePoints.length === 2) this._updateMeasureLine();
    this._app.renderer?.setDirty?.();
    this._updateOptionsBar();
  }

  // Sized relative to the current view distance (a common gizmo-sizing trick) so
  // the marker reads as a similar on-screen size regardless of the scene's actual
  // physical scale, rather than a fixed world-space radius that could vanish or
  // dwarf the model depending on units.
  _makeMeasureBall(worldPos) {
    const dist = this._activeCamera.position.distanceTo(this._app.orbit.target) || 5;
    const radius = Math.max(0.004, dist * 0.01);
    const geo = new THREE.SphereGeometry(radius, 16, 12);
    const mat = new THREE.MeshBasicMaterial({ color: 0xffee44, depthTest: false, transparent: true, opacity: 0.9 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.copy(worldPos);
    mesh.renderOrder = 9992;
    return mesh;
  }

  _updateMeasureLine() {
    if (this._measureLine) {
      this._app.helpers.remove(this._measureLine);
      this._measureLine.geometry.dispose();
      this._measureLine.material.dispose();
      this._measureLine = null;
    }
    if (this._measurePoints.length < 2) return;
    const geo = new THREE.BufferGeometry().setFromPoints(this._measurePoints);
    const mat = new THREE.LineBasicMaterial({ color: 0xffee44, depthTest: false, transparent: true, opacity: 0.9 });
    const line = new THREE.Line(geo, mat);
    line.renderOrder = 9991;
    this._app.helpers.add(line);
    this._measureLine = line;
  }

  _clearMeasure() {
    for (const b of this._measureBalls) { this._app.helpers.remove(b); b.geometry.dispose(); b.material.dispose(); }
    this._measureBalls = [];
    if (this._measureLine) {
      this._app.helpers.remove(this._measureLine);
      this._measureLine.geometry.dispose();
      this._measureLine.material.dispose();
      this._measureLine = null;
    }
    this._measurePoints = [];
    this._app.renderer?.setDirty?.();
  }

  _measuredDistance() {
    return this._measurePoints.length === 2 ? this._measurePoints[0].distanceTo(this._measurePoints[1]) : 0;
  }

  // Rescales the active layer's mesh so the two picked points end up `targetDistance`
  // apart, pivoting on their midpoint (so that anchor stays put in world space while
  // the layer grows or shrinks uniformly around it).
  _applyMeasureScale(targetDistance) {
    const measured = this._measuredDistance();
    if (measured < 1e-9) { showToast('Points are on top of each other', 'error'); return; }
    const l = this._app.layers.getActive();
    if (!l?.mesh) { showToast('No active layer', 'error'); return; }
    if (this._app.layers.isLocked(l)) { showToast('Layer is locked', 'error'); return; }

    const factor = targetDistance / measured;
    if (!Number.isFinite(factor) || factor <= 0) { showToast('Enter a positive target distance', 'error'); return; }

    const mid = this._measurePoints[0].clone().add(this._measurePoints[1]).multiplyScalar(0.5);
    this._app.undo?.push('Scale Calibration', 'transform');

    const rel = l.mesh.position.clone().sub(mid).multiplyScalar(factor);
    l.mesh.position.set(mid.x + rel.x, mid.y + rel.y, mid.z + rel.z);
    l.mesh.scale.multiplyScalar(factor);
    if (l.pivot) l.pivot = new THREE.Vector3(...l.pivot).sub(mid).multiplyScalar(factor).add(mid).toArray();

    this._clearMeasure();
    this._app.ui.updatePropertiesPanel();
    this._app.renderer?.setDirty?.();
    showToast(`Scaled ×${factor.toFixed(4)} (now ${targetDistance.toFixed(3)} m apart)`, 'success', 2000);
    this._updateOptionsBar();
  }

  // ── Transform helpers ──────────────────────────────────────
  _resetTransform() {
    const l = this._app.layers.getActive();
    if (!l?.mesh) return;
    if (this._app.layers.isLocked(l)) { showToast('Layer is locked', 'error'); return; }
    this._app.undo?.push('Reset Transform', 'transform');
    l.mesh.position.set(0,0,0);
    l.mesh.rotation.set(0,0,0);
    l.mesh.scale.set(1,1,1);
    this._clearPivot(false);
    this._app.renderer?.setDirty?.();
    this._app.ui.updatePropertiesPanel();
  }

  async _bakeTransform() {
    const l = this._app.layers.getActive();
    if (!l?.mesh || !l.data) return;
    if (this._app.layers.isLocked(l)) { showToast('Layer is locked', 'error'); return; }
    pushUndo('Transform Bake');
    await _bakeScaleNow(l, false);
    this._clearPivot(false);
    showToast('Transform baked into splat data', 'success');
  }

  // ── Splat Wall ─────────────────────────────────────────────
  _drawWallOverlay() {
    const ctx = this._overlayCtx;
    if (!ctx || !this._wallStart || !this._wallEnd) return;
    ctx.clearRect(0, 0, this._app.overlay.width, this._app.overlay.height);
    const x = Math.min(this._wallStart.x, this._wallEnd.x);
    const y = Math.min(this._wallStart.y, this._wallEnd.y);
    const w = Math.abs(this._wallEnd.x - this._wallStart.x);
    const h = Math.abs(this._wallEnd.y - this._wallStart.y);
    // Tinted fill so the user can see the wall extent
    ctx.fillStyle = 'rgba(255,180,50,0.07)';
    ctx.fillRect(x, y, w, h);
    ctx.save();
    ctx.strokeStyle = 'rgba(255,180,50,0.9)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
    // Show estimated splat count
    if (w > 20 && h > 20) {
      // Rough estimate using screen-to-world ratio at orbit target
      ctx.fillStyle = 'rgba(255,180,50,0.9)';
      ctx.font = '11px sans-serif';
      const s = this._wallSpacing;
      // Estimate world size from screen size using FOV + orbit target distance
      const cam = this._activeCamera;
      const dist = cam.position.distanceTo(this._app.orbit.target);
      const fovFactor = cam.isPerspectiveCamera
        ? 2 * dist * Math.tan((cam.fov * Math.PI / 180) / 2) / this._app.canvas.clientHeight
        : (cam.top - cam.bottom) / this._app.canvas.clientHeight;
      const wWorld = w * fovFactor;
      const hWorld = h * fovFactor;
      const nC = Math.max(1, Math.round(wWorld / s));
      const nR = Math.max(1, Math.round(hWorld / s));
      const est = nC * nR;
      ctx.fillText(`~${est.toLocaleString()} splats`, x + 4, y + h - 5);
    }
  }

  // Computes the wall's plane geometry from the dragged screen rect, then hands off
  // to the floating confirm panel (live-previews spacing/color, Apply keeps the
  // layer, Cancel deletes it) instead of committing a layer immediately.
  _buildWall(sx1, sy1, sx2, sy2) {
    const geometry = this._computeWallGeometry(sx1, sy1, sx2, sy2);
    if (!geometry) return;
    openWallPanel(this, geometry);
  }

  _computeWallGeometry(sx1, sy1, sx2, sy2) {
    const cam    = this._activeCamera;
    const canvas = this._app.canvas;
    const cw     = canvas.clientWidth;
    const ch     = canvas.clientHeight;

    // Unproject a screen point onto the camera-facing plane at the orbit target
    const unproject = (px, py) => {
      const ndcX = (px / cw) * 2 - 1;
      const ndcY = -(py / ch) * 2 + 1;
      const ray   = new THREE.Raycaster();
      ray.setFromCamera(new THREE.Vector2(ndcX, ndcY), cam);
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
        cam.getWorldDirection(new THREE.Vector3()),
        this._app.orbit.target
      );
      const hit = new THREE.Vector3();
      return ray.ray.intersectPlane(plane, hit) ? hit : null;
    };

    // Project the four corners (only three needed for axes)
    const tl = unproject(sx1, sy1);
    const tr = unproject(sx2, sy1);
    const bl = unproject(sx1, sy2);
    if (!tl || !tr || !bl) { showToast('Cannot place wall here', 'error'); return null; }

    const rawRight = new THREE.Vector3().subVectors(tr, tl);
    const rawUp    = new THREE.Vector3().subVectors(bl, tl);
    const wallW    = rawRight.length();
    const wallH    = rawUp.length();

    if (wallW < 1e-6 || wallH < 1e-6) { showToast('Wall too small', 'error'); return null; }

    // Snap camera-space directions to nearest world axis so walls are always axis-aligned
    const snapToAxis = (v) => {
      const ax = Math.abs(v.x), ay = Math.abs(v.y), az = Math.abs(v.z);
      if (ax >= ay && ax >= az) return new THREE.Vector3(Math.sign(v.x), 0, 0);
      if (ay >= ax && ay >= az) return new THREE.Vector3(0, Math.sign(v.y), 0);
      return new THREE.Vector3(0, 0, Math.sign(v.z));
    };
    const rightDir = snapToAxis(rawRight);
    let upDir      = snapToAxis(rawUp);
    // Fallback: if both snapped to the same axis pick the next-best for up
    if (Math.abs(upDir.dot(rightDir)) > 0.5) {
      const candidates = [
        new THREE.Vector3(1,0,0), new THREE.Vector3(-1,0,0),
        new THREE.Vector3(0,1,0), new THREE.Vector3(0,-1,0),
        new THREE.Vector3(0,0,1), new THREE.Vector3(0,0,-1),
      ].filter(a => Math.abs(a.dot(rightDir)) < 0.5);
      upDir = candidates.reduce((best, a) => a.dot(rawUp) > best.dot(rawUp) ? a : best, candidates[0]);
    }

    const wallNormal = new THREE.Vector3().crossVectors(rightDir, upDir).normalize();
    const wallCenter = tl.clone()
      .addScaledVector(rightDir, wallW / 2)
      .addScaledVector(upDir,    wallH / 2);

    return { tl, rightDir, upDir, wallW, wallH, wallNormal, wallCenter };
  }

  // Builds a fresh SplatData grid for the given (fixed) plane geometry at the
  // requested spacing/color. Called once up front and again on every live-preview
  // tweak in the wall confirm panel.
  generateWallData(geometry, spacing, color) {
    const { tl, rightDir, upDir, wallW, wallH, wallNormal } = geometry;
    const nCols = Math.max(1, Math.round(wallW / spacing));
    const nRows = Math.max(1, Math.round(wallH / spacing));
    const total = nCols * nRows;

    if (total > 250_000) {
      showToast(`Too many splats (${total.toLocaleString()}) — increase spacing`, 'error');
      return null;
    }

    const data = createSplatData(total);

    // Splat scale: in-plane covers spacing with slight overlap; thin axis = flat
    const sXY = spacing * 0.80;
    const sZ  = Math.max(1e-6, spacing * 0.01);

    // Rotation: align splat local-Z with wall normal so the face lies in the wall plane
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), wallNormal);
    const { w: qw, x: qx, y: qy, z: qz } = q;

    const cr = color.r, cg = color.g, cb = color.b;

    // Actual step sizes along each axis
    const stepW = nCols > 1 ? wallW / (nCols - 1) : 0;
    const stepH = nRows > 1 ? wallH / (nRows - 1) : 0;

    let idx = 0;
    for (let row = 0; row < nRows; row++) {
      const hOff = row * stepH;
      for (let col = 0; col < nCols; col++) {
        const wOff = col * stepW;
        data.positions[idx*3]   = tl.x + rightDir.x * wOff + upDir.x * hOff;
        data.positions[idx*3+1] = tl.y + rightDir.y * wOff + upDir.y * hOff;
        data.positions[idx*3+2] = tl.z + rightDir.z * wOff + upDir.z * hOff;
        data.scales[idx*3]   = sXY;
        data.scales[idx*3+1] = sXY;
        data.scales[idx*3+2] = sZ;
        data.rotations[idx*4]   = qw;
        data.rotations[idx*4+1] = qx;
        data.rotations[idx*4+2] = qy;
        data.rotations[idx*4+3] = qz;
        data.colors[idx*3]   = cr;
        data.colors[idx*3+1] = cg;
        data.colors[idx*3+2] = cb;
        data.opacities[idx] = 1.0;
        idx++;
      }
    }

    return { data, total };
  }

  placeWallPivot(geometry) {
    const ph = this._app.pivotHelper;
    if (!ph) return;
    this._app.layers.getActive().pivot = geometry.wallCenter.toArray();
    ph.position.copy(geometry.wallCenter);
    ph.quaternion.set(0, 0, 0, 1);
    ph.scale.set(1, 1, 1);
    this._pivotSet = true;
  }

  // ── Cube-select ────────────────────────────────────────────
  // Recenters the cube gizmo on the current orbit target with identity rotation
  // and unit scale — the explicit, user-triggered way to move it back after it's
  // been dragged/rotated/scaled around (tool switches never touch it on their own).
  _resetCubeGizmo() {
    const cube = this._app.cubeGizmo;
    if (!cube) return;
    cube.position.copy(this._app.orbit.target);
    cube.quaternion.set(0, 0, 0, 1);
    cube.scale.set(1, 1, 1);
    this._cubeInited = true;
    this._app.renderer?.setDirty?.();
  }

  // inside: true → select splats inside cube, false → select outside
  // boundsMode: false → test splat centre, true → test splat bounding sphere
  _applyCubeSelection(inside, boundsMode) {
    const cube = this._app.cubeGizmo;
    if (!cube) return;
    const layer = this._app.layers.getActive();
    if (!layer?.data) { showToast('No active layer', 'error'); return; }
    this._app.undo?.push('Cube Select', 'selection');

    const data   = layer.data;
    const n      = data.numSplats;
    const matW   = layer.mesh?.matrixWorld ?? new THREE.Matrix4();

    cube.updateMatrixWorld();
    const cubeMW  = cube.matrixWorld;
    const cubeInv = new THREE.Matrix4().copy(cubeMW).invert();
    const meshScale = matW.getMaxScaleOnAxis ? matW.getMaxScaleOnAxis() : 1;

    // Pre-compute OBB axes (world-space unit normals) and half-extents once.
    // Cube is BoxGeometry(1,1,1) so local half-extents are 0.5; world half-extents
    // = 0.5 * length of each scaled axis column from matrixWorld.
    const cubeCenter = new THREE.Vector3().setFromMatrixPosition(cubeMW);
    const axX = new THREE.Vector3().setFromMatrixColumn(cubeMW, 0);
    const axY = new THREE.Vector3().setFromMatrixColumn(cubeMW, 1);
    const axZ = new THREE.Vector3().setFromMatrixColumn(cubeMW, 2);
    const hX = axX.length() * 0.5;
    const hY = axY.length() * 0.5;
    const hZ = axZ.length() * 0.5;
    axX.normalize();
    axY.normalize();
    axZ.normalize();

    const tmpW         = new THREE.Vector3();
    const tmpL         = new THREE.Vector3();
    const toC          = new THREE.Vector3();
    const closestLocal = new THREE.Vector3();
    const closestWorld = new THREE.Vector3();

    let count = 0;
    for (let i = 0; i < n; i++) {
      tmpW.set(data.positions[i*3], data.positions[i*3+1], data.positions[i*3+2]).applyMatrix4(matW);
      tmpL.copy(tmpW).applyMatrix4(cubeInv);

      let sel;
      if (!boundsMode) {
        // Centre mode: point-in-OBB test
        const inBox = tmpL.x >= -0.5 && tmpL.x <= 0.5 &&
                      tmpL.y >= -0.5 && tmpL.y <= 0.5 &&
                      tmpL.z >= -0.5 && tmpL.z <= 0.5;
        sel = (inBox === inside) ? 1 : 0;
      } else {
        // Bounds mode: 3σ bounding sphere in world space
        const sx = data.scales[i*3], sy = data.scales[i*3+1], sz = data.scales[i*3+2];
        const r  = 3 * Math.max(sx, sy, sz) * meshScale;

        if (inside) {
          // Inside+Bounds: sphere must be WHOLLY within the OBB.
          // For each face-pair axis the projected distance from sphere centre to
          // cube centre plus the sphere radius must not exceed the face half-extent.
          toC.subVectors(tmpW, cubeCenter);
          sel = (Math.abs(toC.dot(axX)) + r <= hX &&
                 Math.abs(toC.dot(axY)) + r <= hY &&
                 Math.abs(toC.dot(axZ)) + r <= hZ) ? 1 : 0;
        } else {
          // Outside+Bounds: sphere must not touch the OBB at all (entirely external).
          // Closest point on OBB to sphere centre; if that distance > r the sphere
          // doesn't intersect.
          closestLocal.set(
            Math.max(-0.5, Math.min(0.5, tmpL.x)),
            Math.max(-0.5, Math.min(0.5, tmpL.y)),
            Math.max(-0.5, Math.min(0.5, tmpL.z))
          );
          closestWorld.copy(closestLocal).applyMatrix4(cubeMW);
          sel = (tmpW.distanceTo(closestWorld) > r) ? 1 : 0;
        }
      }

      data.selection[i] = sel;
      count += sel;
    }

    this._updateSelectionOverlay();
    showToast(`${count.toLocaleString()} splats selected`, 'info', 2000);
  }

  // ── Selection overlay (THREE.Points) ──────────────────────
  _newSelectionOverlay(layer,capacity) {
    const points=this._selectionOverlay=new SelectionOverlay(layer.data,capacity);
    (layer.mesh || this._app.helpers).add(points);
    return points;
  }

  _flushCircle(g) {
    if(g.clear) {
      this._selectionOverlay?.dispose();
      this._selectionOverlay=null;
      g.clear=false;
      this._app.renderer.setDirty();
    }
    if(!g.pending.size) return;
    const points=this._selectionOverlay || this._newSelectionOverlay(g.layer,g.pending.size);
    const mask=g.layer.data.selection;
    for(const id of g.pending.take()) points.setPoint(id,mask[id]);
    points.flush();
    if(!points.count) {
      points.dispose();
      this._selectionOverlay=null;
    }
    this._app.renderer.setDirty();
  }

  _updateSelectionOverlay() {
    this._app.renderer.setDirty();
    this._selectionOverlay?.dispose();
    this._selectionOverlay=null;
    const layer=this._app.layers.getActive(), mask=layer?.data?.selection;
    if(!mask?.includes(1)) return 0;
    let count=0;
    for(let i=0;i<mask.length;i++) count+=mask[i];
    const points=this._newSelectionOverlay(layer,count);
    points.loadMask(mask);
    return points.count;
  }

  // ── Overlay drawing ────────────────────────────────────────
  _clearOverlay() {
    const ctx = this._overlayCtx;
    if (!ctx) return;
    ctx.clearRect(0, 0, this._app.overlay.width, this._app.overlay.height);
  }

  // Yellow crosshair-in-a-circle marking the nearest splat under the cursor — shared
  // by Transform's Pick Pivot and the Measure tool's point picking.
  _drawSnapCursor(ctx, x, y) {
    ctx.save();
    ctx.strokeStyle = '#ffee44';
    ctx.lineWidth = 2;
    ctx.shadowColor = '#000';
    ctx.shadowBlur = 3;
    ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI*2); ctx.stroke();
    const g = 14;
    ctx.beginPath();
    ctx.moveTo(x-g, y); ctx.lineTo(x-10, y);
    ctx.moveTo(x+10, y); ctx.lineTo(x+g, y);
    ctx.moveTo(x, y-g); ctx.lineTo(x, y-10);
    ctx.moveTo(x, y+10); ctx.lineTo(x, y+g);
    ctx.stroke();
    ctx.restore();
  }

  _updateBrushOverlay(mx, my) {
    const ctx = this._overlayCtx;
    if (!ctx) return;
    ctx.clearRect(0, 0, this._app.overlay.width, this._app.overlay.height);

    if (this._tool === 'split-axis') {
      this._drawSplitAxisOverlay(mx, my);
      return;
    }

    if (this._tool === 'blueprint') {
      this._drawBlueprintOverlay();
      return;
    }

    if (this._tool === 'measure') {
      if (this._snapPoint) this._drawSnapCursor(ctx, this._snapScreenX, this._snapScreenY);
      return;
    }

    // Snap cursor for transform tool
    if (this._tool === 'transform') {
      // Draw active pivot marker (gold star) when pivot is explicitly set
      if (this._pivotSet && this._app.pivotHelper) {
        const ph = this._app.pivotHelper;
        const cam = this._activeCamera;
        const cw = this._app.canvas.clientWidth;
        const ch = this._app.canvas.clientHeight;
        const sp = ph.position.clone().project(cam);
        if (sp.z >= -1 && sp.z <= 1) {
          const px = (sp.x * 0.5 + 0.5) * cw;
          const py = (-sp.y * 0.5 + 0.5) * ch;
          ctx.save();
          ctx.strokeStyle = '#ffaa00';
          ctx.lineWidth = 2.5;
          ctx.shadowColor = '#000';
          ctx.shadowBlur = 4;
          const R = 14;
          // Crosshair with gap
          for (const [dx, dy] of [[-1,0],[1,0],[0,-1],[0,1]]) {
            ctx.beginPath();
            ctx.moveTo(px + dx*5, py + dy*5);
            ctx.lineTo(px + dx*R, py + dy*R);
            ctx.stroke();
          }
          ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI*2); ctx.stroke();
          ctx.restore();
        }
      }
      // Draw snap cursor (yellow) when hovering near a splat
      if (this._snapPoint) this._drawSnapCursor(ctx, this._snapScreenX, this._snapScreenY);
      return; // don't draw brush circle in transform mode
    }

    if ((this._tool === 'select-lasso' || this._tool === 'select-lasso-free') &&
        this._lassoActive && this._lassoPoints.length > 0) {
      this._drawLassoOverlay(mx, my);
      return;
    }

    if (['paint','erase','select-circle'].includes(this._tool)) {
      let cx = mx, cy = my, r;
      if (this._tool === 'select-circle') {
        r = this._circleR;
      } else {
        // Track world depth (for accurate screen-radius sizing) only — the circle
        // itself stays centred exactly under the cursor, no snapping to splat data.
        const olayer = this._app.layers.getActive();
        if (olayer?.data) {
          const w = this._screenToWorld(mx, my, olayer);
          if (w) this._lastBrushWorld = w;
        }
        r = this._brushScreenRadius();
      }
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(2, r), 0, Math.PI*2);
      ctx.strokeStyle = this._tool === 'erase' ? 'rgba(255,100,100,0.8)' : 'rgba(255,255,255,0.8)';
      ctx.lineWidth   = 1.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, Math.max(2, r), 0, Math.PI*2);
      ctx.strokeStyle = 'rgba(0,0,0,0.5)';
      ctx.lineWidth   = 3;
      ctx.stroke();
    }

    if (this._tool === 'select-box' && this._selecting && this._selStart) {
      this._drawSelRect();
    }
  }

  _drawSelRect() {
    const ctx = this._overlayCtx;
    if (!ctx || !this._selRect) return;
    const { x, y, w, h } = this._selRect;
    ctx.clearRect(0, 0, this._app.overlay.width, this._app.overlay.height);
    ctx.strokeStyle = 'rgba(74,158,255,0.9)';
    ctx.lineWidth   = 1;
    ctx.setLineDash([4,3]);
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(74,158,255,0.1)';
    ctx.fillRect(x, y, w, h);
  }

  _drawSplitAxisOverlay(mx, my) {
    const ctx = this._overlayCtx;
    if (!ctx) return;
    const w = this._app.overlay.width;
    const h = this._app.overlay.height;
    const rad = this._splitAxisAngle * Math.PI / 180;
    const dx  = Math.cos(rad), dy = Math.sin(rad); // line direction
    const nx  = -dy, ny = dx;                      // perpendicular — -n side is "_upper"
    const len = Math.hypot(w, h);                  // long enough to span the canvas at any angle

    ctx.save();
    ctx.strokeStyle = 'rgba(74,158,255,0.9)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(mx - dx * len, my - dy * len);
    ctx.lineTo(mx + dx * len, my + dy * len);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(74,158,255,0.9)';
    ctx.font = '11px sans-serif';
    ctx.fillText('_upper', mx - nx * 20 - 18, my - ny * 20 - 6);
    ctx.fillText('_down',  mx + nx * 20 - 16, my + ny * 20 + 14);
    ctx.fillText(`${this._splitAxisAngle}°`, mx + 10, my - 10);
    ctx.restore();
  }

  _drawBlueprintOverlay() {
    const ctx = this._overlayCtx;
    const bp = this._app.blueprint;
    if (!ctx || !bp) return;

    if (bp.mode === 'cut') {
      const sp = bp.getCutPreview();
      if (!sp) return;
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, 6, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(sp.x - 10, sp.y); ctx.lineTo(sp.x + 10, sp.y);
      ctx.moveTo(sp.x, sp.y - 10); ctx.lineTo(sp.x, sp.y + 10);
      ctx.stroke();
      ctx.restore();
      return;
    }

    // Smart Snap join-target highlight and axis-align guides — both valid even
    // before the line's first point, so drawn independently of the rubber band.
    const joinSp = bp.getJoinTarget();
    if (joinSp) {
      ctx.save();
      ctx.strokeStyle = 'rgba(120,255,120,0.95)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(joinSp.x, joinSp.y, 9, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    const guides = bp.getAxisGuides();
    if (guides) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255,120,255,0.9)';
      ctx.lineWidth = 1;
      ctx.setLineDash([6, 4]);
      for (const g of guides) {
        ctx.beginPath();
        ctx.moveTo(g.from.x, g.from.y);
        ctx.lineTo(g.to.x, g.to.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(g.from.x, g.from.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,120,255,0.9)';
        ctx.fill();
        ctx.setLineDash([6, 4]);
      }
      ctx.restore();
    }

    const rb = bp.getRubberBand();
    if (!rb) return;
    ctx.save();
    ctx.strokeStyle = rb.closeHit ? 'rgba(120,255,120,0.95)' : 'rgba(255,200,60,0.9)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 3]);
    ctx.beginPath();
    ctx.moveTo(rb.from.x, rb.from.y);
    ctx.lineTo(rb.to.x, rb.to.y);
    ctx.stroke();
    ctx.setLineDash([]);
    if (rb.closeHit) {
      ctx.beginPath();
      ctx.arc(rb.to.x, rb.to.y, 12, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(120,255,120,0.9)';
      ctx.stroke();
    }
    ctx.restore();
  }

  _brushScreenRadius() {
    const cam   = this._activeCamera;
    const world = this._lastBrushWorld || this._app.orbit.target.clone();
    // Use camera-right vector so the radius is correct at all camera angles
    cam.updateMatrixWorld();
    const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0);
    const p1 = world.clone().project(cam);
    const p2 = world.clone().addScaledVector(right, this._brushR).project(cam);
    const dx = (p2.x - p1.x) * this._app.canvas.clientWidth  * 0.5;
    const dy = (p2.y - p1.y) * this._app.canvas.clientHeight * 0.5;
    return Math.max(5, Math.sqrt(dx * dx + dy * dy));
  }

  // ── Helpers ────────────────────────────────────────────────
  _getXY(e) {
    const rect = this._app.canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }

  _toNDC(x, y) {
    const cw = this._app.canvas.clientWidth, ch = this._app.canvas.clientHeight;
    return [(x/cw)*2-1, -(y/ch)*2+1];
  }

  get _activeCamera() {
    return this._app.isOrtho ? this._app.orthoCamera : this._app.camera;
  }

  get currentTool() { return this._tool; }
  get brushRadius() { return this._brushR; }
  get brushOpacity() { return this._brushOp; }
}

// hex helper
function toHex(n) { return n.toString(16).padStart(2,'0'); }

// Ray-casting point-in-polygon test (2D screen space)
function _pointInPolygon(px, py, polygon) {
  let inside = false;
  const n = polygon.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = polygon[i].x, yi = polygon[i].y;
    const xj = polygon[j].x, yj = polygon[j].y;
    if (((yi > py) !== (yj > py)) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}
