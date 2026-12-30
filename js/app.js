/**
 * Splatshot — 3DGS Editor
 * Main application entry point
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { PlayCanvasViewer } from './PlayCanvasViewer.js';
import { decodeSPZ, SpzWriter } from './SpzCodec.js';
import { importE57 } from './E57Import.js';
import { decodeRAD } from './RadCodec.js';

import { MultiGizmo } from './MultiGizmo.js';
import { LayerManager, Layer, LayerGroup, MeshLayer, bumpIdCounter } from './LayerManager.js';
import { ToolManager } from './ToolManager.js';
import { UIManager } from './UIManager.js';
import { UndoManager } from './UndoManager.js';
import { BlueprintTool } from './BlueprintTool.js';
import { ExportPackagePanel } from './ExportPackagePanel.js';
import { openSogExport } from './SogExport.js';

// ─── Global app state ─────────────────────────────────────────
export const app = {
  renderer: null,       // PlayCanvasViewer
  glRenderer: null,     // underlying THREE.WebGLRenderer
  scene: null,
  helpers: null,
  camera: null,
  orbit: null,          // OrbitControls
  transformCtrl: null,  // MultiGizmo
  layers: null,         // LayerManager
  tools: null,          // ToolManager
  ui: null,             // UIManager
  canvas: null,
  overlay: null,
  undo: null,
  blueprint: null,      // BlueprintTool
  exportPackage: null,  // ExportPackagePanel
  grid: null,
  axes: null,
  showGrid: true,
  showAxes: false,
  showPoints: false,
  hideSplats: false,
  adaptiveResolution: true,
  navigating: false,
  wheelUntil: 0,
  pointsMeshes: new Map(), // layerId → THREE.Points (local-space positions, matrix synced each frame)
  pointsScene: null,
  pivotHelper: null,    // Object3D at pivot; TC always controls this proxy
  orthoCamera: null,    // OrthographicCamera used for axis views
  isOrtho: false,       // true while in orthographic mode
  cubeGizmo: null,      // THREE.Mesh — cube-select volume
  cubeTC: null,         // TransformControls for cube-select
};

// True once the very first imported layer has triggered an automatic view reset.
// Only fires once per session — later imports keep whatever view the user has set.
let _didFirstImportReset = false;

const BG_COLOR_KEY = 'splatshot-bg-color';

// ─── Initialise ────────────────────────────────────────────────
async function init() {
  const canvas = document.getElementById('main-canvas');
  const overlay = document.getElementById('brush-overlay');
  app.canvas = canvas;
  app.overlay = overlay;

  // Resize canvases to match their CSS container
  resizeCanvases();
  window.addEventListener('resize', resizeCanvases);
  new ResizeObserver(resizeCanvases).observe(document.getElementById('viewport'));

  // ── THREE Scene ────────────────────────────────────────────
  app.scene = new THREE.Scene();
  app.scene.background = new THREE.Color(localStorage.getItem(BG_COLOR_KEY) || '#0d0d0d');
  app.pointsScene = new THREE.Scene(); // separate overlay scene — rendered after main scene

  app.camera = new THREE.PerspectiveCamera(60, canvas.clientWidth / canvas.clientHeight, 0.001, 1000);
  app.camera.position.set(0, 0, 3);
  app.orthoCamera = new THREE.OrthographicCamera(-5, 5, 5, -5, -2000, 2000);

  app.helpers = new THREE.Scene();
  app.glRenderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
  app.glRenderer.setPixelRatio(window.devicePixelRatio);
  app.renderer = new PlayCanvasViewer(canvas, app.glRenderer);

  // ── Orbit Controls ─────────────────────────────────────────
  app.orbit = new OrbitControls(app.camera, canvas);
  app.orbit.enableDamping = true;
  app.orbit.dampingFactor = 0.08;
  app.orbit.screenSpacePanning = true;


  // Exit ortho when the user rotates the camera
  let _orbitStartQuat = null;
  app.orbit.addEventListener('start', () => {
    app.navigating = true;
    if (app.isOrtho) _orbitStartQuat = app.orthoCamera.quaternion.clone();
  });
  app.orbit.addEventListener('change', () => {
    if (!app.isOrtho || !_orbitStartQuat) return;
    if (app.orthoCamera.quaternion.dot(_orbitStartQuat) < 0.9999995) {
      setPerspectiveView();
      _orbitStartQuat = null;
    }
  });
  app.orbit.addEventListener('end', () => {
    app.navigating = false;
    _orbitStartQuat = null;
  });
  window.addEventListener('blur', () => { app.navigating = false; });
  canvas.addEventListener('wheel', () => {
    if (app.orbit.enableZoom && app.tools?.tool !== 'split-axis') app.wheelUntil = performance.now() + 180;
  }, {passive:true});

  app.transformCtrl = new MultiGizmo(app);
  // ── Grid & Axes ────────────────────────────────────────────
  app.grid = new THREE.GridHelper(100, 200, 0x333333, 0x222222);
  app.axes = new THREE.AxesHelper(1);
  app.axes.visible = false;
  app.grid.visible = true;
  app.scene.add(app.grid);
  app.helpers.add(app.axes);

  // Axes draw in the helper pass above the PlayCanvas viewport.
  app.axes.renderOrder = 9990;
  app.axes.traverse(child => {
    const mats = child.material ? (Array.isArray(child.material) ? child.material : [child.material]) : [];
    mats.forEach(m => { m.depthTest = false; m.depthWrite = false; m.transparent = true; });
  });

  // ── Cube-select gizmo ──────────────────────────────────────
  {
    const geo  = new THREE.BoxGeometry(1, 1, 1);
    const mat  = new THREE.MeshBasicMaterial({ color: 0x4488ff, transparent: true, opacity: 0.07, depthTest: false, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 9985;
    const edgesMat = new THREE.LineBasicMaterial({ color: 0x66aaff, transparent: true, opacity: 0.9, depthTest: false });
    const edges    = new THREE.LineSegments(new THREE.EdgesGeometry(geo), edgesMat);
    edges.renderOrder = 9986;
    mesh.add(edges);
    mesh.visible = false;
    app.helpers.add(mesh);
    app.cubeGizmo = mesh;
  }

  // Separate TransformControls instance for the cube so it doesn't
  // interfere with the layer TC (both share the same canvas).
  app.cubeTC = new TransformControls(app.camera, canvas);
  app.cubeTC.enabled = false;
  app.cubeTC.addEventListener('change', () => app.renderer.setDirty());
  app.cubeTC.addEventListener('dragging-changed', (e) => { app.orbit.enabled = !e.value; });
  {
    const obj = app.cubeTC.getHelper?.() ?? app.cubeTC;
    obj.visible = false;
    obj.renderOrder = 9990;
    obj.traverse(child => {
      const mats = child.material ? (Array.isArray(child.material) ? child.material : [child.material]) : [];
      mats.forEach(m => { m.depthTest = false; m.depthWrite = false; });
    });
    app.helpers.add(obj);
  }

  // ── Pivot helper (TC proxy) ────────────────────────────────
  app.pivotHelper = new THREE.Object3D();
  app.scene.add(app.pivotHelper);

  // ── Managers ───────────────────────────────────────────────
  app.layers = new LayerManager(app);
  app.tools  = new ToolManager(app);
  app.ui     = new UIManager(app);
  app.undo   = new UndoManager(app, { createSplatData, rebuildPointsDisplay, showToast, loadGlbMesh });
  app.blueprint = new BlueprintTool(app);
  app.exportPackage = new ExportPackagePanel(app);

  // ── Event wiring ───────────────────────────────────────────
  app.tools.setTool('orbit');
  app.undo._syncUI();
  wireEvents();
  wireFileInput();
  wireDragDrop();
  wireKeyboard();
  initAxisGizmo();

  // ── Animate ────────────────────────────────────────────────
  animate();

  showToast('Splatshot ready — drop a PLY, SPZ or KSplat file to begin', 'info', 4000);
}

// ─── Resize ───────────────────────────────────────────────────
function resizeCanvases() {
  const vp = document.getElementById('viewport');
  const w = vp.clientWidth;
  const h = vp.clientHeight;
  if (!w || !h) return;

  const c = document.getElementById('main-canvas');
  if (!app.glRenderer) {
    c.width = w;
    c.height = h;
  }
  const o = document.getElementById('brush-overlay');
  o.width = w;
  o.height = h;

  if (app.camera) {
    app.camera.aspect = w / h;
    app.camera.updateProjectionMatrix();
  }
  if (app.isOrtho && app.orthoCamera) {
    const vSize = app.orthoCamera.top;
    app.orthoCamera.left   = -vSize * (w / h);
    app.orthoCamera.right  =  vSize * (w / h);
    app.orthoCamera.updateProjectionMatrix();
  }
  app.glRenderer?.setDrawingBufferSize(w, h, window.devicePixelRatio);
  app.renderer?.resize(c.width, c.height);
  app.renderer?.setDirty?.();
}

// Keep picking, the 2D overlay and the SVG in CSS pixels. Only the shared
// WebGL drawing buffer changes. Restore native resolution on the first
// stationary frame, including after a cancelled drag or a window blur.
function adaptResolution() {
  const moving = app.navigating || app.transformCtrl.dragging || app.cubeTC.dragging || performance.now() < app.wheelUntil;
  let ratio = window.devicePixelRatio;
  if (app.adaptiveResolution && moving && !app.hideSplats) {
    let count = 0;
    for (const l of app.layers.layers) if (l.mesh?.visible) count += l.data?.numSplats || 0;
    if (count >= 100000) {
      const factor = count >= 750000 ? .5 : count >= 300000 ? .625 : .8;
      ratio = Math.min(1, ratio * factor);
    }
  }
  if (app.glRenderer.getPixelRatio() === ratio) return;
  const c = app.canvas;
  if (!c.clientWidth || !c.clientHeight) return;
  app.glRenderer.setDrawingBufferSize(c.clientWidth, c.clientHeight, ratio);
  app.renderer.resize(c.width,c.height);
}

// ─── Animate loop ─────────────────────────────────────────────
// Render only after a camera, layer or display change. Worker sort completion
// requests its own frame, even when the pointer has already stopped moving.
let previousView;
function needsRender(camera) {
  const view = [camera.id, ...camera.matrixWorld.elements, ...camera.projectionMatrix.elements,
    app.showPoints, app.hideSplats, app.showGrid, app.showAxes, app.transformCtrl.dragging,
    app.tools.tool, app.tools._selectionOverlay?.id, app.pointsMeshes.size];
  for (const layer of app.layers.layers) {
    const mesh = layer.mesh;
    if (mesh) view.push(mesh.id, mesh.visible, layer.opacity, ...mesh.position, ...mesh.quaternion, ...mesh.scale);
  }
  const changed = !previousView || previousView.length !== view.length || view.some((v,i) => previousView[i] !== v);
  previousView = view;
  return changed || app.renderer.dirty;
}

function animate(now = performance.now()) {
  requestAnimationFrame(animate);
  if (!app.transformCtrl.dragging) app.orbit.update();
  app.layers.syncVisibility();
  app.tools.presentBrush(now);
  adaptResolution();
  if (app.tools?._selectionOverlay) app.tools._selectionOverlay.visible = !(app.hidePointsMoving && app.transformCtrl.dragging);
  const activeCam = app.isOrtho ? app.orthoCamera : app.camera;
  activeCam.updateMatrixWorld();
  app.transformCtrl.sync();
  if (!needsRender(activeCam)) return;
  app.glRenderer.render(app.scene, activeCam);
  app.renderer.render(activeCam, app.hideSplats);
  app.glRenderer.autoClear = false;
  app.glRenderer.render(app.helpers, activeCam);

  // Sync each layer's points mesh matrix to its splat mesh every frame so
  // move/rotate/scale is reflected live without rebuilding geometry.
  if (app.showPoints && app.pointsMeshes.size && !(app.hidePointsMoving && app.transformCtrl.dragging)) {
    for (const l of (app.layers?.getVisibleLayers() ?? [])) {
      const pm = app.pointsMeshes.get(l.id);
      if (pm && l.mesh) {
        l.mesh.updateMatrixWorld(true);
        pm.matrix.copy(l.mesh.matrixWorld);
        pm.matrixWorldNeedsUpdate = true;
      }
    }
    app.glRenderer.render(app.pointsScene, activeCam);
  }
  app.glRenderer.autoClear = true;
  app.ui?.updateStatusBar();
}

// ─── Command dispatch ─────────────────────────────────────────
export async function dispatch(cmd, data) {
  if (app.undo?._busy || app.transformCtrl.dragging || app.tools.brushing) return;
  app.renderer.setDirty();
  switch (cmd) {
    case 'save-project':  saveProject(); break;
    case 'import-sshot':  fileImport('.sshot'); break;
    case 'import-ply':    fileImport('.ply'); break;
    case 'import-spz':    fileImport('.spz'); break;
    case 'import-ksplat': fileImport('.ksplat'); break;
    case 'import-e57': fileImport('.e57'); break;
    case 'import-rad': fileImport('.rad'); break;
    case 'import-glb':    fileImport('.glb'); break;
    case 'export-ply':  exportActive('ply'); break;
    case 'export-spz':  exportActive('spz'); break;
    case 'export-e57':  return exportE57();
    case 'export-sog':  openSogExport(); break;
    case 'export-glb':  exportGlbActive(); break;
    case 'export-blueprint-glb': exportBlueprintGlb(); break;
    case 'export-collision-glb': exportCollisionGlb(); break;
    case 'export-merged-ply': exportMerged('ply'); break;
    case 'export-merged-spz': exportMerged('spz'); break;
    case 'export-package': app.exportPackage.open(); break;
    case 'new':         newProject(); break;
    case 'undo':        return undo();
    case 'redo':        return redo();
    case 'reset-view':  resetView(); break;
    case 'fit-view':    fitView(); break;
    case 'toggle-grid': toggleGrid(); break;
    case 'toggle-axes': toggleAxes(); break;
    case 'toggle-bg':   toggleBg(); break;
    case 'live-brush': app.tools.setLiveBrush(!app.tools.liveBrush); break;
    case 'adaptive-resolution': {
      app.adaptiveResolution = !app.adaptiveResolution;
      const btn=document.getElementById('menu-adaptive');
      btn.textContent=(app.adaptiveResolution?'✓ ':'')+'Adaptive Resolution';
      btn.setAttribute('aria-checked',String(app.adaptiveResolution));
      break;
    }
    case 'new-layer':   app.layers.addEmptyLayer(); break;
    case 'new-group':   app.layers.addGroup(); break;
    case 'del-layer':   app.layers.deleteActive(); break;
    case 'dup-layer':   app.layers.duplicateActive(); break;
    case 'merge-down':  app.layers.mergeDown().then(() => rebuildPointsDisplay()); break;
    case 'merge-visible': app.layers.mergeVisible().then(() => rebuildPointsDisplay()); break;
    case 'flatten':     app.layers.flatten().then(() => rebuildPointsDisplay()); break;
    case 'split-layer': app.layers.splitBySelection().then(() => rebuildPointsDisplay()); break;
    case 'align-floor': alignFloorToSelection(); break;
    case 'brightness-contrast': addAdjustment(app.layers.getActive(), 'brightness-contrast'); break;
    case 'hue-saturation':      addAdjustment(app.layers.getActive(), 'hue-saturation'); break;
    case 'color-balance':       addAdjustment(app.layers.getActive(), 'color-balance'); break;
    case 'invert':      addAdjustment(app.layers.getActive(), 'invert'); break;
    case 'desaturate':  addAdjustment(app.layers.getActive(), 'desaturate'); break;
    case 'remove-transparent': applyFilter('remove-transparent'); break;
    case 'trim-outliers': showFilterPanel('trim-outliers'); break;
    case 'fog-removal':  showFogRemovalPanel(); break;
    case 'toggle-points': togglePoints(); break;
    case 'toggle-hide-splats': toggleHideSplats(); break;
    case 'select-all':  app.tools.selectAll(); break;
    case 'deselect':    app.tools.deselect(); break;
    case 'delete-selected': app.layers.deleteSelectedSplats().then(() => rebuildPointsDisplay()); break;
  }
}

// ─── File import ──────────────────────────────────────────────
function fileImport(ext) {
  const input = document.getElementById('file-input');
  input.accept = ext || '.ply,.spz,.ksplat,.rad,.e57,.glb,.sshot';
  input.value = '';
  input.click();
}

function wireFileInput() {
  const input = document.getElementById('file-input');
  input.accept = '.ply,.spz,.ksplat,.rad,.e57,.glb,.sshot';
  input.addEventListener('change', async () => {
    const files=[...input.files];
    input.value='';
    for (const file of files) await importFile(file);
  });
}

export async function importFile(file) {
  const name = file.name.toLowerCase();
  const ext = name.endsWith('.sshot')  ? 'sshot'
            : name.endsWith('.ksplat') ? 'ksplat'
            : name.endsWith('.spz')    ? 'spz'
            : name.endsWith('.ply')    ? 'ply'
            : name.endsWith('.e57')    ? 'e57'
            : name.endsWith('.rad')    ? 'rad'
            : name.endsWith('.glb')    ? 'glb'
            : null;
  if (!ext) { showToast('Unsupported file type — use PLY, SPZ, KSplat, RAD, E57, GLB or SSHOT', 'error'); return; }

  if (ext === 'sshot') {
    showLoading(`Opening project ${file.name}…`);
    try { await loadProject(new Uint8Array(await file.arrayBuffer())); }
    catch (e) { console.error('Project load error:', e); showToast(`Load failed: ${e.message}`, 'error'); }
    finally { hideLoading(); }
    return;
  }

  if (ext === 'glb') {
    showLoading(`Importing ${file.name}…`);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const object3D = await loadGlbMesh(bytes);
      const baseName = file.name.replace(/\.glb$/i, '');
      applyBlueprintColoring(object3D, baseName);
      const isFirstLayerEver = !_didFirstImportReset && app.layers.layers.length === 0;
      app.undo?.push('Import Mesh');
      app.layers.addMeshLayer(baseName, object3D, bytes);
      if (isFirstLayerEver) { resetView(); _didFirstImportReset = true; }
      showToast('Imported GLB mesh', 'success');
    } catch (e) {
      console.error('GLB import error:', e);
      showToast(`Import failed: ${e.message}`, 'error');
    } finally { hideLoading(); }
    return;
  }

  try {
    let splatData;
    if (ext==='e57') {
      splatData=await importE57(file);
      if(!splatData) return;
      showLoading('Building E57 layer…');
    } else {
      showLoading(`Importing ${file.name}…`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (ext === 'ply') splatData = await parsePLY(bytes);
      else if (ext === 'spz') splatData = await parseSPZ(bytes);
      else if (ext === 'ksplat') splatData = await parseKSplat(bytes);
      else splatData = decodeRAD(bytes, createSplatData);
    }
    if (!splatData.numSplats) throw new Error('No splats found in the file.');
    const isFirstLayerEver = !_didFirstImportReset && app.layers.layers.length === 0;
    const before = app.undo._capture();
    const layer = await app.layers.addLayer(file.name.replace(/\.(ply|spz|ksplat|rad|e57)$/i, ''), splatData, ext);
    app.undo.pushSnapshot('Import Layer', before);
    // renderLayers and setActiveLayer are called inside addLayer already
    rebuildPointsDisplay();
    if (ext==='e57') { fitView(); _didFirstImportReset=true; }
    else if (isFirstLayerEver) { resetView(); _didFirstImportReset = true; }
    const label = splatData.numSplats > 0 ? `${splatData.numSplats.toLocaleString()} splats` : 'file (display-only)';
    showToast(`Imported ${label}`, 'success');
  } catch (e) {
    console.error('Import error:', e);
    showToast(`Import failed: ${e.message}`, 'error');
  } finally {
    hideLoading();
  }
}

// ─── PLY / SPZ parsers ────────────────────────────────────────
export async function parsePLY(bytes) {
  const { props, numSplats, dataOffset, stride } = _parsePLYHeader(bytes);
  const data = createSplatData(numSplats);
  const SH_C0 = 0.28209479177387814;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const hasFDC = !!props['f_dc_0'];
  const hasRGB = !!props['red'];
  const px  = props.x,      py  = props.y,      pz  = props.z;
  const ps0 = props.scale_0, ps1 = props.scale_1, ps2 = props.scale_2;
  const pop = props.opacity;
  const pr0 = props.rot_0,  pr1 = props.rot_1,  pr2 = props.rot_2,  pr3 = props.rot_3;
  const pd0 = props.f_dc_0, pd1 = props.f_dc_1, pd2 = props.f_dc_2;
  const prr = props.red,    prg = props.green,   prb = props.blue;

  for (let i = 0; i < numSplats; i++) {
    const base = dataOffset + i * stride;

    data.positions[i*3]   =  _rp(dv, base, px);
    data.positions[i*3+1] = -_rp(dv, base, py);
    data.positions[i*3+2] = -_rp(dv, base, pz);

    // Scale stored as log(scale) in standard 3DGS
    data.scales[i*3]   = Math.max(1e-6, Math.exp(_rp(dv, base, ps0)));
    data.scales[i*3+1] = Math.max(1e-6, Math.exp(_rp(dv, base, ps1)));
    data.scales[i*3+2] = Math.max(1e-6, Math.exp(_rp(dv, base, ps2)));

    // Opacity stored as logit(alpha)
    data.opacities[i] = Math.max(0, Math.min(1, 1 / (1 + Math.exp(-_rp(dv, base, pop)))));

    // Color: prefer SH DC (f_dc), fall back to vertex color (red/green/blue uchar)
    if (hasFDC) {
      data.colors[i*3]   = Math.max(0, Math.min(1, SH_C0 * _rp(dv, base, pd0) + 0.5));
      data.colors[i*3+1] = Math.max(0, Math.min(1, SH_C0 * _rp(dv, base, pd1) + 0.5));
      data.colors[i*3+2] = Math.max(0, Math.min(1, SH_C0 * _rp(dv, base, pd2) + 0.5));
    } else if (hasRGB) {
      data.colors[i*3]   = _rp(dv, base, prr) / 255;
      data.colors[i*3+1] = _rp(dv, base, prg) / 255;
      data.colors[i*3+2] = _rp(dv, base, prb) / 255;
    }

    // Rotation quaternion: rot_0=w, rot_1=x, rot_2=y, rot_3=z
    // Conjugate by 180° around X to match negate-Y-and-Z position transform: (w,x,y,z)→(w,x,-y,-z)
    const qw = _rp(dv, base, pr0), qx = _rp(dv, base, pr1);
    const qy = _rp(dv, base, pr2), qz = _rp(dv, base, pr3);
    const qlen = Math.sqrt(qw*qw + qx*qx + qy*qy + qz*qz);
    if (qlen > 0.01) {
      data.rotations[i*4]   =  qw / qlen;
      data.rotations[i*4+1] =  qx / qlen;
      data.rotations[i*4+2] = -qy / qlen;
      data.rotations[i*4+3] = -qz / qlen;
    } else {
      data.rotations[i*4] = 1;
    }
  }
  return data;
}

function _parsePLYHeader(bytes) {
  // Find "end_header" + following newline(s)
  let dataOffset = 0;
  for (let i = 0; i < bytes.length - 10; i++) {
    if (bytes[i]===101&&bytes[i+1]===110&&bytes[i+2]===100&&bytes[i+3]===95&&
        bytes[i+4]===104&&bytes[i+5]===101&&bytes[i+6]===97&&bytes[i+7]===100&&
        bytes[i+8]===101&&bytes[i+9]===114) {
      let j = i + 10;
      while (j < bytes.length && (bytes[j] === 13 || bytes[j] === 10)) j++;
      dataOffset = j;
      break;
    }
  }
  const headerText = new TextDecoder('ascii').decode(bytes.slice(0, dataOffset));
  const lines = headerText.split('\n').map(l => l.trim()).filter(Boolean);
  const TYPE_SIZES = {
    float:4, double:8,
    int:4, uint:4, int32:4, uint32:4,
    short:2, ushort:2, int16:2, uint16:2,
    char:1, uchar:1, int8:1, uint8:1,
  };
  let numSplats = 0, stride = 0;
  const props = {};
  let inVertex = false;
  for (const line of lines) {
    if (line.startsWith('element vertex')) {
      numSplats = parseInt(line.split(/\s+/)[2]);
      inVertex = true; stride = 0;
    } else if (line.startsWith('element ') && !line.startsWith('element vertex')) {
      inVertex = false;
    } else if (inVertex && line.startsWith('property') && !line.includes('list')) {
      const parts = line.split(/\s+/);
      const type = parts[1], name = parts[2];
      const size = TYPE_SIZES[type] || 4;
      props[name] = { type, offset: stride };
      stride += size;
    }
  }
  return { props, numSplats, dataOffset, stride };
}

function _rp(dv, base, prop) {
  if (!prop) return 0;
  const o = base + prop.offset;
  switch (prop.type) {
    case 'float':            return dv.getFloat32(o, true);
    case 'double':           return dv.getFloat64(o, true);
    case 'uchar': case 'uint8':  return dv.getUint8(o);
    case 'char':  case 'int8':   return dv.getInt8(o);
    case 'ushort': case 'uint16': return dv.getUint16(o, true);
    case 'short':  case 'int16':  return dv.getInt16(o, true);
    case 'uint':   case 'uint32': return dv.getUint32(o, true);
    case 'int':    case 'int32':  return dv.getInt32(o, true);
    default:                 return dv.getFloat32(o, true);
  }
}

export async function parseSPZ(bytes) {
  return decodeSPZ(bytes, createSplatData);
}

// ─── KSplat parser ────────────────────────────────────────────
// Supports all three compression levels (0=float32, 1=float16, 2=uint8-SH).
export async function parseKSplat(bytes) {
  const HEADER_BYTES = 4096;
  const SECTION_BYTES = 1024;
  const dv = new DataView(bytes.buffer);

  const versionMajor = dv.getUint8(0);
  const versionMinor = dv.getUint8(1);
  if (versionMajor !== 0 || versionMinor < 1)
    throw new Error(`Unsupported ksplat version ${versionMajor}.${versionMinor}`);

  const maxSectionCount = dv.getUint32(4, true);
  const compressionLevel = dv.getUint16(20, true);
  if (compressionLevel > 2)
    throw new Error(`Unsupported ksplat compression level ${compressionLevel}`);

  // Layout constants per compression level
  const COMP = [
    { scOff:12, rotOff:24, colOff:40, bSH:4, range:1     },  // level 0: float32
    { scOff:6,  rotOff:12, colOff:20, bSH:2, range:32767 },  // level 1: float16
    { scOff:6,  rotOff:12, colOff:20, bSH:1, range:32767 },  // level 2: uint8 SH
  ];
  const SH_COMPS = { 0:0, 1:9, 2:24, 3:45 };
  const c = COMP[compressionLevel];

  const fromHalf = h => {
    const s = (h >> 15) & 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
    if (e === 0)  return (s ? -1 : 1) * 2 ** -14 * (m / 1024);
    if (e === 31) return m ? NaN : (s ? -Infinity : Infinity);
    return (s ? -1 : 1) * 2 ** (e - 15) * (1 + m / 1024);
  };

  // Count total splats
  let totalSplats = 0;
  for (let s = 0; s < maxSectionCount; s++)
    totalSplats += dv.getUint32(HEADER_BYTES + s * SECTION_BYTES, true);

  const data = createSplatData(totalSplats);
  let sectionBase = HEADER_BYTES + maxSectionCount * SECTION_BYTES;
  let gi = 0;

  for (let sec = 0; sec < maxSectionCount; sec++) {
    const sh = HEADER_BYTES + sec * SECTION_BYTES;
    const splatCount    = dv.getUint32(sh,      true);
    const maxSplatCount = dv.getUint32(sh + 4,  true);
    const bucketSize    = dv.getUint32(sh + 8,  true);
    const bucketCount   = dv.getUint32(sh + 12, true);
    const bucketBlockSize    = dv.getFloat32(sh + 16, true);
    const bucketStorageBytes = dv.getUint16(sh + 20, true);
    const scaleRange    = dv.getUint32(sh + 24, true) || c.range;
    const fullBuckets   = dv.getUint32(sh + 32, true);
    const partialBuckets = dv.getUint32(sh + 36, true);
    const shDegree      = dv.getUint16(sh + 40, true);
    const shComps       = SH_COMPS[shDegree] ?? 0;

    const bytesPerSplat = c.colOff + 4 + shComps * c.bSH;
    const metaBytes     = partialBuckets * 4;
    const bucketsBytes  = bucketStorageBytes * bucketCount + metaBytes;
    const scaleFactor   = bucketBlockSize / 2 / scaleRange;

    const dataBase   = sectionBase + bucketsBytes;
    const bucketsBase = sectionBase + metaBytes;

    const splatBuf  = new DataView(bytes.buffer, dataBase, bytesPerSplat * maxSplatCount);
    const bucketArr = new Float32Array(bytes.buffer, bucketsBase, bucketCount * 3);
    const partialLens = new Uint32Array(bytes.buffer, sectionBase, partialBuckets);

    const fullSplats = fullBuckets * bucketSize;
    let pbi = fullBuckets, pbb = fullSplats;

    for (let i = 0; i < splatCount; i++, gi++) {
      const o = i * bytesPerSplat;

      // Determine bucket for compressed position decoding
      let bi = 0;
      if (compressionLevel > 0) {
        if (i < fullSplats) {
          bi = Math.floor(i / bucketSize);
        } else {
          const bl = partialLens[pbi - fullBuckets];
          if (i >= pbb + bl) { pbb += bl; pbi++; }
          bi = pbi;
        }
      }

      const x = compressionLevel === 0 ? splatBuf.getFloat32(o,   true) : (splatBuf.getUint16(o,   true) - scaleRange) * scaleFactor + bucketArr[3*bi];
      const y = compressionLevel === 0 ? splatBuf.getFloat32(o+4, true) : (splatBuf.getUint16(o+2, true) - scaleRange) * scaleFactor + bucketArr[3*bi+1];
      const z = compressionLevel === 0 ? splatBuf.getFloat32(o+8, true) : (splatBuf.getUint16(o+4, true) - scaleRange) * scaleFactor + bucketArr[3*bi+2];

      const sx = compressionLevel === 0 ? splatBuf.getFloat32(o + c.scOff,   true) : fromHalf(splatBuf.getUint16(o + c.scOff,   true));
      const sy = compressionLevel === 0 ? splatBuf.getFloat32(o + c.scOff+4, true) : fromHalf(splatBuf.getUint16(o + c.scOff+2, true));
      const sz = compressionLevel === 0 ? splatBuf.getFloat32(o + c.scOff+8, true) : fromHalf(splatBuf.getUint16(o + c.scOff+4, true));

      // Rotation stored as (W, X, Y, Z) in the ksplat file
      const qw = compressionLevel === 0 ? splatBuf.getFloat32(o + c.rotOff,    true) : fromHalf(splatBuf.getUint16(o + c.rotOff,   true));
      const qx = compressionLevel === 0 ? splatBuf.getFloat32(o + c.rotOff+4,  true) : fromHalf(splatBuf.getUint16(o + c.rotOff+2, true));
      const qy = compressionLevel === 0 ? splatBuf.getFloat32(o + c.rotOff+8,  true) : fromHalf(splatBuf.getUint16(o + c.rotOff+4, true));
      const qz = compressionLevel === 0 ? splatBuf.getFloat32(o + c.rotOff+12, true) : fromHalf(splatBuf.getUint16(o + c.rotOff+6, true));

      const r  = splatBuf.getUint8(o + c.colOff)   / 255;
      const g  = splatBuf.getUint8(o + c.colOff+1) / 255;
      const b  = splatBuf.getUint8(o + c.colOff+2) / 255;
      const al = splatBuf.getUint8(o + c.colOff+3) / 255;

      data.positions[gi*3] = x;  data.positions[gi*3+1] = -y;  data.positions[gi*3+2] = -z;
      data.scales[gi*3]    = Math.max(1e-6, sx);
      data.scales[gi*3+1]  = Math.max(1e-6, sy);
      data.scales[gi*3+2]  = Math.max(1e-6, sz);
      // Conjugate by 180° around X: (w,x,y,z)→(w,x,-y,-z)
      data.rotations[gi*4]   = qw; data.rotations[gi*4+1] = qx;
      data.rotations[gi*4+2] = -qy; data.rotations[gi*4+3] = -qz;
      if (qw*qw + qx*qx + qy*qy + qz*qz < 0.0001) {
        data.rotations[gi*4] = 1; data.rotations[gi*4+1] = data.rotations[gi*4+2] = data.rotations[gi*4+3] = 0;
      }
      data.colors[gi*3]    = r;  data.colors[gi*3+1]  = g;  data.colors[gi*3+2]  = b;
      data.opacities[gi]   = al;
    }

    sectionBase += bucketsBytes + bytesPerSplat * maxSplatCount;
  }

  return data;
}

// ─── GLB (glTF binary) reference-mesh load/export ─────────────
// Imported as a plain THREE.Object3D layer alongside splat layers — useful for
// reference geometry (e.g. a scan's proxy mesh) rather than as Gaussian splat data.
export async function loadGlbMesh(bytes) {
  const loader = new GLTFLoader();
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const gltf = await loader.parseAsync(buf, '');
  return gltf.scene;
}

// ─── Blueprint / collision GLB naming convention ──────────────
// A GLB whose filename contains "_blueprint" or "_collision" is treated as a
// color-coded overlay: every mesh inside it must be named exactly one of the
// allowed set for that kind, and gets flat-colored by type. Anything that
// doesn't match to the letter is colored grey and flagged via toast — the
// mesh still imports, it's just visually marked as unrecognized.
export const BLUEPRINT_NAMES = ['bp_walls', 'bp_floor', 'bp_lines', 'bp_obstacles', 'bp_glasses'];
export const COLLISION_NAMES = ['col_walls', 'col_floor', 'col_lines'];
// Same hues as the original pure-primary palette, just toned down — S:70%
// L:55% instead of fully saturated — so long blueprint/collision editing
// sessions are easier on the eyes without losing per-type color identity.
export const TYPE_COLORS = {
  floor:     0x6D797D, // blue
  walls:     0xFC5C84, // red
  lines:     0xFCF25D, // yellow
  obstacles: 0xA77682, // purple
  glasses:   0x5DD4FC, // cyan
};
const UNRECOGNIZED_COLOR = 0xFF0000; // grey

function applyBlueprintColoring(object3D, baseName) {
  const lower = baseName.toLowerCase();
  const isBlueprint = lower.includes('_blueprint');
  const isCollision = lower.includes('_collision');
  if (!isBlueprint && !isCollision) return;

  const validNames = isBlueprint ? BLUEPRINT_NAMES : COLLISION_NAMES;
  const unrecognized = [];

  object3D.traverse(child => {
    if (!child.isMesh) return;

    const valid = validNames.includes(child.name);
    const type  = child.name.replace(/^(bp_|col_)/, '');
    const color = valid ? (TYPE_COLORS[type] ?? UNRECOGNIZED_COLOR) : UNRECOGNIZED_COLOR;
    if (!valid) unrecognized.push(child.name || '(unnamed mesh)');

    const oldMats = Array.isArray(child.material) ? child.material : [child.material];
    oldMats.forEach(m => m?.dispose?.());
    // The scene has no lights (splats self-shade and never needed any), so a lit
    // material like MeshStandardMaterial would render solid black. MeshBasicMaterial
    // is unlit and shows the flat color directly — also the right look for a
    // color-coded blueprint overlay.
    child.material = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide });
  });

  if (unrecognized.length) {
    showToast(`${unrecognized.join(', ')} not recognized on glb import`, 'error', 5000);
  }
}

// Bakes the layer's full transform into the geometry of every mesh in the
// hierarchy (so the exported GLB has an identity root transform), matching how
// PLY/SPZ export already bakes the layer's matrixWorld into the splat data
// rather than relying on an external transform.
export async function exportGlbWithTransform(object3D) {
  const clone = object3D.clone(true);
  clone.updateMatrixWorld(true);
  clone.traverse(obj => {
    if (obj.isMesh && obj.geometry) {
      obj.geometry = obj.geometry.clone();
      obj.geometry.applyMatrix4(obj.matrixWorld);
    }
  });
  clone.traverse(obj => {
    obj.position.set(0, 0, 0);
    obj.quaternion.identity();
    obj.scale.set(1, 1, 1);
  });
  const exporter = new GLTFExporter();
  return exporter.parseAsync(clone, { binary: true });
}

export function createSplatData(n) {
  return {
    numSplats: n,
    positions: new Float32Array(n * 3),
    scales:    new Float32Array(n * 3),
    rotations: new Float32Array(n * 4),
    colors:    new Float32Array(n * 3),
    opacities: new Float32Array(n),
    selection: new Uint8Array(n),  // 0=unselected, 1=selected
  };
}

// ─── Decompose a Matrix4 into reusable scale+rotation components ─
function _decomposeTransform(mat) {
  if (!mat) return null;
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  mat.decompose(p, q, s);
  return { q, sx: s.x, sy: s.y, sz: s.z };
}

// Apply decomposed rotation (q) to the splat's quaternion (stored as w,x,y,z).
// Returns [qw, qx, qy, qz] in the internal convention.
function _applyRotation(q, rw, rx, ry, rz) {
  // premultiply: q * splatQuat  (apply splat-local rotation first, then world rotation)
  return [
    q.w*rw - q.x*rx - q.y*ry - q.z*rz,
    q.w*rx + q.x*rw + q.y*rz - q.z*ry,
    q.w*ry - q.x*rz + q.y*rw + q.z*rx,
    q.w*rz + q.x*ry - q.y*rx + q.z*rw,
  ];
}

// ─── Build PLY bytes from SplatData ───────────────────────────
export function buildPLYBytes(data, layerTransform, highlightSelected = false, forExport = false, layerOpacity = 1) {
  const SH_C0 = 0.28209479177387814;
  const n = data.numSplats;

  const header = [
    'ply',
    'format binary_little_endian 1.0',
    `element vertex ${n}`,
    'property float x', 'property float y', 'property float z',
    'property float nx', 'property float ny', 'property float nz',
    'property float f_dc_0', 'property float f_dc_1', 'property float f_dc_2',
    'property float opacity',
    'property float scale_0', 'property float scale_1', 'property float scale_2',
    'property float rot_0', 'property float rot_1', 'property float rot_2', 'property float rot_3',
    'end_header', ''
  ].join('\n');

  const headerBytes = new TextEncoder().encode(header);
  const FLOATS = 17;
  const dataBuf = new ArrayBuffer(n * FLOATS * 4);
  const dv = new DataView(dataBuf);

  const mat  = layerTransform || null;
  const xfrm = _decomposeTransform(mat);
  const _v   = new THREE.Vector3();

  for (let i = 0; i < n; i++) {
    let o = i * FLOATS * 4;

    // Position — full matrix transform; negate Y/Z only when exporting to COLMAP file
    _v.set(data.positions[i*3], data.positions[i*3+1], data.positions[i*3+2]);
    if (mat) _v.applyMatrix4(mat);
    dv.setFloat32(o, _v.x,                   true); o+=4;
    dv.setFloat32(o, forExport ? -_v.y : _v.y, true); o+=4;
    dv.setFloat32(o, forExport ? -_v.z : _v.z, true); o+=4;
    dv.setFloat32(o, 0, true); o+=4; // nx
    dv.setFloat32(o, 0, true); o+=4; // ny
    dv.setFloat32(o, 0, true); o+=4; // nz

    let r, g, b;
    if (highlightSelected && data.selection?.[i]) {
      r = 1; g = 1; b = 0; // bright yellow for selected splats
    } else {
      r = data.colors[i*3]; g = data.colors[i*3+1]; b = data.colors[i*3+2];
    }
    dv.setFloat32(o, (r - 0.5) / SH_C0, true); o+=4;
    dv.setFloat32(o, (g - 0.5) / SH_C0, true); o+=4;
    dv.setFloat32(o, (b - 0.5) / SH_C0, true); o+=4;

    const alpha = Math.max(1e-4, Math.min(1-1e-4, data.opacities[i] * layerOpacity));
    dv.setFloat32(o, Math.log(alpha / (1 - alpha)), true); o+=4;

    // Scale — multiply by layer scale factors
    const msx = xfrm ? xfrm.sx : 1, msy = xfrm ? xfrm.sy : 1, msz = xfrm ? xfrm.sz : 1;
    dv.setFloat32(o, Math.log(Math.max(1e-6, data.scales[i*3]   * msx)), true); o+=4;
    dv.setFloat32(o, Math.log(Math.max(1e-6, data.scales[i*3+1] * msy)), true); o+=4;
    dv.setFloat32(o, Math.log(Math.max(1e-6, data.scales[i*3+2] * msz)), true); o+=4;

    // Rotation — compose layer rotation; negate qy/qz only when exporting to COLMAP file
    let [qw, qx, qy, qz] = [data.rotations[i*4], data.rotations[i*4+1], data.rotations[i*4+2], data.rotations[i*4+3]];
    if (xfrm) [qw, qx, qy, qz] = _applyRotation(xfrm.q, qw, qx, qy, qz);
    dv.setFloat32(o, qw,                    true); o+=4;
    dv.setFloat32(o, qx,                    true); o+=4;
    dv.setFloat32(o, forExport ? -qy : qy,  true); o+=4;
    dv.setFloat32(o, forExport ? -qz : qz,  true); o+=4;
  }

  const result = new Uint8Array(headerBytes.length + dataBuf.byteLength);
  result.set(headerBytes);
  result.set(new Uint8Array(dataBuf), headerBytes.length);
  return result;
}

// ─── Build SPZ bytes from SplatData ───────────────────────────
export async function buildSPZBytes(data, layerTransform, layerOpacity = 1) {
  const n = data.numSplats;
  const writer = new SpzWriter(n);
  const mat  = layerTransform || null;
  const xfrm = _decomposeTransform(mat);
  const _v   = new THREE.Vector3();

  for (let i = 0; i < n; i++) {
    // Position — convert back to COLMAP (negate Y and Z)
    _v.set(data.positions[i*3], data.positions[i*3+1], data.positions[i*3+2]);
    if (mat) _v.applyMatrix4(mat);
    writer.setCenter(i, _v.x, -_v.y, -_v.z);

    writer.setAlpha(i, Math.max(1e-4, Math.min(1-1e-4, data.opacities[i] * layerOpacity)));
    writer.setRgb(i, data.colors[i*3], data.colors[i*3+1], data.colors[i*3+2]);

    // Scale
    const msx = xfrm ? xfrm.sx : 1, msy = xfrm ? xfrm.sy : 1, msz = xfrm ? xfrm.sz : 1;
    writer.setScale(i, data.scales[i*3] * msx, data.scales[i*3+1] * msy, data.scales[i*3+2] * msz);

    // Rotation — convert back to COLMAP (negate qy and qz); SPZ order: x,y,z,w
    let [qw, qx, qy, qz] = [data.rotations[i*4], data.rotations[i*4+1], data.rotations[i*4+2], data.rotations[i*4+3]];
    if (xfrm) [qw, qx, qy, qz] = _applyRotation(xfrm.q, qw, qx, qy, qz);
    writer.setQuat(i, qx, -qy, -qz, qw);
  }
  return writer.finalize();
}

// ─── Export helpers ───────────────────────────────────────────
async function exportE57() {
  const layer=app.layers.getActive();
  if(!layer?.data?.numSplats) return showToast('Choose a splat layer to export','error');
  showLoading('Writing E57 point cloud…');
  let worker;
  try {
    layer.mesh.updateMatrixWorld(true);
    worker=new Worker(new URL('./E57Worker.js',import.meta.url),{type:'module'});
    const bytes=await new Promise((resolve,reject)=>{
      worker.onerror=e=>reject(Error(e.message || 'E57 writer failed'));
      worker.onmessage=({data})=>data.error?reject(Error(data.error)):resolve(data.bytes);
      worker.postMessage({export:{positions:layer.data.positions,colors:computeEffectiveColors(layer),
        matrix:layer.mesh.matrixWorld.elements}});
    });
    downloadBlob(bytes,layer.name+'.e57','application/octet-stream');
    showToast('Exported Z-up point positions and RGB colors','success');
  } catch(e) {showToast('Export failed. '+e.message,'error');}
  finally {worker?.terminate();hideLoading();}
}

async function exportActive(fmt) {
  const layer = app.layers.getActive();
  if (!layer || !layer.data) { showToast('No active layer to export', 'error'); return; }
  showLoading(`Exporting ${fmt.toUpperCase()}…`);
  try {
    layer.mesh?.updateMatrixWorld(true);
    const mat = layer.mesh?.matrixWorld || null;
    const lopacity = layer.opacity ?? 1;
    // Export bakes the adjustment stack in (WYSIWYG) — the layer's own data stays untouched.
    const colors = computeEffectiveColors(layer);
    const data = colors === layer.data.colors ? layer.data : { ...layer.data, colors };
    let bytes;
    if (fmt === 'ply') bytes = buildPLYBytes(data, mat, false, true, lopacity);
    else               bytes = await buildSPZBytes(data, mat, lopacity);
    downloadBlob(bytes, `${layer.name}.${fmt}`, fmt === 'ply' ? 'application/octet-stream' : 'application/octet-stream');
    showToast(`Exported ${layer.data.numSplats.toLocaleString()} splats`, 'success');
  } catch(e) { showToast(`Export failed: ${e.message}`, 'error'); console.error(e); }
  finally { hideLoading(); }
}

async function exportGlbActive() {
  const layer = app.layers.getActive();
  if (!layer?.isMesh || !layer.mesh) { showToast('No GLB layer active', 'error'); return; }
  showLoading('Exporting GLB…');
  try {
    const glb = await exportGlbWithTransform(layer.mesh);
    downloadBlob(glb, `${layer.name}.glb`, 'model/gltf-binary');
    showToast('Exported GLB', 'success');
  } catch(e) { showToast(`Export failed: ${e.message}`, 'error'); console.error(e); }
  finally { hideLoading(); }
}

// Both blueprint exports regenerate geometry from the layer's retained
// `blueprintData` (see openBlueprintPanel) rather than exporting the live preview
// mesh directly. Blueprint and Collision are fully separate workflows (see
// BlueprintTool.js) — a plan's own blueprintData.workflow decides which naming
// convention it can produce, so a Blueprint plan can only export as Blueprint and a
// Collision plan can only export as Collision; each function below rejects the other.
async function exportBlueprintGlb() {
  const layer = app.layers.getActive();
  showLoading('Exporting Blueprint GLB…');
  try {
    const glb = await buildBlueprintGlbBytes(layer);
    downloadBlob(glb, `${layer.name}_blueprint.glb`, 'model/gltf-binary');
    showToast('Exported Blueprint GLB', 'success');
  } catch(e) { showToast(`Export failed: ${e.message}`, 'error'); console.error(e); }
  finally { hideLoading(); }
}

async function exportCollisionGlb() {
  const layer = app.layers.getActive();
  showLoading('Exporting Collision GLB…');
  try {
    const glb = await buildCollisionGlbBytes(layer);
    downloadBlob(glb, `${layer.name}_collision.glb`, 'model/gltf-binary');
    showToast('Exported Collision GLB', 'success');
  } catch(e) { showToast(`Export failed: ${e.message}`, 'error'); console.error(e); }
  finally { hideLoading(); }
}

// Builds Blueprint/Collision GLB bytes for an EXPLICIT layer (not necessarily the
// active one) — shared by the File-menu commands above and ExportPackagePanel, so
// the package export can target whichever layer the user picked in its dropdowns.
export async function buildBlueprintGlbBytes(layer) {
  if (!layer?.blueprintData) throw new Error('Layer is not a Blueprint layer');
  if ((layer.blueprintData.workflow || 'blueprint') !== 'blueprint') {
    throw new Error('This layer is a Collision plan — use Export Collision GLB instead');
  }
  const group = regenerateBlueprintGeometry(layer.blueprintData, layer.mesh);
  if (!group) throw new Error('Blueprint plan has no geometry to export');
  return exportGlbWithTransform(group);
}

export async function buildCollisionGlbBytes(layer) {
  if (!layer?.blueprintData) throw new Error('Layer is not a Collision layer');
  if (layer.blueprintData.workflow !== 'collision') {
    throw new Error('This layer is a Blueprint plan — use Export Blueprint GLB instead');
  }
  const group = regenerateBlueprintGeometry(layer.blueprintData, layer.mesh);
  if (!group) throw new Error('Collision plan has no geometry to export');
  return exportGlbWithTransform(group);
}

// Regenerates a bp_*/col_* group from retained blueprint data without disturbing
// the live BlueprintTool draft (thickness/direction/lines/workflow are swapped in,
// built, swapped back). Which naming convention comes out is decided entirely by
// blueprintData.workflow, not by a caller-chosen mode.
export function regenerateBlueprintGeometry(blueprintData, mesh = null) {
  const bp = app.blueprint;
  const saved = { lines: bp.lines, thickness: bp.thickness, direction: bp.direction, workflow: bp.workflow };
  try {
    Object.assign(bp, { lines: blueprintData.lines, thickness: blueprintData.thickness,
      direction: blueprintData.direction, workflow: blueprintData.workflow || 'blueprint' });
    const group = bp.buildGeometry();
    if (group && mesh) {
      group.position.copy(mesh.position);
      group.quaternion.copy(mesh.quaternion);
      group.scale.copy(mesh.scale);
      group.updateMatrixWorld(true);
    }
    return group;
  } finally {
    Object.assign(bp, saved);
  }
}

async function exportMerged(fmt) {
  const visible = app.layers.getVisibleLayers();
  if (!visible.length) { showToast('No visible layers', 'error'); return; }
  showLoading('Merging layers…');
  try {
    // Each source layer's adjustment stack is baked into the merge (WYSIWYG export).
    const merged = mergeSplatData(visible.map(l => app.layers._mergeSource(l)));
    let bytes;
    if (fmt === 'ply') bytes = buildPLYBytes(merged, null, false, true);
    else               bytes = await buildSPZBytes(merged, null);
    downloadBlob(bytes, `merged.${fmt}`, 'application/octet-stream');
    showToast(`Exported merged: ${merged.numSplats.toLocaleString()} splats`, 'success');
  } catch(e) { showToast(`Export failed: ${e.message}`, 'error'); console.error(e); }
  finally { hideLoading(); }
}

export function mergeSplatData(sources) {
  const total = sources.reduce((s, x) => s + x.data.numSplats, 0);
  const merged = createSplatData(total);
  let offset = 0;
  const _v = new THREE.Vector3();

  for (const { data, mat, opacity } of sources) {
    const n = data.numSplats;
    const lopacity = opacity ?? 1;
    // Decompose once per source layer — avoids per-splat Matrix4.decompose
    const xfrm = _decomposeTransform(mat);
    const msx = xfrm ? xfrm.sx : 1, msy = xfrm ? xfrm.sy : 1, msz = xfrm ? xfrm.sz : 1;

    for (let i = 0; i < n; i++) {
      const j = offset + i;

      // Position — full world transform
      _v.set(data.positions[i*3], data.positions[i*3+1], data.positions[i*3+2]);
      if (mat) _v.applyMatrix4(mat);
      merged.positions[j*3] = _v.x; merged.positions[j*3+1] = _v.y; merged.positions[j*3+2] = _v.z;

      // Scale — multiply by layer's scale factors
      merged.scales[j*3]   = data.scales[i*3]   * msx;
      merged.scales[j*3+1] = data.scales[i*3+1] * msy;
      merged.scales[j*3+2] = data.scales[i*3+2] * msz;

      // Rotation — compose layer rotation with splat rotation
      let [qw, qx, qy, qz] = [data.rotations[i*4], data.rotations[i*4+1], data.rotations[i*4+2], data.rotations[i*4+3]];
      if (xfrm) [qw, qx, qy, qz] = _applyRotation(xfrm.q, qw, qx, qy, qz);
      merged.rotations[j*4]   = qw; merged.rotations[j*4+1] = qx;
      merged.rotations[j*4+2] = qy; merged.rotations[j*4+3] = qz;

      merged.colors[j*3]   = data.colors[i*3]; merged.colors[j*3+1] = data.colors[i*3+1]; merged.colors[j*3+2] = data.colors[i*3+2];
      merged.opacities[j]  = data.opacities[i] * lopacity;
    }
    offset += n;
  }
  return merged;
}

// ─── Download blob ────────────────────────────────────────────
export function downloadBlob(data, filename, mime) {
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ─── Project save / load (.sshot) ────────────────────────────
// Binary format:
//   [4] magic "SSHT"  [4] version=1  [4] JSON length (unpadded, uint32LE)
//   [jsonLen + 0-3 pad bytes to align to 4]
//   Per layer with data (in dataIndex order):
//     [4] numSplats  [n*12] positions  [n*12] scales  [n*16] rotations
//     [n*12] colors  [n*4] opacities  [n] selection  [0-3 pad bytes]

const _SSHOT_MAGIC = 0x54485353; // "SSHT" little-endian

function saveProject() {
  const lm = app.layers;
  if (!lm._layers.length) { showToast('No layers to save', 'error'); return; }

  // Plain GLB reference-mesh imports aren't persisted by the .sshot format yet —
  // skip them rather than writing a broken entry, and tell the user so it isn't a
  // silent loss. Blueprint layers ARE persisted (their editable line data, not the
  // baked geometry — regenerated fresh on load, exactly like Export Blueprint/
  // Collision already do) so that workflow stays non-destructive across save/reload.
  const hasUnsavedMeshLayers = lm._layers.some(l => l.isMesh && !l.blueprintData);

  // Build JSON metadata
  const dataLayers = [];
  let dataIdx = 0;
  const meta = {
    version: 1,
    activeId: lm._active,
    layers: lm._layers.filter(l => !l.isMesh || l.blueprintData).map(l => {
      const base = {
        id: l.id, name: l.name,
        visible: l.visible, locked: l.locked,
        parentId: l.parentId ?? null, isGroup: !!l.isGroup,
        pivot: l.pivot ?? null,
      };
      if (l.isGroup) return { ...base, expanded: !!l.expanded };

      const meshTransform = l.mesh ? {
        px: l.mesh.position.x,   py: l.mesh.position.y,   pz: l.mesh.position.z,
        qx: l.mesh.quaternion.x, qy: l.mesh.quaternion.y,
        qz: l.mesh.quaternion.z, qw: l.mesh.quaternion.w,
        sx: l.mesh.scale.x,      sy: l.mesh.scale.y,      sz: l.mesh.scale.z,
      } : null;

      if (l.isMesh) {
        // Blueprint layer: save the editable source (lines/thickness/direction —
        // plain JSON-safe data), not the mesh itself.
        return { ...base, isBlueprint: true, opacity: l.opacity, meshTransform, blueprintData: l.blueprintData };
      }

      const entry = {
        ...base,
        format: l.format ?? 'ply',
        opacity: l.opacity ?? 1,
        blendMode: l.blendMode ?? 'normal',
        pointsColor: l.pointsColor ?? '#ffffff',
        pointsOpacity: l.pointsOpacity ?? 1,
        adjustments: l.adjustments ?? [],
        meshTransform,
      };
      if (l.data?.numSplats > 0) { entry.dataIndex = dataIdx++; dataLayers.push(l); }
      return entry;
    }),
  };

  const jsonRaw  = new TextEncoder().encode(JSON.stringify(meta));
  const jsonPad  = (4 - jsonRaw.length % 4) % 4;
  const jsonFull = jsonRaw.length + jsonPad;

  // Pre-compute buffer size
  let bodySize = 0;
  for (const l of dataLayers) {
    const n = l.data.numSplats;
    bodySize += 4 + n * 56 + n + (4 - n % 4) % 4;
    // numSplats(4) + floats(pos3+sc3+rot4+col3+opa1 = 14 * 4 = 56 bytes/splat) + selection(n) + pad
  }

  const buf  = new ArrayBuffer(12 + jsonFull + bodySize);
  const view = new DataView(buf);
  const u8   = new Uint8Array(buf);

  view.setUint32(0, _SSHOT_MAGIC,      true);
  view.setUint32(4, 1,                 true);  // version
  view.setUint32(8, jsonRaw.length,    true);  // unpadded JSON length
  u8.set(jsonRaw, 12);

  let off = 12 + jsonFull;
  for (const l of dataLayers) {
    const d = l.data, n = d.numSplats;
    view.setUint32(off, n, true); off += 4;
    new Float32Array(buf, off, n * 3).set(d.positions);  off += n * 12;
    new Float32Array(buf, off, n * 3).set(d.scales);     off += n * 12;
    new Float32Array(buf, off, n * 4).set(d.rotations);  off += n * 16;
    new Float32Array(buf, off, n * 3).set(d.colors);     off += n * 12;
    new Float32Array(buf, off, n    ).set(d.opacities);  off += n * 4;
    u8.set(d.selection, off);
    off += n + (4 - n % 4) % 4;
  }

  const ts   = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-');
  const fname = `project_${ts}.sshot`;
  downloadBlob(new Uint8Array(buf), fname, 'application/octet-stream');
  showToast(`Saved: ${fname}`, 'success');
  if (hasUnsavedMeshLayers) showToast('Note: imported GLB reference layers are not saved in projects yet', 'info', 4000);
}

export async function loadProject(u8) {
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.byteLength < 12 || view.getUint32(0, true) !== _SSHOT_MAGIC)
    throw new Error('Not a Splatshot project file (.sshot)');
  const version = view.getUint32(4, true);
  if (version !== 1) throw new Error(`Unsupported project version ${version}`);

  const jsonLen  = view.getUint32(8, true);
  const jsonPad  = (4 - jsonLen % 4) % 4;
  const meta     = JSON.parse(new TextDecoder().decode(u8.slice(12, 12 + jsonLen)));
  let off        = 12 + jsonLen + jsonPad;

  if (!Array.isArray(meta.layers) || new Set(meta.layers.map(l => l.id)).size !== meta.layers.length)
    throw new Error('Invalid project layer list');

  // Read binary chunks indexed by dataIndex
  const chunks = [];
  for (const s of meta.layers) {
    if (s.isGroup || s.dataIndex === undefined) continue;
    if (s.dataIndex !== chunks.length) throw new Error('Invalid project data index');
    const n = view.getUint32(off, true); off += 4;
    if (off + n * 57 > u8.byteLength) throw new Error('Truncated project data');
    // Use absolute byte offsets into u8.buffer; .slice() copies so each array owns its memory
    const ab = u8.buffer, bo = u8.byteOffset;
    const positions = new Float32Array(ab, bo + off, n * 3).slice(); off += n * 12;
    const scales    = new Float32Array(ab, bo + off, n * 3).slice(); off += n * 12;
    const rotations = new Float32Array(ab, bo + off, n * 4).slice(); off += n * 16;
    const colors    = new Float32Array(ab, bo + off, n * 3).slice(); off += n * 12;
    const opacities = new Float32Array(ab, bo + off, n    ).slice(); off += n * 4;
    const selection = u8.slice(off, off + n); off += n + (4 - n % 4) % 4;
    chunks[s.dataIndex] = { numSplats: n, positions, scales, rotations, colors, opacities, selection };
  }

  // Stage new resources independently. A failed parse or GPU upload must
  // leave the open project and its undo history usable.
  if (app.undo._busy) throw new Error('Wait for the current edit to finish');
  _fpCancelCb?.();
  const incoming = new LayerManager(app);
  let maxId = 0;
  app.undo._busy = true;
  try {
    for (const s of meta.layers) {
      let layer;
      if (typeof s.id !== 'string') throw new Error('Invalid project layer ID');
      const idNum = parseInt(s.id?.replace('layer_', '') ?? '0', 10);
      if (!isNaN(idNum) && idNum > maxId) maxId = idNum;

      if (s.isGroup) {
        layer = new LayerGroup(s.name);
        layer.expanded = s.expanded ?? true;
      } else if (s.isBlueprint) {
        layer = new MeshLayer(s.name, null, null);
        layer.blueprintData = s.blueprintData;
        layer.opacity = s.opacity ?? 1;
      } else {
        const data = s.dataIndex !== undefined ? chunks[s.dataIndex] : createSplatData(0);
        layer = new Layer(s.name, data, s.format ?? 'ply');
        layer.opacity       = s.opacity       ?? 1;
        layer.blendMode     = s.blendMode     ?? 'normal';
        layer.pointsColor   = s.pointsColor   ?? layer.pointsColor;
        layer.pointsOpacity = s.pointsOpacity ?? 1;
        layer.adjustments   = s.adjustments   ?? [];
      }
      layer.id       = s.id;
      layer.visible  = s.visible;
      layer.locked   = s.locked;
      layer.parentId = s.parentId ?? null;
      layer.pivot = s.pivot ?? null;
      layer._app     = app;
      incoming._layers.push(layer);
    }

    // Build all meshes in parallel
    await Promise.all(
      incoming._layers
        .filter(l => !l.isGroup && l.data?.numSplats > 0)
        .map(l => l.buildMesh())
    );

    // Regenerate blueprint layer meshes from their restored line data (synchronous —
    // same buildGeometry() the live tool and Export Blueprint/Collision already use).
    for (const l of incoming._layers) {
      if (!l.isMesh || !l.blueprintData) continue;
      const group = regenerateBlueprintGeometry(l.blueprintData);
      if (group) { l.mesh = group; app.scene.add(group); l.mesh.visible = l.visible; l.setOpacity(l.opacity); }
    }

    // Apply mesh transforms after meshes are built
    for (const s of meta.layers) {
      if (s.isGroup || !s.meshTransform) continue;
      const l = incoming.getById(s.id);
      if (!l?.mesh) continue;
      const t = s.meshTransform;
      l.mesh.position.set(t.px, t.py, t.pz);
      l.mesh.quaternion.set(t.qx, t.qy, t.qz, t.qw);
      l.mesh.scale.set(t.sx, t.sy, t.sz);
      l.mesh.updateMatrixWorld();
    }
  } catch (error) {
    for (const layer of incoming.layers) layer.dispose();
    throw error;
  } finally {
    app.undo._busy = false;
  }

  bumpIdCounter(maxId);
  app.layers.clearAll();
  app.blueprint.clear();
  app.layers._layers = incoming.layers;
  app.layers.syncVisibility();
  app.layers.setActive(app.layers.getById(meta.activeId)?.id ?? incoming.layers[0]?.id ?? null);
  app.undo.clear();
  _didFirstImportReset = !!incoming.layers.length;
  app.ui.renderLayers();
  rebuildPointsDisplay();
  app.layers._updateStatus();
  fitView();
  app.renderer?.setDirty?.();
  showToast('Project loaded', 'success');
}

// ─── Filter operations ────────────────────────────────────────
function _applyFilterData(d, type, params) {
  const n = d.numSplats;
  switch (type) {
    case 'invert':
      for (let i = 0; i < n*3; i++) d.colors[i] = 1 - d.colors[i];
      break;
    case 'desaturate':
      for (let i = 0; i < n; i++) {
        const lum = 0.2126*d.colors[i*3] + 0.7152*d.colors[i*3+1] + 0.0722*d.colors[i*3+2];
        d.colors[i*3] = d.colors[i*3+1] = d.colors[i*3+2] = lum;
      }
      break;
    case 'remove-transparent':
      removeLowOpacity(d, params.threshold ?? 0.01);
      break;
    case 'brightness-contrast': {
      const b = (params.brightness ?? 0) / 100;
      const c = (params.contrast ?? 0) / 100;
      const cf = (259*(c*255+255))/(255*(259-c*255));
      for (let i = 0; i < n*3; i++) {
        let v = d.colors[i] + b;
        v = cf * (v - 0.5) + 0.5;
        d.colors[i] = Math.max(0, Math.min(1, v));
      }
      break;
    }
    case 'hue-saturation': {
      const hShift = (params.hue ?? 0) / 360;
      const sFactor = 1 + (params.saturation ?? 0) / 100;
      const lOffset = (params.lightness ?? 0) / 100;
      for (let i = 0; i < n; i++) {
        let [h,s,l] = rgb2hsl(d.colors[i*3], d.colors[i*3+1], d.colors[i*3+2]);
        h = (h + hShift) % 1;
        s = Math.max(0, Math.min(1, s * sFactor));
        l = Math.max(0, Math.min(1, l + lOffset));
        const [r,g,b] = hsl2rgb(h,s,l);
        d.colors[i*3] = r; d.colors[i*3+1] = g; d.colors[i*3+2] = b;
      }
      break;
    }
    case 'trim-outliers':
      trimOutliers(d, params.stddevs ?? 3);
      break;
    case 'color-balance': {
      const cr = (params['cyan-red']      ?? 0) / 100;
      const mg = (params['magenta-green'] ?? 0) / 100;
      const yb = (params['yellow-blue']   ?? 0) / 100;
      for (let i = 0; i < n; i++) {
        d.colors[i*3]   = Math.max(0, Math.min(1, d.colors[i*3]   + cr));
        d.colors[i*3+1] = Math.max(0, Math.min(1, d.colors[i*3+1] + mg));
        d.colors[i*3+2] = Math.max(0, Math.min(1, d.colors[i*3+2] + yb));
      }
      break;
    }
  }
}

export function applyFilter(type, params = {}) {
  const layer = app.layers.getActive();
  if (!layer?.data) { showToast('No active layer', 'error'); return; }
  if (app.layers.isLocked(layer)) { showToast('Layer is locked', 'error'); return; }
  pushUndo('Filter');
  _applyFilterData(layer.data, type, params);
  layer.rebuildMesh().then(() => { app.ui.renderLayers(); rebuildPointsDisplay(); app.tools?._updateSelectionOverlay(); });
  showToast('Filter applied', 'success');
}

// ─── Adjustment layers (non-destructive filter stack) ──────────
// Composites `layer.adjustments` (in order, skipping hidden entries) over the
// layer's raw/base colors — reuses _applyFilterData exactly, since every
// adjustment type only ever reads/writes `.colors`/`.numSplats`. Never mutates
// `layer.data.colors`; that stays the pristine base painting/eyedropper/etc.
// read and write. Called on every mesh rebuild (see Layer.buildMesh), so the
// no-adjustments case returns the SAME array reference rather than copying.
export function computeEffectiveColors(layer, indices = null) {
  const d = layer?.data;
  if (!d) return null;
  const list = layer.adjustments;
  if (!list || !list.length) return d.colors;
  // Only process the dirty splats during a stroke, even with adjustments enabled.
  const colors = indices ? new Float32Array(indices.length*3) : d.colors.slice();
  if (indices) {
    for(let j=0;j<indices.length;j++) {
      const k=3*indices[j];
      colors[3*j]=d.colors[k];
      colors[3*j+1]=d.colors[k+1];
      colors[3*j+2]=d.colors[k+2];
    }
  }
  const pseudo = { colors, numSplats: colors.length/3 };
  for (const adj of list) {
    if (adj.visible === false) continue;
    _applyFilterData(pseudo, adj.type, adj.params || {});
  }
  return colors;
}

function removeLowOpacity(data, threshold) {
  const keep = [];
  for (let i = 0; i < data.numSplats; i++) {
    if (data.opacities[i] >= threshold) keep.push(i);
  }
  const n = keep.length;
  const out = createSplatData(n);
  keep.forEach((si, di) => {
    out.positions[di*3]   = data.positions[si*3];   out.positions[di*3+1] = data.positions[si*3+1]; out.positions[di*3+2] = data.positions[si*3+2];
    out.scales[di*3]      = data.scales[si*3];       out.scales[di*3+1]   = data.scales[si*3+1];     out.scales[di*3+2]   = data.scales[si*3+2];
    out.rotations[di*4]   = data.rotations[si*4];   out.rotations[di*4+1]= data.rotations[si*4+1]; out.rotations[di*4+2]= data.rotations[si*4+2]; out.rotations[di*4+3]= data.rotations[si*4+3];
    out.colors[di*3]      = data.colors[si*3];       out.colors[di*3+1]   = data.colors[si*3+1];     out.colors[di*3+2]   = data.colors[si*3+2];
    out.opacities[di]     = data.opacities[si];
    out.selection[di]     = data.selection[si];
  });
  Object.assign(data, out);
}

function trimOutliers(data, stddevs) {
  const n = data.numSplats;
  if (!n) return;
  let sx = 0, sy = 0, sz = 0;
  for (let i = 0; i < n; i++) { sx += data.positions[i*3]; sy += data.positions[i*3+1]; sz += data.positions[i*3+2]; }
  const mx = sx/n, my = sy/n, mz = sz/n;
  let vx = 0, vy = 0, vz = 0;
  for (let i = 0; i < n; i++) {
    vx += (data.positions[i*3]-mx)**2;
    vy += (data.positions[i*3+1]-my)**2;
    vz += (data.positions[i*3+2]-mz)**2;
  }
  const ox = stddevs*Math.sqrt(vx/n), oy = stddevs*Math.sqrt(vy/n), oz = stddevs*Math.sqrt(vz/n);
  const keep = [];
  for (let i = 0; i < n; i++) {
    if (Math.abs(data.positions[i*3]-mx)   <= ox &&
        Math.abs(data.positions[i*3+1]-my) <= oy &&
        Math.abs(data.positions[i*3+2]-mz) <= oz) keep.push(i);
  }
  const out = createSplatData(keep.length);
  keep.forEach((si, di) => {
    out.positions[di*3]=data.positions[si*3]; out.positions[di*3+1]=data.positions[si*3+1]; out.positions[di*3+2]=data.positions[si*3+2];
    out.scales[di*3]=data.scales[si*3]; out.scales[di*3+1]=data.scales[si*3+1]; out.scales[di*3+2]=data.scales[si*3+2];
    out.rotations[di*4]=data.rotations[si*4]; out.rotations[di*4+1]=data.rotations[si*4+1]; out.rotations[di*4+2]=data.rotations[si*4+2]; out.rotations[di*4+3]=data.rotations[si*4+3];
    out.colors[di*3]=data.colors[si*3]; out.colors[di*3+1]=data.colors[si*3+1]; out.colors[di*3+2]=data.colors[si*3+2];
    out.opacities[di]=data.opacities[si];
    out.selection[di]=data.selection[si];
  });
  Object.assign(data, out);
}

// ─── Live filter panel ────────────────────────────────────────
let _fpDebounce = null;
let _fpCancelCb = null;

function initFilterPanelDrag() {
  const panel  = document.getElementById('filter-panel');
  const handle = document.getElementById('fp-drag-handle');
  let ox = 0, oy = 0, dragging = false;
  handle.addEventListener('mousedown', e => {
    dragging = true;
    const r = panel.getBoundingClientRect();
    ox = e.clientX - r.left;
    oy = e.clientY - r.top;
    e.preventDefault();
  });
  window.addEventListener('mousemove', e => {
    if (!dragging) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    const pw = panel.offsetWidth,  ph = panel.offsetHeight;
    panel.style.left = Math.max(0, Math.min(vw - pw, e.clientX - ox)) + 'px';
    panel.style.top  = Math.max(0, Math.min(vh - ph, e.clientY - oy)) + 'px';
  });
  window.addEventListener('mouseup', () => { dragging = false; });
}

// Drag the seam between right-panel sections to resize the panel above it.
// The Layers panel (.panel-grow) has no fixed height — it just absorbs whatever
// space the Color/Properties panels above it don't use.
function initPanelResizers() {
  let activeHandle = null, activeBody = null, startY = 0, startH = 0;

  document.querySelectorAll('.panel-resizer').forEach(handle => {
    handle.addEventListener('mousedown', e => {
      const body  = document.getElementById(handle.dataset.resizeTarget);
      const panel = handle.previousElementSibling;
      if (!body || panel?.querySelector('.panel-hdr.collapsed')) return;
      e.preventDefault();
      activeHandle = handle;
      activeBody   = body;
      startY = e.clientY;
      startH = body.getBoundingClientRect().height;
      handle.classList.add('resizing');
    });
  });

  window.addEventListener('mousemove', e => {
    if (!activeBody) return;
    const h = Math.max(40, Math.min(startH + (e.clientY - startY), window.innerHeight * 0.7));
    activeBody.style.height = h + 'px';
  });

  window.addEventListener('mouseup', () => {
    activeHandle?.classList.remove('resizing');
    activeHandle = null;
    activeBody   = null;
  });
}

// Drag the strip on the right panel's left edge to resize its width.
function initPanelWidthResizer() {
  const handle = document.getElementById('panel-width-resizer');
  const panel  = document.getElementById('right-panels');
  let dragging = false, startX = 0, startW = 0;

  handle.addEventListener('mousedown', e => {
    e.preventDefault();
    dragging = true;
    startX = e.clientX;
    startW = panel.getBoundingClientRect().width;
    handle.classList.add('resizing');
  });

  window.addEventListener('mousemove', e => {
    if (!dragging) return;
    // Dragging the left edge left grows the panel; dragging right shrinks it.
    const w = Math.max(180, Math.min(startW - (e.clientX - startX), window.innerWidth * 0.6));
    panel.style.width = w + 'px';
  });

  window.addEventListener('mouseup', () => {
    dragging = false;
    handle.classList.remove('resizing');
  });
}

function _backupSplatData(d) {
  return {
    numSplats: d.numSplats,
    positions: d.positions.slice(),
    scales:    d.scales.slice(),
    rotations: d.rotations.slice(),
    colors:    d.colors.slice(),
    opacities: d.opacities.slice(),
    selection: d.selection?.slice(),
  };
}

function _restoreSplatData(d, bk) {
  d.numSplats = bk.numSplats;
  d.positions = bk.positions.slice();
  d.scales    = bk.scales.slice();
  d.rotations = bk.rotations.slice();
  d.colors    = bk.colors.slice();
  d.opacities = bk.opacities.slice();
  if (bk.selection) d.selection = bk.selection.slice();
}

// Opens the shared floating filter panel.
// opts.buildBody()  → HTML string
// opts.getParams()  → params object read from the DOM
// opts.applyData(d, params) → mutates d in-place (no undo, no rebuild)
// opts.onBodyReady({schedulePreview}) → called after innerHTML set, for extra wiring
function _openFilterPanel(opts) {
  const layer = app.layers?.getActive();
  if (!layer?.data) { showToast('No active layer', 'error'); return; }
  if (app.layers.isLocked(layer)) { showToast('Layer is locked', 'error'); return; }

  // Cancel any open panel first
  if (_fpCancelCb) { _fpCancelCb(); _fpCancelCb = null; }

  const d      = layer.data;
  const backup = _backupSplatData(d);
  let previewed = false;

  function schedulePreview() {
    clearTimeout(_fpDebounce);
    _fpDebounce = setTimeout(doPreview, 80);
  }

  function doPreview() {
    _restoreSplatData(d, backup);
    opts.applyData(d, opts.getParams());
    previewed = true;
    layer.rebuildMesh().then(() => { app.ui.renderLayers(); rebuildPointsDisplay(); app.tools?._updateSelectionOverlay(); });
  }

  function doApply() {
    clearTimeout(_fpDebounce);
    // Always restore to pre-filter state, then snapshot, then re-apply
    // This ensures undo always goes back to the original (not previewed) data.
    _restoreSplatData(d, backup);
    pushUndo(opts.title || 'Filter');
    opts.applyData(d, opts.getParams());
    layer.rebuildMesh().then(() => { app.ui.renderLayers(); rebuildPointsDisplay(); app.tools?._updateSelectionOverlay(); });
    _fpCancelCb = null;
    document.getElementById('filter-panel').classList.add('fp-hidden');
    showToast('Filter applied', 'success');
  }

  function doCancel() {
    clearTimeout(_fpDebounce);
    if (previewed) {
      _restoreSplatData(d, backup);
      layer.rebuildMesh().then(() => { app.ui.renderLayers(); rebuildPointsDisplay(); app.tools?._updateSelectionOverlay(); });
    }
    _fpCancelCb = null;
    document.getElementById('filter-panel').classList.add('fp-hidden');
  }

  _fpCancelCb = doCancel;

  const panel = document.getElementById('filter-panel');
  document.getElementById('fp-title').textContent = opts.title;
  document.getElementById('fp-body').innerHTML = opts.buildBody();

  // Reset to default position on each open
  panel.style.left = '';
  panel.style.top  = '';
  panel.classList.remove('fp-hidden');

  document.getElementById('fp-apply').onclick  = doApply;
  document.getElementById('fp-cancel').onclick = doCancel;
  document.getElementById('fp-close').onclick  = doCancel;

  // Auto-wire all range sliders to their paired number inputs and live preview
  panel.querySelectorAll('#fp-body input[type=range]').forEach(sl => {
    const nb = document.getElementById(sl.id.replace(/-sl$/, '-nb'));
    if (nb) {
      sl.addEventListener('input', () => { nb.value = sl.value; schedulePreview(); });
      nb.addEventListener('input', () => { const v = parseFloat(nb.value); if (!isNaN(v)) { sl.value = v; schedulePreview(); } });
    } else {
      sl.addEventListener('input', schedulePreview);
    }
  });
  panel.querySelectorAll('#fp-body input[type=radio]').forEach(r => r.addEventListener('change', schedulePreview));

  opts.onBodyReady?.({ schedulePreview });
}

// Standard slider-based filters — the few that stay one-shot/destructive (see
// ADJUSTMENT_CONFIGS below for the ones that became a non-destructive stack instead).
function showFilterPanel(type) {
  const CONFIGS = {
    'trim-outliers': {
      title: 'Trim Outliers',
      fields: [
        { id: 'stddevs', label: 'Std Deviations', min: 1, max: 10, value: 3, step: 0.5 },
      ],
    },
  };

  const cfg = CONFIGS[type];
  if (!cfg) return;

  _openFilterPanel({
    title: cfg.title,
    buildBody: () => cfg.fields.map(f => `
      <div class="fp-field">
        <label>${f.label}</label>
        <div class="fp-row">
          <input type="range" id="mf-${f.id}-sl" min="${f.min}" max="${f.max}" value="${f.value}" step="${f.step || 1}">
          <input type="number" class="nb" id="mf-${f.id}-nb" min="${f.min}" max="${f.max}" value="${f.value}">
        </div>
      </div>`).join(''),
    getParams: () => {
      const p = {};
      cfg.fields.forEach(f => { p[f.id] = parseFloat(document.getElementById(`mf-${f.id}-nb`).value); });
      return p;
    },
    applyData: (d, p) => _applyFilterData(d, type, p),
  });
}

// ─── Adjustment layers (non-destructive filter stack) ──────────
// Field metadata for the filter types that are now stackable, toggleable,
// reorderable adjustment-layer entries instead of one-shot destructive edits
// (see computeEffectiveColors above). Invert/Desaturate have no params — they're
// added directly with no panel, same as their old one-shot behavior.
const ADJUSTMENT_CONFIGS = {
  'brightness-contrast': {
    title: 'Brightness / Contrast',
    fields: [
      { id: 'brightness', label: 'Brightness', min: -100, max: 100, value: 0 },
      { id: 'contrast',   label: 'Contrast',   min: -100, max: 100, value: 0 },
    ],
  },
  'hue-saturation': {
    title: 'Hue / Saturation',
    fields: [
      { id: 'hue',        label: 'Hue',        min: -180, max: 180, value: 0 },
      { id: 'saturation', label: 'Saturation', min: -100, max: 100, value: 0 },
      { id: 'lightness',  label: 'Lightness',  min: -100, max: 100, value: 0 },
    ],
  },
  'color-balance': {
    title: 'Color Balance',
    fields: [
      { id: 'cyan-red',      label: 'Cyan ↔ Red',      min: -100, max: 100, value: 0 },
      { id: 'magenta-green', label: 'Magenta ↔ Green', min: -100, max: 100, value: 0 },
      { id: 'yellow-blue',   label: 'Yellow ↔ Blue',   min: -100, max: 100, value: 0 },
    ],
  },
  invert:     { title: 'Invert',     fields: [] },
  desaturate: { title: 'Desaturate', fields: [] },
};

function _defaultAdjParams(type) {
  const p = {};
  (ADJUSTMENT_CONFIGS[type]?.fields || []).forEach(f => { p[f.id] = f.value; });
  return p;
}

function _newAdjustment(layer, type) {
  while (layer.adjustments?.some(a => a.id === `${layer.id}_adj${(layer._adjSeq ?? 0)+1}`)) layer._adjSeq = (layer._adjSeq ?? 0)+1;
  return {
    id:      `${layer.id}_adj${++layer._adjSeq}`,
    type,
    name:    ADJUSTMENT_CONFIGS[type]?.title || type,
    visible: true,
    params:  _defaultAdjParams(type),
  };
}

// Adds an adjustment to `layer`'s stack. Toggle-only types (Invert/Desaturate)
// commit immediately, matching their old one-shot menu behavior. Slider types
// open the live-preview panel first, same spirit as the destructive filters'
// panel used to (see _openAdjustmentPanel) — Cancel there removes it again.
export function addAdjustment(layer, type) {
  if (!layer?.data) { showToast('No active layer', 'error'); return; }
  if (app.layers.isLocked(layer)) { showToast('Layer is locked', 'error'); return; }
  const cfg = ADJUSTMENT_CONFIGS[type];
  if (!cfg) return;

  if (!cfg.fields.length) {
    pushUndo(`Add ${cfg.title}`);
    layer.adjustments = layer.adjustments || [];
    layer.adjustments.push(_newAdjustment(layer, type));
    layer.rebuildMesh(true).then(() => app.ui.renderLayers());
    showToast(`${cfg.title} added`, 'success');
    return;
  }

  _openAdjustmentPanel(layer, type, null);
}

// Reopens an existing adjustment entry for editing — looked up by id since the
// layer that owns it isn't necessarily the active one when clicked from its
// nested row in the Layers panel.
export function openAdjustmentEditor(layerId, adjId) {
  const layer = app.layers.getById(layerId);
  const adj   = layer?.adjustments?.find(a => a.id === adjId);
  if (!layer || !adj) return;
  if (!ADJUSTMENT_CONFIGS[adj.type]?.fields.length) return; // toggle-only — nothing to edit
  _openAdjustmentPanel(layer, adj.type, adj);
}

// existingAdj: null to create+append a new entry (live-previewed in the stack as
// the user drags), or an existing entry object to edit its params in place.
// Mirrors _openFilterPanel's backup/pushUndo/reapply pattern, but targets
// layer.adjustments instead of layer.data — layer.data itself is never touched.
function _openAdjustmentPanel(layer, type, existingAdj) {
  const cfg = ADJUSTMENT_CONFIGS[type];
  if (!cfg) return;
  if (_fpCancelCb) { _fpCancelCb(); _fpCancelCb = null; }

  const isNew = !existingAdj;
  const adj   = existingAdj || _newAdjustment(layer, type);
  const originalParams = { ...adj.params };

  if (isNew) {
    layer.adjustments = layer.adjustments || [];
    layer.adjustments.push(adj);
    app.ui.renderLayers(); // show the new row immediately, same as Photoshop's own flow
  }

  function refreshMesh() {
    layer.rebuildMesh(true);
  }

  function readParams() {
    const p = {};
    cfg.fields.forEach(f => { p[f.id] = parseFloat(document.getElementById(`mf-${f.id}-nb`).value); });
    return p;
  }

  function schedulePreview() {
    clearTimeout(_fpDebounce);
    _fpDebounce = setTimeout(() => { adj.params = readParams(); refreshMesh(); }, 80);
  }

  function doApply() {
    clearTimeout(_fpDebounce);
    const finalParams = readParams();
    // Restore to the pre-edit stack state before pushUndo, same reasoning as
    // _openFilterPanel: Undo must always land on the clean "before", not
    // whatever the live-preview happened to be showing mid-drag.
    if (isNew) layer.adjustments = layer.adjustments.filter(a => a !== adj);
    else       adj.params = originalParams;
    pushUndo(isNew ? `Add ${cfg.title}` : `Edit ${cfg.title}`);
    adj.params = finalParams;
    if (isNew) layer.adjustments.push(adj);
    refreshMesh();
    app.ui.renderLayers();
    _fpCancelCb = null;
    document.getElementById('filter-panel').classList.add('fp-hidden');
    showToast(isNew ? `${cfg.title} added` : `${cfg.title} updated`, 'success');
  }

  function doCancel() {
    clearTimeout(_fpDebounce);
    if (isNew) layer.adjustments = layer.adjustments.filter(a => a !== adj);
    else       adj.params = originalParams;
    refreshMesh();
    app.ui.renderLayers();
    _fpCancelCb = null;
    document.getElementById('filter-panel').classList.add('fp-hidden');
  }

  _fpCancelCb = doCancel;

  const panel = document.getElementById('filter-panel');
  document.getElementById('fp-title').textContent = cfg.title;
  document.getElementById('fp-body').innerHTML = cfg.fields.map(f => `
    <div class="fp-field">
      <label>${f.label}</label>
      <div class="fp-row">
        <input type="range" id="mf-${f.id}-sl" min="${f.min}" max="${f.max}" value="${adj.params[f.id] ?? f.value}" step="${f.step || 1}">
        <input type="number" class="nb" id="mf-${f.id}-nb" min="${f.min}" max="${f.max}" value="${adj.params[f.id] ?? f.value}">
      </div>
    </div>`).join('');

  panel.style.left = '';
  panel.style.top  = '';
  panel.classList.remove('fp-hidden');

  document.getElementById('fp-apply').onclick  = doApply;
  document.getElementById('fp-cancel').onclick = doCancel;
  document.getElementById('fp-close').onclick  = doCancel;

  panel.querySelectorAll('#fp-body input[type=range]').forEach(sl => {
    const nb = document.getElementById(sl.id.replace(/-sl$/, '-nb'));
    sl.addEventListener('input', () => { nb.value = sl.value; schedulePreview(); });
    nb.addEventListener('input', () => { const v = parseFloat(nb.value); if (!isNaN(v)) { sl.value = v; schedulePreview(); } });
  });
}

// ─── Live wall confirm panel ───────────────────────────────────
// Unlike the filter panel (which previews edits to an EXISTING layer's data),
// the wall tool creates a brand-new layer. The preview layer is never
// undo-tracked while the panel is open — Cancel just removes it outright, and
// Apply removes + re-adds it around a single pushUndo() so the undo snapshot
// correctly reflects "no wall yet" rather than the in-progress preview.
function _rgb01ToHex({ r, g, b }) {
  const h = v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}
function _hexToRgb01(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

let _wpDebounce = null;

export function openWallPanel(tools, geometry) {
  if (_fpCancelCb) { _fpCancelCb(); _fpCancelCb = null; }

  const initialSpacing = Math.round(tools._wallSpacing * 1000);
  const initialColor   = _rgb01ToHex(app.ui.fgColor);
  let layer = null; // uncommitted preview layer — not undo-tracked until Apply

  const readSpacing = () => Math.max(0.001, (parseInt(document.getElementById('wp-spacing-nb').value, 10) || initialSpacing) / 1000);
  const readColor   = () => _hexToRgb01(document.getElementById('wp-color').value);

  async function regenerate() {
    const result = tools.generateWallData(geometry, readSpacing(), readColor());
    if (!result) return;
    document.getElementById('wp-count').textContent = `${result.total.toLocaleString()} splats`;
    if (!layer) {
      layer = await app.layers.addLayer('Wall', result.data, 'ply');
      tools.placeWallPivot(geometry);
    } else {
      layer.data = result.data;
      await layer.rebuildMesh();
      app.ui.renderLayers();
    }
    rebuildPointsDisplay();
  }

  function schedulePreview() {
    clearTimeout(_wpDebounce);
    _wpDebounce = setTimeout(regenerate, 80);
  }

  // Drop the preview layer (no undo entry — it was never committed) and re-add it
  // right after pushing undo, so the undo snapshot correctly reflects "no wall yet".
  async function doApply() {
    clearTimeout(_wpDebounce);
    const finalData = tools.generateWallData(geometry, readSpacing(), readColor())?.data;
    const finalSpacing = readSpacing();
    if (layer) app.layers.removeSilently(layer.id);
    pushUndo('Wall');
    if (finalData) {
      await app.layers.addLayer('Wall', finalData, 'ply');
      tools.placeWallPivot(geometry);
      showToast(`Wall: ${finalData.numSplats.toLocaleString()} splats on new layer`, 'success');
    }
    tools._wallSpacing = finalSpacing; // remember for next time the tool is used
    _fpCancelCb = null;
    document.getElementById('filter-panel').classList.add('fp-hidden');
  }

  function doCancel() {
    clearTimeout(_wpDebounce);
    if (layer) app.layers.removeSilently(layer.id);
    _fpCancelCb = null;
    document.getElementById('filter-panel').classList.add('fp-hidden');
  }

  _fpCancelCb = doCancel;

  const panel = document.getElementById('filter-panel');
  document.getElementById('fp-title').textContent = 'Splat Wall';
  document.getElementById('fp-body').innerHTML = `
    <div class="fp-field">
      <label>Spacing (×10⁻³)</label>
      <div class="fp-row">
        <input type="range" id="wp-spacing-sl" min="1" max="200" value="${initialSpacing}">
        <input type="number" class="nb" id="wp-spacing-nb" min="1" max="200" value="${initialSpacing}">
      </div>
    </div>
    <div class="fp-field">
      <label>Color</label>
      <div class="fp-row">
        <input type="color" id="wp-color" value="${initialColor}">
        <span id="wp-count" style="margin-left:auto;color:var(--text-dim);font-size:11px"></span>
      </div>
    </div>
  `;

  // Reset to default position on each open
  panel.style.left = '';
  panel.style.top  = '';
  panel.classList.remove('fp-hidden');

  document.getElementById('fp-apply').onclick  = doApply;
  document.getElementById('fp-cancel').onclick = doCancel;
  document.getElementById('fp-close').onclick  = doCancel;

  const sl = document.getElementById('wp-spacing-sl');
  const nb = document.getElementById('wp-spacing-nb');
  sl.addEventListener('input', () => { nb.value = sl.value; schedulePreview(); });
  nb.addEventListener('input', () => { sl.value = nb.value; schedulePreview(); });
  document.getElementById('wp-color').addEventListener('input', schedulePreview);

  regenerate(); // initial preview with current defaults
}

// ─── Blueprint / Collision floor-plan generation panel ────────
let _bpDebounce = null;
export function openBlueprintPanel() {
  if (_fpCancelCb) { _fpCancelCb(); _fpCancelCb = null; }
  const bp = app.blueprint;
  const initialThickness = Math.round(bp.thickness * 1000); // mm, ×10⁻³ like the wall tool's spacing
  // If this draft is resuming a previously-generated layer (see resumeFromActiveLayer),
  // live-update that SAME layer instead of stacking a second one — non-destructive:
  // editing and regenerating a Blueprint never forces a restart or leaves duplicates.
  let layer = bp._committedLayerId ? app.layers.getById(bp._committedLayerId) : null;
  const wasPreExisting = !!layer;
  const beforePreview = app.undo._capture();
  const original = wasPreExisting ? beforePreview.layers.find(l => l.id === layer.id) : null;

  function replaceMesh(group) {
    const old = layer.mesh;
    if (old) {
      group.position.copy(old.position);
      group.quaternion.copy(old.quaternion);
      group.scale.copy(old.scale);
      app.scene.remove(old);
      old.traverse(c => { c.geometry?.dispose(); (Array.isArray(c.material) ? c.material : [c.material]).forEach(m => m?.dispose()); });
    }
    layer.mesh = group;
    app.scene.add(group);
    layer.setOpacity(layer.opacity);
    app.layers.syncVisibility();
  }

  const readThickness = () => Math.max(0.001, (parseInt(document.getElementById('bp-thick-nb').value, 10) || initialThickness) / 1000);

  function regenerate() {
    bp.thickness = readThickness();
    const group = bp.buildGeometry();
    if (!group) return;
    const verts = group.children.reduce((s, c) => s + (c.geometry?.attributes?.position?.count || 0), 0);
    document.getElementById('bp-count').textContent = `${verts.toLocaleString()} verts`;
    if (!layer) {
      layer = app.layers.addMeshLayer(bp._nextBlueprintName(), group);
    } else {
      replaceMesh(group);
      app.ui.renderLayers();
    }
    app.renderer?.setDirty?.();
  }

  function schedulePreview() {
    clearTimeout(_bpDebounce);
    _bpDebounce = setTimeout(regenerate, 80);
  }

  // Non-destructive: the draft (bp.lines) is never cleared here, so Draw/Tag stay
  // available afterward and hitting Generate again keeps refining the SAME layer
  // (tracked via bp._committedLayerId) rather than starting over or piling up copies.
  function doApply() {
    clearTimeout(_bpDebounce);
    if (!layer) { document.getElementById('filter-panel').classList.add('fp-hidden'); return; }
    bp.thickness = readThickness();
    const finalData = bp._snapshotDraft();
    const freshGroup = bp.buildGeometry();
    if (!freshGroup) return;
    app.undo.pushSnapshot(bp.workflow === 'collision' ? 'Collision' : 'Blueprint', beforePreview);
    replaceMesh(freshGroup);
    layer.blueprintData = finalData;
    bp._committedLayerId = layer.id;
    app.layers.setActive(layer.id);
    app.ui.renderLayers();
    showToast(bp.workflow === 'collision' ? 'Collision generated' : 'Blueprint generated', 'success');
    _fpCancelCb = null;
    document.getElementById('filter-panel').classList.add('fp-hidden');
  }

  // Only deletes the preview layer if it was created fresh THIS session — canceling
  // out of a resumed edit must never delete the pre-existing Blueprint layer.
  function doCancel() {
    clearTimeout(_bpDebounce);
    if (layer && !wasPreExisting) {
      app.layers.removeSilently(layer.id);
      app.layers.setActive(beforePreview.activeId);
    } else if (layer && original?.blueprintData) {
      layer.blueprintData = structuredClone(original.blueprintData);
      const group = regenerateBlueprintGeometry(layer.blueprintData, layer.mesh);
      if (group) replaceMesh(group);
      bp._loadFromLayer(layer);
      app.layers.setActive(layer.id);
      app.ui.renderLayers();
    }
    _fpCancelCb = null;
    document.getElementById('filter-panel').classList.add('fp-hidden');
  }

  _fpCancelCb = doCancel;

  const panel = document.getElementById('filter-panel');
  document.getElementById('fp-title').textContent = bp.workflow === 'collision' ? 'Collision' : 'Blueprint';
  document.getElementById('fp-body').innerHTML = `
    <div class="fp-field">
      <label>Thickness mm</label>
      <div class="fp-row">
        <input type="range" id="bp-thick-sl" min="10" max="500" value="${initialThickness}">
        <input type="number" class="nb" id="bp-thick-nb" min="10" max="500" value="${initialThickness}">
      </div>
    </div>
    <div class="fp-field">
      <span id="bp-count" style="color:var(--text-dim);font-size:11px"></span>
    </div>
  `;

  panel.style.left = '';
  panel.style.top  = '';
  panel.classList.remove('fp-hidden');

  document.getElementById('fp-apply').onclick  = doApply;
  document.getElementById('fp-cancel').onclick = doCancel;
  document.getElementById('fp-close').onclick  = doCancel;

  const sl = document.getElementById('bp-thick-sl');
  const nb = document.getElementById('bp-thick-nb');
  sl.addEventListener('input', () => { nb.value = sl.value; schedulePreview(); });
  nb.addEventListener('input', () => { sl.value = nb.value; schedulePreview(); });

  regenerate(); // initial preview with current defaults
}

// ─── Non-uniform scale bake helpers ───────────────────────────
// Jacobi eigendecomposition of symmetric 3×3 matrix.
// Returns { values:[λ0,λ1,λ2], vecs:[e0,e1,e2] } where vecs[k]=[x,y,z] is eigenvector k.
function _eigen3(m) {
  const a = [[m[0][0],m[0][1],m[0][2]],[m[1][0],m[1][1],m[1][2]],[m[2][0],m[2][1],m[2][2]]];
  const v = [[1,0,0],[0,1,0],[0,0,1]]; // v[row][col]: columns are eigenvectors
  for (let iter = 0; iter < 50; iter++) {
    let mx = 0, p = 0, q = 1;
    for (let i = 0; i < 3; i++) for (let j = i+1; j < 3; j++) if (Math.abs(a[i][j]) > mx) { mx = Math.abs(a[i][j]); p = i; q = j; }
    if (mx < 1e-12) break;
    const tau = (a[q][q] - a[p][p]) / (2*a[p][q]);
    const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau*tau));
    const c = 1/Math.sqrt(1+t*t), s = t*c;
    a[p][p] -= t*a[p][q]; a[q][q] += t*a[p][q]; a[p][q] = 0; a[q][p] = 0;
    for (let r = 0; r < 3; r++) if (r !== p && r !== q) { const arp=a[r][p],arq=a[r][q]; a[r][p]=c*arp-s*arq; a[p][r]=a[r][p]; a[r][q]=s*arp+c*arq; a[q][r]=a[r][q]; }
    for (let r = 0; r < 3; r++) { const vrp=v[r][p],vrq=v[r][q]; v[r][p]=c*vrp-s*vrq; v[r][q]=s*vrp+c*vrq; }
  }
  return { values:[a[0][0],a[1][1],a[2][2]], vecs:[[v[0][0],v[1][0],v[2][0]],[v[0][1],v[1][1],v[2][1]],[v[0][2],v[1][2],v[2][2]]] };
}

// Apply mesh rotation matrix R_mesh and per-axis scale ws=[wx,wy,wz] to a single Gaussian.
// Uses correct covariance transform (S*R_mesh*Rg*diag(s²)*Rg^T*R_mesh^T*S) + eigendecompose.
function _applyTransformToGaussian(gscale, gquat, R_mesh, ws) {
  const [qw,qx,qy,qz] = gquat;
  const Rg = [
    [1-2*(qy*qy+qz*qz), 2*(qx*qy-qw*qz),   2*(qx*qz+qw*qy)  ],
    [2*(qx*qy+qw*qz),   1-2*(qx*qx+qz*qz), 2*(qy*qz-qw*qx)  ],
    [2*(qx*qz-qw*qy),   2*(qy*qz+qw*qx),   1-2*(qx*qx+qy*qy)]
  ];
  // A = R_mesh * diag(ws) * Rg
  const A = [[0,0,0],[0,0,0],[0,0,0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) A[i][j] += R_mesh[i][k]*ws[k]*Rg[k][j];
  // cov = A * diag(s²) * A^T
  const gs2 = [gscale[0]**2, gscale[1]**2, gscale[2]**2];
  const cov = [[0,0,0],[0,0,0],[0,0,0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) cov[i][j] += A[i][k]*gs2[k]*A[j][k];
  const { values, vecs } = _eigen3(cov);
  const ns = values.map(λ => Math.sqrt(Math.max(1e-12, λ)));
  const c0=vecs[0],c1=vecs[1],c2=vecs[2];
  let R00=c0[0],R10=c0[1],R20=c0[2], R01=c1[0],R11=c1[1],R21=c1[2], R02=c2[0],R12=c2[1],R22=c2[2];
  if (R00*(R11*R22-R12*R21)-R01*(R10*R22-R12*R20)+R02*(R10*R21-R11*R20) < 0) { R02=-R02; R12=-R12; R22=-R22; }
  const tr = R00+R11+R22;
  let nqw,nqx,nqy,nqz;
  if (tr > 0)                  { const sq=0.5/Math.sqrt(tr+1);         nqw=0.25/sq;    nqx=(R21-R12)*sq; nqy=(R02-R20)*sq; nqz=(R10-R01)*sq; }
  else if (R00>R11 && R00>R22) { const sq=2*Math.sqrt(1+R00-R11-R22);  nqw=(R21-R12)/sq; nqx=0.25*sq;    nqy=(R01+R10)/sq; nqz=(R02+R20)/sq; }
  else if (R11>R22)            { const sq=2*Math.sqrt(1+R11-R00-R22);  nqw=(R02-R20)/sq; nqx=(R01+R10)/sq; nqy=0.25*sq;    nqz=(R12+R21)/sq; }
  else                         { const sq=2*Math.sqrt(1+R22-R00-R11);  nqw=(R10-R01)/sq; nqx=(R02+R20)/sq; nqy=(R12+R21)/sq; nqz=0.25*sq; }
  return { scales: ns, quat: [nqw, nqx, nqy, nqz] };
}

// Explicit Bake Transform permanently folds the layer transform into each
// Gaussian, including the covariance of anisotropic splats.
export function _bakeScaleNow(l = app.layers?.getActive(), record = true) {
  if (!l?.mesh || !l.data) { rebuildPointsDisplay(); return; }
  if (app.layers.isLocked(l)) { rebuildPointsDisplay(); return; }
  l.mesh.updateMatrixWorld();
  const mat = l.mesh.matrixWorld.clone();
  const worldScale = new THREE.Vector3(), meshQ = new THREE.Quaternion(), meshPos = new THREE.Vector3();
  mat.decompose(meshPos, meshQ, worldScale);
  if (Math.abs(worldScale.x-1)<1e-5 && Math.abs(worldScale.y-1)<1e-5 && Math.abs(worldScale.z-1)<1e-5 && meshPos.lengthSq()<1e-10 && Math.abs(meshQ.w)>1-1e-10) {
    rebuildPointsDisplay(); return;
  }
  if (record) pushUndo('Scale Bake');
  const data = l.data;
  const mq = meshQ;
  const Rm = [
    [1-2*(mq.y*mq.y+mq.z*mq.z), 2*(mq.x*mq.y-mq.w*mq.z), 2*(mq.x*mq.z+mq.w*mq.y)],
    [2*(mq.x*mq.y+mq.w*mq.z),   1-2*(mq.x*mq.x+mq.z*mq.z), 2*(mq.y*mq.z-mq.w*mq.x)],
    [2*(mq.x*mq.z-mq.w*mq.y),   2*(mq.y*mq.z+mq.w*mq.x),   1-2*(mq.x*mq.x+mq.y*mq.y)]
  ];
  const ws = [worldScale.x, worldScale.y, worldScale.z];
  for (let i = 0; i < data.numSplats; i++) {
    const wp = new THREE.Vector3(data.positions[i*3], data.positions[i*3+1], data.positions[i*3+2]).applyMatrix4(mat);
    data.positions[i*3]=wp.x; data.positions[i*3+1]=wp.y; data.positions[i*3+2]=wp.z;
    const { scales: ns, quat: nq } = _applyTransformToGaussian(
      [data.scales[i*3], data.scales[i*3+1], data.scales[i*3+2]],
      [data.rotations[i*4], data.rotations[i*4+1], data.rotations[i*4+2], data.rotations[i*4+3]],
      Rm, ws
    );
    data.scales[i*3]=Math.max(1e-6,ns[0]); data.scales[i*3+1]=Math.max(1e-6,ns[1]); data.scales[i*3+2]=Math.max(1e-6,ns[2]);
    data.rotations[i*4]=nq[0]; data.rotations[i*4+1]=nq[1]; data.rotations[i*4+2]=nq[2]; data.rotations[i*4+3]=nq[3];
  }
  l.mesh.position.set(0,0,0); l.mesh.rotation.set(0,0,0); l.mesh.scale.set(1,1,1);
  if (!app.tools?._pivotSet && app.pivotHelper) app.pivotHelper.position.set(0,0,0);
  return l.rebuildMesh().then(() => { rebuildPointsDisplay(); app.tools?._updateSelectionOverlay(); app.layers.setActive(app.layers._active); });
}

// ─── Floor alignment (RANSAC plane fit) ────────────────────────
// Fits a plane through a set of world-space points via RANSAC — robust to a few
// stray/off-floor splats caught inside an otherwise-floor selection — then refines
// it over all inliers with a least-squares fit (smallest-eigenvalue eigenvector of
// their covariance, via the same _eigen3 Jacobi solver used for Gaussian covariance
// transforms) for a much steadier result than the raw 3-point RANSAC sample alone.
// Returns { normal (unit, oriented toward +Y), centroid, inlierCount, total } or
// null if there are too few points or every sample was degenerate (collinear).
function _ransacFloorPlane(points, { iterations = 300, threshold = 0.03 } = {}) {
  const n = points.length;
  if (n < 3) return null;

  let bestCount = -1, bestNormal = null, bestD = 0;
  for (let iter = 0; iter < iterations; iter++) {
    const i0 = Math.floor(Math.random() * n);
    let i1 = Math.floor(Math.random() * n);
    let i2 = Math.floor(Math.random() * n);
    if (i1 === i0) i1 = (i1 + 1) % n;
    if (i2 === i0 || i2 === i1) i2 = (i2 + 2) % n;
    const p0 = points[i0], p1 = points[i1], p2 = points[i2];
    const v1x = p1.x-p0.x, v1y = p1.y-p0.y, v1z = p1.z-p0.z;
    const v2x = p2.x-p0.x, v2y = p2.y-p0.y, v2z = p2.z-p0.z;
    let nx = v1y*v2z - v1z*v2y, ny = v1z*v2x - v1x*v2z, nz = v1x*v2y - v1y*v2x;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-9) continue; // collinear sample — no plane defined
    nx /= len; ny /= len; nz /= len;
    const d = nx*p0.x + ny*p0.y + nz*p0.z;

    let count = 0;
    for (let i = 0; i < n; i++) {
      const p = points[i];
      if (Math.abs(nx*p.x + ny*p.y + nz*p.z - d) < threshold) count++;
    }
    if (count > bestCount) { bestCount = count; bestNormal = [nx, ny, nz]; bestD = d; }
  }
  if (!bestNormal) return null;

  const [nx, ny, nz] = bestNormal;
  const inliers = points.filter(p => Math.abs(nx*p.x + ny*p.y + nz*p.z - bestD) < threshold);
  const cx = inliers.reduce((s,p) => s+p.x, 0) / inliers.length;
  const cy = inliers.reduce((s,p) => s+p.y, 0) / inliers.length;
  const cz = inliers.reduce((s,p) => s+p.z, 0) / inliers.length;

  let xx=0,xy=0,xz=0,yy=0,yz=0,zz=0;
  for (const p of inliers) {
    const dx = p.x-cx, dy = p.y-cy, dz = p.z-cz;
    xx += dx*dx; xy += dx*dy; xz += dx*dz; yy += dy*dy; yz += dy*dz; zz += dz*dz;
  }
  const { values, vecs } = _eigen3([[xx,xy,xz],[xy,yy,yz],[xz,yz,zz]]);
  let minIdx = 0;
  if (values[1] < values[minIdx]) minIdx = 1;
  if (values[2] < values[minIdx]) minIdx = 2;
  const normal = new THREE.Vector3(vecs[minIdx][0], vecs[minIdx][1], vecs[minIdx][2]).normalize();
  if (normal.y < 0) normal.negate(); // keep it pointing "up" regardless of winding

  return { normal, centroid: new THREE.Vector3(cx, cy, cz), inlierCount: inliers.length, total: n };
}

// Fits a plane through the active layer's currently-selected splats and levels the
// layer so that plane rests flat at y=0 — "select the floor, click the button."
// Only the mesh transform changes (position + rotation), the same lightweight,
// non-destructive path the Transform tool's own drags use — no data rebuild needed.
// Rotation pivots on the plane's own centroid (so the rest of the layer swings
// around the selected floor patch rather than around the layer's origin), followed
// by a vertical shift so that centroid lands exactly at y=0.
function alignFloorToSelection() {
  const l = app.layers.getActive();
  if (!l || l.isGroup || l.isMesh || !l.data) { showToast('Select a splat layer first', 'error'); return; }
  if (app.layers.isLocked(l)) { showToast('Layer is locked', 'error'); return; }
  if (!l.mesh) { showToast('Layer has no mesh', 'error'); return; }

  const sel = l.data.selection;
  const pos = l.data.positions;
  const idxs = [];
  for (let i = 0; i < l.data.numSplats; i++) if (sel[i]) idxs.push(i);
  if (idxs.length < 3) { showToast('Select at least 3 splats on the floor first', 'error'); return; }

  l.mesh.updateMatrixWorld();
  const mat = l.mesh.matrixWorld;
  const worldPts = idxs.map(i => new THREE.Vector3(pos[i*3], pos[i*3+1], pos[i*3+2]).applyMatrix4(mat));

  const plane = _ransacFloorPlane(worldPts);
  if (!plane) { showToast('Could not fit a plane — selection may be degenerate', 'error'); return; }

  const align = new THREE.Quaternion().setFromUnitVectors(plane.normal, new THREE.Vector3(0, 1, 0));

  app.undo?.push('Align Floor', 'transform');

  const C = plane.centroid;
  const relPos = l.mesh.position.clone().sub(C).applyQuaternion(align);
  l.mesh.quaternion.premultiply(align);
  l.mesh.position.set(C.x + relPos.x, relPos.y, C.z + relPos.z);

  rebuildPointsDisplay();
  app.ui.updatePropertiesPanel();
  app.renderer?.setDirty?.();
  showToast(`Floor aligned (${plane.inlierCount}/${plane.total} splats used)`, 'success', 2000);
}

// ─── Axis gizmo ───────────────────────────────────────────────
function initAxisGizmo() {
  const gc = document.getElementById('axis-gizmo');
  if (!gc) return;
  const ctx = gc.getContext('2d');
  const W = gc.width, H = gc.height;
  const cx = W / 2, cy = H / 2, R = 30;

  const AXES = [
    { dir: new THREE.Vector3(1, 0, 0),  label: 'X', color: '#e05555' },
    { dir: new THREE.Vector3(0, 1, 0),  label: 'Y', color: '#44cc55' },
    { dir: new THREE.Vector3(0, 0, 1),  label: 'Z', color: '#4488ff' },
  ];

  function drawFrame() {
    ctx.clearRect(0, 0, W, H);
    const cam = app.isOrtho ? app.orthoCamera : app.camera;
    if (!cam) { requestAnimationFrame(drawFrame); return; }

    const invQ = cam.quaternion.clone().invert();

    // Project positive + negative ends of each axis into gizmo 2D space
    const projected = AXES.map(a => {
      const p = a.dir.clone().applyQuaternion(invQ);
      const n = a.dir.clone().negate().applyQuaternion(invQ);
      return {
        label: a.label, color: a.color, worldDir: a.dir,
        px: cx + p.x * R, py: cy - p.y * R, pz: p.z,
        nx: cx + n.x * R, ny: cy - n.y * R, nz: n.z,
      };
    });

    // Draw stems back-to-front
    const stems = [];
    projected.forEach(p => {
      stems.push({ x2: p.px, y2: p.py, color: p.color,        z: p.pz, w: 2   });
      stems.push({ x2: p.nx, y2: p.ny, color: p.color + '55', z: p.nz, w: 1.5 });
    });
    stems.sort((a, b) => a.z - b.z);
    stems.forEach(s => {
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(s.x2, s.y2);
      ctx.strokeStyle = s.color; ctx.lineWidth = s.w; ctx.stroke();
    });

    // Draw dots + labels back-to-front
    const dots = [];
    projected.forEach(p => {
      dots.push({ x: p.px, y: p.py, z: p.pz, label: p.label,           color: p.color,         r: 10, worldDir: p.worldDir.clone()        });
      dots.push({ x: p.nx, y: p.ny, z: p.nz, label: p.label.toLowerCase(), color: p.color + '88', r: 7,  worldDir: p.worldDir.clone().negate() });
    });
    dots.sort((a, b) => a.z - b.z);
    dots.forEach(d => {
      ctx.beginPath(); ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
      ctx.fillStyle = d.color; ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = `bold ${d.r}px sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(d.label, d.x, d.y);
    });

    // Center dot — orange when in ortho, grey in perspective
    ctx.beginPath(); ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.fillStyle = app.isOrtho ? '#ffaa00' : '#777'; ctx.fill();

    requestAnimationFrame(drawFrame);
  }
  drawFrame();

  gc.addEventListener('click', e => {
    const rect = gc.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    // Click center dot → return to perspective
    if ((mx - cx) ** 2 + (my - cy) ** 2 < 10 * 10) { setPerspectiveView(); return; }

    const cam = app.isOrtho ? app.orthoCamera : app.camera;
    const invQ = cam.quaternion.clone().invert();
    const candidates = [];
    AXES.forEach(a => {
      candidates.push(a.dir.clone());
      candidates.push(a.dir.clone().negate());
    });

    let best = null, bestD2 = 16 * 16;
    candidates.forEach(d => {
      const v = d.clone().applyQuaternion(invQ);
      const px = cx + v.x * R, py = cy - v.y * R;
      const d2 = (mx - px) ** 2 + (my - py) ** 2;
      if (d2 < bestD2) { bestD2 = d2; best = d; }
    });
    if (best) setAxisOrthoView(best);
  });
}

export function setAxisOrthoView(worldDir) {
  const target = app.orbit.target.clone();
  const srcCam = app.isOrtho ? app.orthoCamera : app.camera;
  const dist   = srcCam.position.distanceTo(target);

  // Orthographic view size — preserve what user was looking at
  const vSize = app.isOrtho
    ? app.orthoCamera.top
    : dist * Math.tan(THREE.MathUtils.degToRad(app.camera.fov / 2));
  const aspect = app.canvas.clientWidth / app.canvas.clientHeight;

  app.orthoCamera.left   = -vSize * aspect;
  app.orthoCamera.right  =  vSize * aspect;
  app.orthoCamera.top    =  vSize;
  app.orthoCamera.bottom = -vSize;

  // Avoid gimbal lock when looking straight up/down
  const up = Math.abs(worldDir.y) > 0.99
    ? new THREE.Vector3(0, 0, worldDir.y > 0 ? -1 : 1)
    : new THREE.Vector3(0, 1, 0);

  app.orthoCamera.position.copy(target).addScaledVector(worldDir, dist);
  app.orthoCamera.up.copy(up);
  app.orthoCamera.lookAt(target);
  app.orthoCamera.updateProjectionMatrix();

  app.isOrtho = true;
  app.orbit.object = app.orthoCamera;
  app.orbit.target.copy(target);
  app.orbit.update();
  app.cubeTC.camera = app.orthoCamera;
}

export function setPerspectiveView() {
  if (!app.isOrtho) return;
  // Carry the position/orientation back to the perspective camera
  app.camera.position.copy(app.orthoCamera.position);
  app.camera.up.copy(app.orthoCamera.up);
  app.camera.lookAt(app.orbit.target);

  app.isOrtho = false;
  app.orbit.object = app.camera;
  app.orbit.update();
  app.cubeTC.camera = app.camera;
}

// ─── View helpers ─────────────────────────────────────────────
function resetView() {
  if (app.isOrtho) setPerspectiveView();
  app.orbit.target.set(0, 0, 0);
  app.camera.up.set(0, 1, 0);
  // Flush any damping velocity (disable forces immediate clear of sphericalDelta)
  app.orbit.enableDamping = false;
  app.orbit.update();
  app.orbit.enableDamping = true;
  // Set exact position after delta is cleared, then update to lock in rotation
  app.camera.position.set(0, 0, 3);
  app.orbit.update();
}

function fitView() {
  if (app.isOrtho) setPerspectiveView();
  const layers = app.layers.getVisibleLayers();
  // getVisibleLayers() only considers splat layers (it requires data.numSplats) — GLB
  // mesh layers need their own visible/parent-visibility check so "Fit to View" still
  // frames a scene that's only a reference mesh.
  const meshLayers = app.layers.layers.filter(l => {
    if (!l.isMesh || !l.visible || !l.mesh) return false;
    if (l.parentId) {
      const parent = app.layers.getById(l.parentId);
      if (parent && !parent.visible) return false;
    }
    return true;
  });
  if (!layers.length && !meshLayers.length) return resetView();

  const box = new THREE.Box3();
  let hasContent = false;
  for (const l of layers) {
    if (!l.data?.numSplats) continue;
    hasContent = true;
    const d = l.data;
    l.mesh?.updateMatrixWorld(true);
    const m = l.mesh?.matrixWorld || null;
    // Sample every Nth splat for speed (still gives good bounding box estimate)
    const step = Math.max(1, Math.floor(d.numSplats / 2000));
    for (let i = 0; i < d.numSplats; i += step) {
      const p = new THREE.Vector3(d.positions[i*3], d.positions[i*3+1], d.positions[i*3+2]);
      if (m) p.applyMatrix4(m);
      box.expandByPoint(p);
    }
  }
  for (const l of meshLayers) {
    box.union(new THREE.Box3().setFromObject(l.mesh));
    hasContent = true;
  }
  if (!hasContent || box.isEmpty()) return resetView();

  const center = new THREE.Vector3();
  box.getCenter(center);
  const size = box.getSize(new THREE.Vector3()).length();

  app.orbit.target.copy(center);
  const dist = Math.max(0.5, size * 0.8);
  const dir = new THREE.Vector3(0.1, 0.2, 1).normalize();
  app.camera.position.copy(center).addScaledVector(dir, dist);
  app.camera.lookAt(center);
  app.orbit.update();
}

function toggleGrid() {
  app.showGrid = !app.showGrid;
  app.grid.visible = app.showGrid;
  document.getElementById('menu-grid').textContent = app.showGrid ? '✓ Show Grid' : 'Show Grid';
  document.getElementById('btn-toggle-grid')?.classList.toggle('active', app.showGrid);
}

function toggleAxes() {
  app.showAxes = !app.showAxes;
  app.axes.visible = app.showAxes;
  document.getElementById('menu-axes').textContent = app.showAxes ? '✓ Show Axes' : 'Show Axes';
  document.getElementById('btn-toggle-axes')?.classList.toggle('active', app.showAxes);
}

function toggleBg() {
  const bg = app.scene.background;
  setBgColor(bg.r < 0.1 ? '#404040' : '#0d0d0d');
}

// Applies a background color, persists it to localStorage so it survives reloads,
// and keeps the View-menu color picker in sync with whatever set it (toggle or picker).
function setBgColor(hex) {
  app.scene.background = new THREE.Color(hex);
  localStorage.setItem(BG_COLOR_KEY, hex);
  app.renderer?.setDirty?.();
  const input = document.getElementById('menu-bg-color');
  if (input && input.value !== hex) input.value = hex;
}

function togglePoints() {
  app.showPoints = !app.showPoints;
  if (app.showPoints) {
    rebuildPointsDisplay();
  } else {
    _clearPointsMeshes();
  }
  document.getElementById('menu-points').textContent = app.showPoints ? '✓ Show Points' : 'Show Points';
  const btn = document.getElementById('vp-points-btn');
  if (btn) btn.classList.toggle('active', app.showPoints);
}

function _clearPointsMeshes() {
  for (const pm of app.pointsMeshes.values()) {
    app.pointsScene.remove(pm);
    pm.geometry.dispose();
    pm.material.dispose();
  }
  app.pointsMeshes.clear();
}

function toggleHideSplats() {
  app.hideSplats = !app.hideSplats;
  document.getElementById('menu-hide-splats').textContent = app.hideSplats ? '✓ Hide Splats' : 'Hide Splats';
  const btn = document.getElementById('vp-hide-splats-btn');
  if (btn) btn.classList.toggle('active', app.hideSplats);
}

export function rebuildPointsDisplay() {
  app.renderer.setDirty();
  if (!app.showPoints) return;

  _clearPointsMeshes();

  for (const l of app.layers.getVisibleLayers()) {
    const n   = l.data.numSplats;
    if (!n) continue;

    // Store local-space positions — the matrix handles world transform each frame
    const pos = new Float32Array(l.data.positions.buffer, l.data.positions.byteOffset, n * 3);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));

    const opacity = l.pointsOpacity ?? 1.0;
    const mat = new THREE.PointsMaterial({
      size: 2,
      sizeAttenuation: false,
      color: new THREE.Color(l.pointsColor || '#4499ff'),
      opacity,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });

    const pm = new THREE.Points(geo, mat);
    pm.matrixAutoUpdate = false;                       // we update matrix manually
    if (l.mesh) pm.matrix.copy(l.mesh.matrixWorld);   // initial position

    app.pointsScene.add(pm);
    app.pointsMeshes.set(l.id, pm);
  }
}

// ─── Undo / Redo ──────────────────────────────────────────────
/** Push undo before any mutation. label shown in the toast on undo/redo. */
export function pushUndo(label = 'Edit') {
  app.undo?.push(label);
}

function undo() { _fpCancelCb?.(); return app.undo?.undo(); }
function redo() { _fpCancelCb?.(); return app.undo?.redo(); }

// ─── New project ──────────────────────────────────────────────
function newProject() {
  showModal('New Project', '<p style="color:var(--text)">Clear all layers and start fresh?</p>', () => {
    _fpCancelCb?.();
    app.layers.clearAll();
    app.blueprint.clear();
    app.layers._updateStatus();
    _didFirstImportReset = false;
    app.undo?.clear();
    app.ui.renderLayers();
    app.ui.updatePropertiesPanel();
    resetView();
    showToast('New project created', 'info');
  });
}

// ─── Drag & drop ──────────────────────────────────────────────
function wireDragDrop() {
  const vp = document.getElementById('viewport');
  const dz = document.getElementById('drop-zone');
  vp.addEventListener('dragover', e => {
    e.preventDefault();
    vp.classList.add('drag-over');
    dz.classList.remove('hidden');
  });
  vp.addEventListener('dragleave', e => {
    if (!vp.contains(e.relatedTarget)) {
      vp.classList.remove('drag-over');
      dz.classList.add('hidden');
    }
  });
  vp.addEventListener('drop', async e => {
    e.preventDefault();
    vp.classList.remove('drag-over');
    dz.classList.add('hidden');
    for (const file of e.dataTransfer.files) await importFile(file);
  });
}

// ─── Keyboard shortcuts ───────────────────────────────────────
// ─── Keyboard shortcuts ───────────────────────────────────────
function wireKeyboard() {
  document.addEventListener('keydown', e => {
    if (document.querySelector('dialog[open]')) return;
    if (app.tools.brushing) {
      if (e.key==='Escape') app.tools.endBrush(true);
      if (!['Control','Shift','Alt','Meta'].includes(e.key)) e.preventDefault();
      return;
    }
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (app.transformCtrl.dragging) {
      if (e.key === 'Escape') app.transformCtrl.end(true);
      e.preventDefault();
      return;
    }
    const ctrl = e.ctrlKey || e.metaKey;

    if (ctrl && e.key.toLowerCase() === 'z') { e.preventDefault(); dispatch(e.shiftKey ? 'redo' : 'undo'); return; }
    if (ctrl && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); dispatch('redo'); return; }
    if (ctrl && e.shiftKey && e.key.toLowerCase() === 'j') { e.preventDefault(); dispatch('split-layer'); return; }
    if (ctrl && e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); dispatch('align-floor'); return; }
    if (ctrl && e.shiftKey && e.key.toLowerCase() === 'g') { e.preventDefault(); dispatch('fog-removal'); return; }
    if (ctrl && e.key.toLowerCase() === 'j') { e.preventDefault(); app.layers.duplicateSelection(); return; }
    if (ctrl && e.key === 'a') { e.preventDefault(); dispatch('select-all'); return; }
    if (ctrl && e.key === 'd') { e.preventDefault(); dispatch('deselect'); return; }
    if (e.key === 'Escape') { app.tools._exitPickPivot(); app.tools.cancelLasso(); app.blueprint?.cancelDraw(); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (app.tools.tool === 'blueprint' && app.blueprint.mode === 'edit') {
        if (app.blueprint._selectedVertex) { app.blueprint.deleteSelectedVertex(); app.tools._updateOptionsBar(); return; }
        if (app.blueprint._selectedEdge)   { app.blueprint.deleteSelectedEdge();   app.tools._updateOptionsBar(); return; }
      }
      if (app.layers.getActive()?.data?.selection?.some(v=>v)) dispatch('delete-selected');
      return;
    }
    if (e.key === 'F2') {
      if (app.layers.getActive()) { e.preventDefault(); app.ui.startRenameActive(); }
      return;
    }

    const inTransform = app.tools.tool === 'transform';

    switch (e.key) {
      case 'v': case 'V': app.tools.setTool('orbit'); break;
      case 'b': case 'B':
        app.tools.setTool(e.shiftKey ? 'select-cube' : 'paint');
        break;
      case 'e': case 'E':
        if (inTransform) app.tools.setTransformMode('scale');
        else app.tools.setTool('erase');
        break;
      case 'r': case 'R':
        if (inTransform) app.tools.setTransformMode('rotate');
        break;
      case 't': case 'T': app.tools.setTool('transform'); break;
      case 'i': case 'I': app.tools.setTool('colorpick'); break;
      case 'm': case 'M': app.tools.setTool('select-box'); break;
      case 'l': case 'L':
        app.tools.setTool(e.shiftKey ? 'select-lasso-free' : 'select-lasso');
        break;
      case 'c': case 'C': if (!ctrl) app.tools.setTool('select-circle'); break;
      case 'w': case 'W':
        if (inTransform) app.tools.setTransformMode('translate');
        else if (!ctrl) app.tools.setTool('wall');
        break;
      case 's': case 'S': if (!ctrl) app.tools.setTool('split-axis'); break;
      case 'd': case 'D': if (!ctrl) app.tools.setTool('blueprint'); break;
      case 'k': case 'K': app.tools.setTool('measure'); break;
      case 'z': case 'Z': app.tools.setTool('zoom'); break;
      case 'f': case 'F': dispatch('fit-view'); break;
      case 'g': case 'G': dispatch('toggle-points'); break;
      case 'p': case 'P': document.getElementById('panels-toggle')?.click(); break;
      case 'x': case 'X': app.ui.colorSwap(); break;
      case '[': app.tools.adjustBrushSize(-2); break;
      case ']': app.tools.adjustBrushSize(2); break;
    }
    app.transformCtrl?.sync();
  });
}

// ─── Event wiring for UI elements ────────────────────────────
function wireEvents() {
  // ── Menu open/close (position: fixed dropdowns positioned by JS) ──
  const menuItems = document.querySelectorAll('.menu-item');
  let _menuCloseTimer = null;

  const _openMenu = (item) => {
    clearTimeout(_menuCloseTimer);
    menuItems.forEach(m => m.classList.remove('menu-open'));
    const dd = item.querySelector('.dropdown');
    if (dd) {
      const r = item.getBoundingClientRect();
      dd.style.top  = r.bottom + 'px';
      dd.style.left = r.left   + 'px';
    }
    item.classList.add('menu-open');
  };

  const _closeMenus = () => {
    menuItems.forEach(m => m.classList.remove('menu-open'));
  };

  menuItems.forEach(item => {
    const dd = item.querySelector('.dropdown');

    // Click: toggle this menu
    item.addEventListener('click', e => {
      e.stopPropagation();
      clearTimeout(_menuCloseTimer);
      if (item.classList.contains('menu-open')) _closeMenus();
      else _openMenu(item);
    });

    // Hover: switch to this menu if another is already open
    item.addEventListener('mouseenter', () => {
      clearTimeout(_menuCloseTimer);
      if (document.querySelector('.menu-item.menu-open')) _openMenu(item);
    });

    item.addEventListener('mouseleave', e => {
      if (dd?.contains(e.relatedTarget)) return;
      _menuCloseTimer = setTimeout(_closeMenus, 150);
    });

    if (dd) {
      dd.addEventListener('mouseenter', () => clearTimeout(_menuCloseTimer));
      dd.addEventListener('mouseleave', () => {
        _menuCloseTimer = setTimeout(_closeMenus, 150);
      });
    }
  });

  document.addEventListener('click', _closeMenus);

  // Menu dropdown items — close menu then dispatch (file-pickers called synchronously)
  document.querySelectorAll('.dd-item[data-cmd]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      _closeMenus();
      const cmd = btn.dataset.cmd;
      // File-picker must fire synchronously — async dispatch() loses transient activation in Chrome
      if (cmd === 'import-ply')    { fileImport('.ply');    return; }
      if (cmd === 'import-spz')    { fileImport('.spz');    return; }
      if (cmd === 'import-ksplat') { fileImport('.ksplat'); return; }
      if (cmd === 'import-glb')    { fileImport('.glb');    return; }
      dispatch(cmd);
    });
  });

  // Background color picker (View menu) — keep menu open while the user is
  // interacting with the swatch, and reflect whatever color is already loaded
  const bgColorInput = document.getElementById('menu-bg-color');
  if (bgColorInput) {
    bgColorInput.value = '#' + app.scene.background.getHexString();
    bgColorInput.addEventListener('click', e => e.stopPropagation());
    bgColorInput.addEventListener('input', e => setBgColor(e.target.value));
  }

  // Toolbar tools
  document.querySelectorAll('.tool-btn[data-tool]').forEach(btn => {
    btn.addEventListener('click', () => {
      app.tools.setTool(btn.dataset.tool);
      app.transformCtrl?.sync();
    });
  });

  // Viewport control buttons (canvas overlay + toolbar view toggles)
  document.querySelectorAll('.vp-btn[data-cmd], .tool-btn[data-cmd]').forEach(btn => {
    btn.addEventListener('click', () => dispatch(btn.dataset.cmd));
  });

  // Layer panel buttons
  // Sync initial toolbar toggle state
  document.getElementById('btn-toggle-grid')?.classList.toggle('active', app.showGrid);

  document.getElementById('btn-new-layer').addEventListener('click', () => dispatch('new-layer'));
  document.getElementById('btn-new-group').addEventListener('click', () => dispatch('new-group'));
  document.getElementById('btn-del-layer').addEventListener('click', () => dispatch('del-layer'));

  // Layer footer buttons
  document.querySelectorAll('.layer-action-btn[data-cmd]').forEach(btn => {
    btn.addEventListener('click', () => dispatch(btn.dataset.cmd));
  });

  // Layer opacity/blend controls
  const opSlider = document.getElementById('lc-opacity');
  const opNum    = document.getElementById('lc-opacity-num');
  let opacityRecorded = false;
  for (const el of [opSlider, opNum]) {
    for (const event of ['change', 'blur']) el.addEventListener(event, () => { opacityRecorded = false; });
  }
  opSlider.addEventListener('input', () => {
    opNum.value = opSlider.value;
    const l = app.layers.getActive();
    if (!l || app.layers.isLocked(l) || app.undo?._busy) return;
    if (l.opacity === Number(opSlider.value)/100) return;
    if (!opacityRecorded) { app.undo?.push('Opacity', 'metadata'); opacityRecorded = true; }
    // Splat layers set the opacity used by the PlayCanvas work buffer.
    // renderer reads, MeshLayer (GLB/Blueprint/Collision) walks its child meshes'
    // materials instead — poking `l.mesh.opacity` directly only ever worked for the
    // former (THREE.Group has no such property).
    l?.setOpacity?.(opSlider.value / 100);
  });
  opNum.addEventListener('input', () => {
    opSlider.value = opNum.value;
    opSlider.dispatchEvent(new Event('input'));
  });

  document.getElementById('lc-blend').addEventListener('change', e => {
    const l = app.layers.getActive();
    if (l) { app.undo?.push('Blend Mode', 'metadata'); l.blendMode = e.target.value; }
  });

  // Collapsible panels
  document.querySelectorAll('.panel-hdr.collapsible').forEach(hdr => {
    hdr.addEventListener('click', () => {
      const target = document.getElementById(hdr.dataset.target);
      if (!target) return;
      const collapsed = hdr.classList.toggle('collapsed');
      if (collapsed) {
        // Freeze at actual rendered height so the transition starts from there, not from 'none'
        target.style.overflow  = 'hidden';
        target.style.maxHeight = target.offsetHeight + 'px';
        requestAnimationFrame(() => { target.style.maxHeight = '0'; });
      } else {
        // 2000px is safely larger than any panel content; never use scrollHeight
        // (it can be stale/wrong inside a flex-constrained layout)
        target.style.maxHeight = '2000px';
        target.style.overflow  = '';  // restore CSS-defined overflow
      }
    });
  });

  // Filter panel drag
  initFilterPanelDrag();

  // Right-panel resize seams
  initPanelResizers();
  initPanelWidthResizer();

  // Modal close
  document.getElementById('modal-close').addEventListener('click', hideModal);
  document.getElementById('modal-cancel').addEventListener('click', hideModal);
  document.getElementById('modal-overlay').addEventListener('click', e => {
    if (e.target === document.getElementById('modal-overlay')) hideModal();
  });

  // Panels toggle (P key + button)
  const panelsToggle = document.getElementById('panels-toggle');
  const rightPanels  = document.getElementById('right-panels');
  let panelsHidden = false;
  function togglePanels(force) {
    panelsHidden = force !== undefined ? force : !panelsHidden;
    if (window.innerWidth <= 600) {
      rightPanels.classList.toggle('panels-open', !panelsHidden);
      rightPanels.classList.toggle('panels-hidden', false);
    } else {
      rightPanels.classList.toggle('panels-hidden', panelsHidden);
    }
    panelsToggle.textContent = panelsHidden ? '◀' : '▶';
    requestAnimationFrame(() => { resizeCanvases(); app.renderer?.setDirty?.(); });
  }
  panelsToggle.addEventListener('click', () => togglePanels());

  // Context menu close
  document.addEventListener('click', () => {
    document.getElementById('ctx-menu').classList.add('hidden');
  });
}

// ─── Loading overlay ─────────────────────────────────────────
export function showLoading(msg = 'Working…') {
  const el = document.getElementById('loading-overlay');
  document.getElementById('loading-text').textContent = msg;
  el.classList.remove('hidden');
}
export function hideLoading() {
  document.getElementById('loading-overlay').classList.add('hidden');
}

// ─── Modal ────────────────────────────────────────────────────
let _modalOkCb = null;
export function showModal(title, bodyHtml, onOk) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = bodyHtml;
  _modalOkCb = onOk || null;
  document.getElementById('modal-overlay').classList.remove('hidden');
  document.getElementById('modal-ok').onclick = () => { if (_modalOkCb) _modalOkCb(); hideModal(); };
}
export function hideModal() {
  document.getElementById('modal-overlay').classList.add('hidden');
  _modalOkCb = null;
}

// ─── Toast ────────────────────────────────────────────────────
export function showToast(msg, type = 'info', duration = 3000) {
  const container = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .3s';
    setTimeout(() => el.remove(), 400);
  }, duration);
}

// ─── Context menu ─────────────────────────────────────────────
export function showContextMenu(x, y, items) {
  const menu = document.getElementById('ctx-menu');
  menu.innerHTML = '';
  items.forEach(item => {
    if (item === '-') {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      menu.appendChild(sep);
    } else {
      const btn = document.createElement('button');
      btn.className = 'ctx-item';
      btn.textContent = item.label;
      if (item.disabled) btn.disabled = true;
      btn.addEventListener('click', () => { item.action?.(); menu.classList.add('hidden'); });
      menu.appendChild(btn);
    }
  });
  // Show off-screen first so we can measure, then clamp to viewport
  menu.style.left = '-9999px';
  menu.style.top  = '-9999px';
  menu.classList.remove('hidden');
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const vw = window.innerWidth,  vh = window.innerHeight;
  menu.style.left = Math.min(x, vw - mw - 4) + 'px';
  menu.style.top  = Math.min(y, vh - mh - 4) + 'px';
}

// ─── Colour utilities ─────────────────────────────────────────
export function rgb2hsl(r, g, b) {
  const max = Math.max(r,g,b), min = Math.min(r,g,b);
  const l = (max+min)/2;
  if (max === min) return [0,0,l];
  const d = max-min, s = l>0.5 ? d/(2-max-min) : d/(max+min);
  let h;
  switch(max) {
    case r: h = ((g-b)/d + (g<b?6:0))/6; break;
    case g: h = ((b-r)/d + 2)/6; break;
    default: h = ((r-g)/d + 4)/6;
  }
  return [h,s,l];
}
export function hsl2rgb(h,s,l) {
  if (!s) return [l,l,l];
  const q = l<0.5 ? l*(1+s) : l+s-l*s, p = 2*l-q;
  const hue2rgb = (t) => { if(t<0)t+=1; if(t>1)t-=1; if(t<1/6)return p+(q-p)*6*t; if(t<1/2)return q; if(t<2/3)return p+(q-p)*(2/3-t)*6; return p; };
  return [hue2rgb(h+1/3), hue2rgb(h), hue2rgb(h-1/3)];
}

// ─── Floor Fog Removal ────────────────────────────────────────
function showFogRemovalPanel() {
  const layer = app.layers?.getActive();
  if (!layer?.data) { showToast('No active layer', 'error'); return; }
  const d = layer.data;
  const n = d.numSplats;
  if (!n) { showToast('Layer has no splats', 'error'); return; }

  // Auto-detect floor Y: 5th-percentile of all splat Y positions
  const ys = new Float32Array(n);
  for (let i = 0; i < n; i++) ys[i] = d.positions[i * 3 + 1];
  ys.sort();
  const autoY  = ys[Math.floor(n * 0.05)];
  const ymin   = ys[0];
  const ymax   = ys[n - 1];
  const yRange = Math.max(0.1, ymax - ymin);
  // Extend the slider range to always include 0 — the default Y Plane Height below —
  // even for a layer whose splats never actually get near y=0, so the default isn't
  // silently clamped away from 0 by the range input's own min/max.
  const slMin  = (Math.floor(Math.min(0, ymin - yRange * 0.1) * 100) / 100).toFixed(2);
  const slMax  = (Math.ceil(Math.max(0, ymax + yRange * 0.1) * 100) / 100).toFixed(2);
  // const defDist = Math.min(5, yRange * 0.15).toFixed(3);
  const defDist = 1; //lock to 1m
  // Distance/Attraction/Flatten/Falloff are locked to these values — UI hidden below
  const FIXED_ATTRACT = 1;
  const FIXED_FLATTEN = 1;
  const FIXED_POWER   = 4;

  _openFilterPanel({
    title: 'Floor Fog Removal',

    buildBody: () => `
      <div class="fp-field">
        <label>Y Plane Height (layer local coordinates)</label>
        <div class="fp-row" style="gap:6px">
          <input type="range" id="fog-y-sl" min="${slMin}" max="${slMax}" value="0" step="0.01" style="flex:1">
          <input type="number" class="nb" id="fog-y-nb" value="0" step="0.01" style="width:68px">
          <button id="fog-auto-y" class="topt-btn" style="white-space:nowrap;padding:2px 8px">Auto</button>
        </div>
      </div>
      ${[['distance','Distance',0.01,10,1,0.01],['attract','Attraction',0,1,1,0.01],['flatten','Flatten',0,1,1,0.01],['power','Falloff',0.1,10,4,0.1]].map(([id,label,min,max,value,step]) => `<div class="fp-field"><label>${label}</label><div class="fp-row"><input type="range" id="fog-${id}-sl" min="${min}" max="${max}" value="${value}" step="${step}"><input type="number" class="nb" id="fog-${id}-nb" min="${min}" max="${max}" value="${value}" step="${step}"></div></div>`).join('')}
      <div class="fp-field">
        <label>Affect Splats</label>
        <div class="fp-row" style="gap:14px;flex-wrap:wrap">
          <label style="cursor:pointer;display:flex;align-items:center;gap:4px"><input type="radio" name="fog-mode" value="both" checked> Both sides</label>
          <label style="cursor:pointer;display:flex;align-items:center;gap:4px"><input type="radio" name="fog-mode" value="above"> Above only</label>
          <label style="cursor:pointer;display:flex;align-items:center;gap:4px"><input type="radio" name="fog-mode" value="below"> Below only</label>
        </div>
      </div>
      `,

    getParams: () => ({
      planeY:          parseFloat(document.getElementById('fog-y-nb').value),
      distance:        Math.min(10, Math.max(0.01, Number(document.getElementById('fog-distance-nb').value) || 0)),
      attractStrength: Math.min(1, Math.max(0, Number(document.getElementById('fog-attract-nb').value) || 0)),
      flattenStrength: Math.min(1, Math.max(0, Number(document.getElementById('fog-flatten-nb').value) || 0)),
      power:           Math.min(10, Math.max(0.1, Number(document.getElementById('fog-power-nb').value) || 0)),
      mode:            document.querySelector('input[name="fog-mode"]:checked')?.value ?? 'both',
    }),

    applyData: (d, p) => _applyFlattenFog(d, p),

    onBodyReady: ({ schedulePreview }) => {
      document.getElementById('fog-auto-y')?.addEventListener('click', () => {
        document.getElementById('fog-y-sl').value = autoY.toFixed(3);
        document.getElementById('fog-y-nb').value = autoY.toFixed(3);
        schedulePreview();
      });
    },
  });
}

// Applies floor-fog flattening to splat data in-place.
// For each splat within `distance` of `planeY` (respecting mode),
// computes a falloff t ∈ [0,1] (1 = at plane), then:
//   • attracts Y position toward planeY by t × attractStrength
//   • compresses Y Gaussian scale by (1 - t × flattenStrength)
function _applyFlattenFog(data, params) {
  const { planeY, distance, attractStrength, flattenStrength, power, mode } = params;
  if (![planeY, distance, attractStrength, flattenStrength, power].every(Number.isFinite) || distance <= 0) return;
  const identityRm = [[1,0,0],[0,1,0],[0,0,1]];

  for (let i = 0; i < data.numSplats; i++) {
    const py  = data.positions[i * 3 + 1];
    const dy  = py - planeY;
    const ady = Math.abs(dy);

    if (mode === 'above' && dy <= 0) continue;
    if (mode === 'below' && dy >= 0) continue;
    if (ady >= distance || ady < 1e-10) continue;

    // t=1 at plane, t=0 at distance boundary
    const t = Math.pow(1 - ady / distance, power);

    if (attractStrength > 0) {
      data.positions[i * 3 + 1] = py - dy * t * attractStrength;
    }

    if (flattenStrength > 0) {
      const syMult = Math.max(0.02, 1 - t * flattenStrength);
      const { scales: ns, quat: nq } = _applyTransformToGaussian(
        [data.scales[i*3], data.scales[i*3+1], data.scales[i*3+2]],
        [data.rotations[i*4], data.rotations[i*4+1], data.rotations[i*4+2], data.rotations[i*4+3]],
        identityRm,
        [1, syMult, 1]
      );
      data.scales[i*3]   = Math.max(1e-6, ns[0]);
      data.scales[i*3+1] = Math.max(1e-6, ns[1]);
      data.scales[i*3+2] = Math.max(1e-6, ns[2]);
      data.rotations[i*4]   = nq[0];
      data.rotations[i*4+1] = nq[1];
      data.rotations[i*4+2] = nq[2];
      data.rotations[i*4+3] = nq[3];
    }
  }
}

// ─── Start ────────────────────────────────────────────────────
init().catch(error => {
  console.error(error);
  showToast('Cannot start the viewer. ' + error.message, 'error', 15000);
});
