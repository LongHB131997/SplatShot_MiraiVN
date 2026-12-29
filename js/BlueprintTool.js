/**
 * BlueprintTool — floor-plan authoring for Splatshot.
 *
 * Lets the user draw ground-plane polylines (freehand or 45°-snapped), tag
 * segments as wall/window/obstacle/door, then solidify (Blender-Solidify-style
 * offset + 0→3m extrude) into the bp_ / col_ mesh naming convention that
 * `applyBlueprintColoring` (app.js) already recognizes on GLB import.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { showToast, pushUndo, TYPE_COLORS, setAxisOrthoView, setPerspectiveView } from './app.js';

const WALL_HEIGHT    = 3.0;   // meters, fixed per spec (0 → 3m)
const CLOSE_SNAP_PX  = 12;    // pixel radius to snap-close a loop (matches the lasso tool)
const SEG_PICK_WORLD = 0.15;  // world-space tolerance (meters) for segment picking in Tag mode
const POINT_SNAP_PX  = 14;    // pixel radius for Smart Snap's point-join
const ANGLE_SNAP_TOL = 7 * Math.PI / 180; // tolerance for Smart Snap's relative-90° corner snap
const AXIS_SNAP_WORLD = 0.2;  // meters — Smart Snap's "match this point's X or Z" tolerance
const DOOR_PART_SIZE  = 0.05; // meters — fixed thickness for every door part (leaf strip
                                // width and the curve's discrete square size), per spec
const DOOR_WALL_GAP   = DOOR_PART_SIZE / 2; // meters — how far each jamb is inset so the door
                                 // assembly clears the wall it's cut into. Tied to door thickness
                                 // (half of it) rather than a fixed number, so the leaf/arc's own
                                 // half-width is always cleared — otherwise the door line can sit
                                 // inside the wall's cut face instead of just touching it.
const DOOR_CURVE_GAP  = 0.0250; // meters — spacing between consecutive curve squares along the
                                 // swing arc
const WELD_TOLERANCE  = 0.15; // meters — "on top of each other" distance for Join Vertices
const GLASS_THICKNESS_RATIO = 0.20; // windows are a recessed pane, not a full-thickness
                                     // partition — always 75% of the surrounding wall's thickness
const STAIR_THICKNESS = 0.05; // meters — thickness of each generated step-division mesh
                                // strip, centered on its line (flat, floor-level — not extruded)

// Smallest signed difference between two angles (radians), handling ±π wraparound.
function _angleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

// Door segments have no bp_* color of their own — they end up as bp_lines markers,
// so preview them in the same yellow as bp_lines. Looked up lazily (not at module
// scope) because app.js and BlueprintTool.js import each other: TYPE_COLORS isn't
// initialized yet while BlueprintTool.js itself is still being evaluated.
function tagColor(tag) {
  switch (tag) {
    case 'window':   return TYPE_COLORS.glasses;
    case 'obstacle': return TYPE_COLORS.obstacles;
    case 'door':     return TYPE_COLORS.lines;
    default:         return TYPE_COLORS.walls;
  }
}

function perpLeft(dx, dz) {
  const len = Math.hypot(dx, dz) || 1;
  return { x: -dz / len, z: dx / len };
}

export class BlueprintTool {
  constructor(app) {
    this._app = app;
    this.workflow  = 'blueprint'; // 'blueprint' | 'collision' — two fully separate authoring
                                   // paradigms (tag walls/windows/obstacles/doors vs draw the
                                   // walkable floor + holes and auto-wall every loop); a plan
                                   // started in one can never be generated/exported as the other
    this.mode      = 'draw';    // 'draw' | 'edit' | 'bevel' | 'cut' | 'tag' | 'stairs'
    this.lines     = [];        // committed lines: {points:[{x,z}], closed, segments:[{tag}]}
    this.activeLine = null;     // in-progress line, or null
    this.tagWholeLoop = false;  // Tag mode: apply the next category to every segment of
                                 // the selected line at once, instead of just the one clicked
    this.smartSnap = true;      // contextual: join onto a nearby existing vertex, or snap the
                                 // new segment to a perfect 90° turn off the previous one —
                                 // only kicks in within tolerance, doesn't force every placement.
                                 // Defaults on since most floor plans are rectilinear anyway.
    this.thickness = 0.2;       // meters
    this.direction = 'left';  // 'center' | 'left' | 'right'
    this.selected  = null;      // {line, segIdx} — Tag mode's PRIMARY selection (the last one
                                 // clicked/toggled on) — drives the door sub-controls and Delete
    this.selectedSegments = []; // [{line, segIdx}] — full Tag mode multi-selection; Shift+click
                                 // toggles membership here, and setSegmentTag applies to all of it
    this.bevelSize = 0.3;       // meters — chamfer distance for Bevel mode
    this.bevelSegments = 1;     // number of straight sub-edges approximating the corner —
                                 // 1 = flat chamfer cut (original behavior), higher = a
                                 // faceted/rounded fillet
    this.stairSteps = 10;       // number of steps for the current/next Stairs draft
    this.stairAxis  = 'z';      // 'x' | 'z' — which world axis the step divisions run across
    this._stairDraft = null;    // {points, closed, segments} — perimeter drawn in Stairs mode,
                                 // pending Accept/Cancel; not yet a real line in `this.lines`

    this._committedLayerId = null; // MeshLayer id this draft last generated into — kept so
                                    // repeated edit→generate cycles update it in place instead
                                    // of piling up duplicate layers (non-destructive workflow)
    this._pending    = null;    // snapped world point under the cursor (Draw mode)
    this._joinTarget = null;    // {x,z} world point Smart Snap will join onto, or null
    this._axisGuides = [];      // reference point(s) {x,z} the pending point's X/Z is aligned to
    this._cutPreview = null;    // {line, segIdx, point} nearest cut point under the cursor (Cut mode)
    this._lastScreen = null;    // last mouse screen pos (for close-loop hit testing)
    this._lastPointScreen = null; // {x,y,time} of the last-placed point (double-click de-dupe)

    this._dragVertex  = null;   // {line, idx} while a vertex is being dragged (Edit mode)
    this._dragEdge    = null;   // {line, segIdx, startWorld, origA, origB} while an edge is being dragged
    this._hoverVertex = null;   // {line, idx} nearest vertex under the cursor when not dragging (Edit/Bevel mode)
    this._hoverEdge   = null;   // {line, segIdx} nearest edge under the cursor when not dragging, no vertex hovered
    this._selectedVertex = null; // {line, idx} last vertex clicked in Edit mode — persists after the
                                  // drag ends (unlike _dragVertex/_hoverVertex) so the corner-align
                                  // controls in the options bar stay visible while the user picks one
    this._selectedEdge   = null; // {line, segIdx} last edge clicked in Edit mode — same persistence
                                  // as _selectedVertex, drives the Delete Edge options-bar button.
                                  // Only one of _selectedVertex/_selectedEdge is ever set at a time.

    this._bevelSelection = [];  // [{line, idx}] vertices queued for Bevel mode — nothing is
                                 // mutated until applyBevelSelection() commits them, so the
                                 // size can be tweaked live and the whole batch canceled

    this._topDownEntered = false; // true if THIS tool switched the camera to top-down (so we know to revert it on exit)

    this._raycaster   = new THREE.Raycaster();
    this._groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

    this._helperGroup = new THREE.Group();
    this._helperGroup.name = 'blueprint-draft-helper';
    this._helperGroup.renderOrder = 9988;
    this._helperGroup.visible = false;
    app.helpers.add(this._helperGroup);
  }

  _activeCamera() {
    return this._app.isOrtho ? this._app.orthoCamera : this._app.camera;
  }

  // ── Ground-plane / screen projection helpers ──────────────────
  _groundPointAt(mx, my) {
    const cam = this._activeCamera();
    const cw = this._app.canvas.clientWidth, ch = this._app.canvas.clientHeight;
    const ndcX = (mx / cw) * 2 - 1, ndcY = -(my / ch) * 2 + 1;
    this._raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), cam);
    const hit = new THREE.Vector3();
    if (!this._raycaster.ray.intersectPlane(this._groundPlane, hit)) return null;
    return { x: hit.x, z: hit.z };
  }

  // ── Camera framing (starts top-down, but stays freely rotatable) ──
  // Floor plans are authored on the XZ ground plane, so starting from directly
  // above gives the clearest first view of a new or existing plan. Snaps to a pure
  // top-down ortho view (reusing the same axis-gizmo mechanism as clicking its Y
  // handle) purely as a starting position — rotation is never disabled, so the user
  // can freely orbit to a tilted/perspective view while still drawing. Called
  // whenever the Blueprint tool is selected.
  enterTopDown() {
    this._rebuildHelper();
    const alreadyTopDown = this._app.isOrtho &&
      this._app.orthoCamera.position.clone().sub(this._app.orbit.target).normalize().dot(new THREE.Vector3(0, 1, 0)) > 0.9999;
    if (alreadyTopDown) return; // don't re-snap or re-toast if the view is already there
    setAxisOrthoView(new THREE.Vector3(0, 1, 0));
    this._topDownEntered = true;
    showToast('Switched to top-down view for floor-plan drawing', 'info', 1800);
  }

  // Drops back to the perspective camera if we're the ones who switched to ortho —
  // called whenever the user switches away from the Blueprint tool. If the user
  // already rotated away from top-down while drawing, the existing orbit 'change'
  // listener (app.js) will have exited ortho on its own already, so this is a no-op.
  exitTopDown() {
    this._helperGroup.visible = false;
    if (this._topDownEntered) {
      setPerspectiveView();
      this._topDownEntered = false;
    }
  }

  _worldToScreen(x, y, z, cam) {
    const v = new THREE.Vector3(x, y, z).project(cam);
    if (v.z < -1 || v.z > 1) return null;
    const cw = this._app.canvas.clientWidth, ch = this._app.canvas.clientHeight;
    return { x: (v.x * 0.5 + 0.5) * cw, y: (-v.y * 0.5 + 0.5) * ch };
  }

  _applySnap(prev, raw) {
    const dx = raw.x - prev.x, dz = raw.z - prev.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 1e-6) return raw;
    const step = Math.PI / 4;
    const ang = Math.round(Math.atan2(dz, dx) / step) * step;
    return { x: prev.x + Math.cos(ang) * dist, z: prev.z + Math.sin(ang) * dist };
  }

  // Nearest existing vertex to the cursor (any line, plus the in-progress line's own
  // earlier points), in screen space — the target for Smart Snap's point-join. Never
  // includes the line's own last point: snapping onto it would collapse the segment
  // currently being placed to zero length. `exclude`, when given, additionally skips
  // any point object reference in it — used when EDITING an existing vertex/edge so
  // dragging never "snaps" onto the very point(s) being dragged.
  _findNearbyVertex(mx, my, exclude = null) {
    const cam = this._activeCamera();
    let best = null, bestDist = POINT_SNAP_PX;
    const consider = (p) => {
      if (exclude && exclude.has(p)) return;
      const sp = this._worldToScreen(p.x, 0.02, p.z, cam);
      if (!sp) return;
      const d = Math.hypot(sp.x - mx, sp.y - my);
      if (d < bestDist) { bestDist = d; best = p; }
    };
    for (const line of this.lines) line.points.forEach(consider);
    if (this.activeLine) this.activeLine.points.slice(0, -1).forEach(consider);
    return best ? { x: best.x, z: best.z } : null;
  }

  // Snaps the cursor's X and/or Z to match whichever existing point (any line,
  // including the in-progress one — its own last point included, since matching it
  // is exactly how you draw a perfectly horizontal/vertical segment) is closest on
  // that axis, within AXIS_SNAP_WORLD. This is what makes precise 90° loop closure
  // possible: aligning to the start point's X or Z well before the closing click
  // guarantees a clean right-angle corner instead of a slightly-off diagonal.
  // `exclude` — see _findNearbyVertex above.
  _axisAlign(raw, exclude = null) {
    let bestX = null, bestXDist = AXIS_SNAP_WORLD;
    let bestZ = null, bestZDist = AXIS_SNAP_WORLD;
    const consider = (p) => {
      if (exclude && exclude.has(p)) return;
      const dx = Math.abs(p.x - raw.x);
      if (dx < bestXDist) { bestXDist = dx; bestX = p; }
      const dz = Math.abs(p.z - raw.z);
      if (dz < bestZDist) { bestZDist = dz; bestZ = p; }
    };
    for (const line of this.lines) line.points.forEach(consider);
    if (this.activeLine) this.activeLine.points.forEach(consider);
    if (!bestX && !bestZ) return null;

    const point = { x: bestX ? bestX.x : raw.x, z: bestZ ? bestZ.z : raw.z };
    const guides = [bestX, bestZ].filter(Boolean);
    return { point, guides };
  }

  // Snaps `raw`'s angle relative to `prev` — measured against the fixed prevPrev→prev
  // segment — to the nearest 0/90/180/270°, preserving `raw`'s actual distance from
  // `prev`. Shared by _computeDrawPoint (Draw mode's own prevPrev/prev = the line's
  // last two committed points) and the Edit-mode vertex resolver below (prevPrev/prev
  // = the dragged vertex's existing neighbors) — same "square off this corner"
  // behavior, just fed different reference points. Returns null if no candidate angle
  // is within ANGLE_SNAP_TOL.
  _relativeAngleSnap(prevPrev, prev, raw) {
    const prevAng = Math.atan2(prev.z - prevPrev.z, prev.x - prevPrev.x);
    const dist = Math.hypot(raw.x - prev.x, raw.z - prev.z);
    const rawAng = Math.atan2(raw.z - prev.z, raw.x - prev.x);
    let bestAng = null, bestDiff = ANGLE_SNAP_TOL;
    for (const rel of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
      const diff = Math.abs(_angleDiff(rawAng, prevAng + rel));
      if (diff < bestDiff) { bestDiff = diff; bestAng = prevAng + rel; }
    }
    if (bestAng === null) return null;
    return { x: prev.x + Math.cos(bestAng) * dist, z: prev.z + Math.sin(bestAng) * dist };
  }

  // Resolves where a Draw-mode point should actually land, in priority order:
  // Smart Snap point-join → Smart Snap axis-align → Smart Snap relative-90° corner →
  // hard 45° world grid → raw cursor position. Shared by onMove (preview) and onDown
  // (commit) so they can never disagree about where a click will land.
  _computeDrawPoint(mx, my, e) {
    const raw = this._groundPointAt(mx, my);
    if (!raw) return null;
    const pts = this.activeLine?.points;
    const prev = pts?.[pts.length - 1];

    if (this.smartSnap) {
      const joined = this._findNearbyVertex(mx, my);
      if (joined) return { point: joined, joined: true, guides: [] };

      const aligned = this._axisAlign(raw);
      if (aligned) return { point: aligned.point, joined: false, guides: aligned.guides };

      if (prev && pts.length >= 2) {
        const snapped = this._relativeAngleSnap(pts[pts.length - 2], prev, raw);
        if (snapped) return { point: snapped, joined: false, guides: [] };
      }
    }

    if (prev && e?.shiftKey) {
      return { point: this._applySnap(prev, raw), joined: false, guides: [] };
    }
    return { point: raw, joined: false, guides: [] };
  }

  // Resolves where a dragged VERTEX should actually land — same priority chain as
  // _computeDrawPoint (Smart Snap point-join → axis-align → relative-90° corner →
  // hard 45° world grid on Shift → raw cursor position), reusing the very same
  // helpers, but scoped to editing: the vertex's own current point is excluded from
  // snap-target consideration (snapping a point onto itself is a no-op dressed up as
  // a feature), and the relative-90°/Shift reference is the vertex's OWN previous
  // neighbor in its line (wrapping for a closed loop) rather than "whatever was
  // placed right before this" — Edit mode has no in-progress line of its own.
  _computeEditVertexPoint(mx, my, e, line, idx) {
    const raw = this._groundPointAt(mx, my);
    if (!raw) return null;

    const n = line.points.length;
    const hasPrev = line.closed || idx > 0;
    const prevIdx = hasPrev ? (idx - 1 + n) % n : -1;
    const prevPoint = hasPrev ? line.points[prevIdx] : null;
    const exclude = new Set([line.points[idx]]);

    if (this.smartSnap) {
      const joined = this._findNearbyVertex(mx, my, exclude);
      if (joined) return { point: joined, joined: true, guides: [] };

      const aligned = this._axisAlign(raw, exclude);
      if (aligned) return { point: aligned.point, joined: false, guides: aligned.guides };

      const hasPrevPrev = prevPoint && (line.closed || prevIdx > 0);
      if (hasPrevPrev) {
        const prevPrevPoint = line.points[(prevIdx - 1 + n) % n];
        const snapped = this._relativeAngleSnap(prevPrevPoint, prevPoint, raw);
        if (snapped) return { point: snapped, joined: false, guides: [] };
      }
    }

    if (prevPoint && e?.shiftKey) {
      return { point: this._applySnap(prevPoint, raw), joined: false, guides: [] };
    }
    return { point: raw, joined: false, guides: [] };
  }

  // Resolves where a dragged EDGE's cursor point should land, for translating both
  // its endpoints rigidly by that point's delta from the drag's start. Smart Snap's
  // point-join/axis-align snap the raw ground point itself against every OTHER
  // existing vertex (both of this edge's own endpoints are excluded, same reasoning
  // as vertex dragging); Shift's 45° grid snap is measured from the drag's own start
  // point rather than a line neighbor, since a rigid edge translation has no
  // "previous vertex" of its own to snap off of. No relative-90° corner snap here —
  // that behavior is inherently about ONE vertex's corner, not a whole edge sliding.
  _computeEditEdgePoint(mx, my, e, dragEdge) {
    const raw = this._groundPointAt(mx, my);
    if (!raw) return null;

    const { line, segIdx, startWorld } = dragEdge;
    const n = line.points.length;
    const exclude = new Set([line.points[segIdx], line.points[(segIdx + 1) % n]]);

    if (this.smartSnap) {
      const joined = this._findNearbyVertex(mx, my, exclude);
      if (joined) return { point: joined, joined: true, guides: [] };

      const aligned = this._axisAlign(raw, exclude);
      if (aligned) return { point: aligned.point, joined: false, guides: aligned.guides };
    }

    if (e?.shiftKey) {
      return { point: this._applySnap(startWorld, raw), joined: false, guides: [] };
    }
    return { point: raw, joined: false, guides: [] };
  }

  // ── Mouse interaction (delegated from ToolManager) ─────────────
  onDown(mx, my, e) {
    if (e.button !== 0) return; // LMB only

    if (this.mode === 'tag') {
      const pt = this._groundPointAt(mx, my);
      if (!pt) { showToast('View is edge-on to the ground plane — orbit to tilt it', 'error'); return; }
      const picked = this._pickSegment(pt);
      if (!picked) {
        // A plain click that hits nothing clears the selection (matches the old
        // single-select behavior); Shift+click on empty space is a no-op so an
        // accidental miss can't wipe out an in-progress multi-selection.
        if (!e.shiftKey) { this.selected = null; this.selectedSegments = []; }
        this._rebuildHelper();
        showToast('No segment nearby', 'info', 1500);
        return;
      }
      if (e.shiftKey) {
        // Toggle: add the clicked segment to the multi-selection, or drop it if
        // it's already in there — this is what lets several edges get tagged at once.
        const i = this.selectedSegments.findIndex(s => s.line === picked.line && s.segIdx === picked.segIdx);
        if (i >= 0) {
          this.selectedSegments.splice(i, 1);
          this.selected = this.selectedSegments[this.selectedSegments.length - 1] || null;
        } else {
          this.selectedSegments.push(picked);
          this.selected = picked;
        }
      } else {
        // Plain click replaces the whole selection with just this one segment.
        this.selectedSegments = [picked];
        this.selected = picked;
      }
      this._rebuildHelper();
      return;
    }

    if (this.mode === 'cut') {
      const pt = this._groundPointAt(mx, my);
      if (!pt) { showToast('View is edge-on to the ground plane — orbit to tilt it', 'error'); return; }
      const hit = this._pickPointOnLine(pt);
      if (!hit) { showToast('No segment nearby to cut', 'info', 1500); return; }
      this.cutSegmentAt(hit);
      return;
    }

    if (this.mode === 'edit') {
      // Vertex hit-testing happens in screen space (small, precise click targets,
      // matching Smart Snap's own point-join radius) — tried first so grabbing a
      // vertex always wins over the edge it sits on.
      const v = this._pickVertex(mx, my);
      if (v) {
        this._dragVertex = v;
        this._dragEdge = null;
        this._hoverVertex = null;
        this._hoverEdge = null;
        this._selectedVertex = v; // kept after the drag ends — drives the corner-align/Delete Vertex controls
        this._selectedEdge = null;
        this._rebuildHelper();
        return;
      }
      const pt = this._groundPointAt(mx, my);
      if (!pt) { showToast('View is edge-on to the ground plane — orbit to tilt it', 'error'); return; }
      const seg = this._pickSegment(pt);
      if (seg) {
        const n = seg.line.points.length;
        const a = seg.line.points[seg.segIdx], b = seg.line.points[(seg.segIdx + 1) % n];
        this._dragEdge = { line: seg.line, segIdx: seg.segIdx, startWorld: pt, origA: { ...a }, origB: { ...b } };
        this._dragVertex = null;
        this._hoverVertex = null;
        this._hoverEdge = null;
        this._selectedVertex = null; // picking an edge instead deselects any corner vertex
        this._selectedEdge = seg; // kept after the drag ends — drives the Delete Edge control
        this._rebuildHelper();
        return;
      }
      this._selectedVertex = null; // clicking empty space deselects both
      this._selectedEdge = null;
      showToast('No vertex or edge nearby', 'info', 1500);
      this._rebuildHelper();
      return;
    }

    // Stairs mode places points exactly like Draw mode (falls through below) —
    // except once a perimeter is closed it becomes a pending draft (see closeLoop())
    // rather than a committed line, so only one stair can be configured at a time.
    if (this.mode === 'stairs' && this._stairDraft) {
      showToast('Accept or Cancel the current stair before drawing another', 'info', 2000);
      return;
    }

    if (this.mode === 'bevel') {
      // Click toggles a vertex into/out of the pending batch — nothing is actually
      // beveled until applyBevelSelection() commits it, so multiple corners can be
      // queued up and previewed together before the size is finalized.
      const v = this._pickVertex(mx, my);
      if (!v) { showToast('No vertex nearby', 'info', 1500); return; }
      const i = this._bevelSelection.findIndex(s => s.line === v.line && s.idx === v.idx);
      if (i >= 0) this._bevelSelection.splice(i, 1);
      else this._bevelSelection.push(v);
      this._rebuildHelper();
      return;
    }

    // Draw mode. A double-click (used to finish an open line, see ToolManager's
    // dblclick handler → finishLine()) is, at the DOM level, still two ordinary
    // click events plus a trailing dblclick — so both halves of it land here first.
    // Without this guard each one would append its own duplicate point on top of
    // the last one before finishLine() ever runs. Suppress a click that lands
    // within a few pixels of the immediately-preceding one, shortly after it.
    if (this._isRepeatClick(mx, my)) return;

    if (!this.activeLine) {
      const result = this._computeDrawPoint(mx, my, e);
      if (!result) { showToast('View is edge-on to the ground plane — orbit to tilt it', 'error'); return; }
      this.activeLine = { points: [result.point], closed: false, segments: [] };
      this._joinTarget = null;
      this._axisGuides = [];
      this._markPlaced(mx, my);
      this._rebuildHelper();
      return;
    }

    // Click-near-start closes the loop
    if (this.activeLine.points.length >= 3 && this._lastScreen) {
      const cam = this._activeCamera();
      const first = this.activeLine.points[0];
      const sp = this._worldToScreen(first.x, 0.02, first.z, cam);
      if (sp && Math.hypot(sp.x - mx, sp.y - my) < CLOSE_SNAP_PX) {
        this.closeLoop();
        return;
      }
    }

    // Computed fresh from this click's own coordinates rather than trusting the
    // `_pending` value onMove last cached — mousedown isn't guaranteed to be
    // preceded by a mousemove at the same position (synthetic/automated input in
    // particular can fire mousedown without one), and a stale `_pending` would
    // silently place this point on top of the previous one.
    const result = this._computeDrawPoint(mx, my, e);
    if (!result) { showToast('View is edge-on to the ground plane — orbit to tilt it', 'error'); return; }
    this.activeLine.points.push(result.point);
    this.activeLine.segments.push({ tag: 'wall' });
    this._pending = null;
    this._joinTarget = null;
    this._axisGuides = [];
    this._markPlaced(mx, my);
    this._rebuildHelper();
  }

  _isRepeatClick(mx, my) {
    const last = this._lastPointScreen;
    if (!last) return false;
    return performance.now() - last.time < 450 && Math.hypot(mx - last.x, my - last.y) < 8;
  }

  _markPlaced(mx, my) {
    this._lastPointScreen = { x: mx, y: my, time: performance.now() };
  }

  onMove(mx, my, e) {
    this._lastScreen = { x: mx, y: my };

    if (this.mode === 'cut') {
      const pt = this._groundPointAt(mx, my);
      this._cutPreview = pt ? this._pickPointOnLine(pt) : null;
      return;
    }

    if (this.mode === 'edit') {
      if (this._dragVertex) {
        const { line, idx } = this._dragVertex;
        // Smart Snap / Shift here mirror the Draw tool's own point-join, axis-align,
        // relative-90° corner, and 45°-grid snapping — see _computeEditVertexPoint.
        const result = this._computeEditVertexPoint(mx, my, e, line, idx);
        if (result) {
          line.points[idx].x = result.point.x;
          line.points[idx].z = result.point.z;
          this._joinTarget = result.joined ? result.point : null;
          this._axisGuides = result.guides;
          this._pending = result.point; // reused by getAxisGuides() (shared with Draw mode)
          this._rebuildHelper();
        }
        return;
      }
      if (this._dragEdge) {
        const { line, segIdx, startWorld, origA, origB } = this._dragEdge;
        // Same Smart Snap / Shift behavior as vertex dragging — see _computeEditEdgePoint.
        const result = this._computeEditEdgePoint(mx, my, e, this._dragEdge);
        if (result) {
          const dx = result.point.x - startWorld.x, dz = result.point.z - startWorld.z;
          const n = line.points.length;
          const idxA = segIdx, idxB = (segIdx + 1) % n;
          line.points[idxA].x = origA.x + dx; line.points[idxA].z = origA.z + dz;
          line.points[idxB].x = origB.x + dx; line.points[idxB].z = origB.z + dz;
          this._joinTarget = result.joined ? result.point : null;
          this._axisGuides = result.guides;
          this._pending = result.point;
          this._rebuildHelper();
        }
        return;
      }
      // Not dragging — preview whichever vertex/edge is nearest the cursor.
      this._hoverVertex = this._pickVertex(mx, my);
      this._hoverEdge = null;
      if (!this._hoverVertex) {
        const pt = this._groundPointAt(mx, my);
        this._hoverEdge = pt ? this._pickSegment(pt) : null;
      }
      this._joinTarget = null;
      this._axisGuides = [];
      this._rebuildHelper();
      return;
    }

    if (this.mode === 'bevel') {
      this._hoverVertex = this._pickVertex(mx, my);
      this._rebuildHelper();
      return;
    }

    if (this.mode !== 'draw' && this.mode !== 'stairs') { this._pending = null; this._joinTarget = null; this._axisGuides = []; return; }

    // Computed even before a line has been started, so hovering near an existing
    // vertex previews the Smart Snap join target (or axis-align guide) for the
    // line's very first point too.
    const result = this._computeDrawPoint(mx, my, e);
    this._pending = result?.point ?? null;
    this._joinTarget = result?.joined ? result.point : null;
    this._axisGuides = result?.guides ?? [];
  }

  // Screen position of the cut-preview marker, or null (Cut mode only; ToolManager
  // draws the actual marker on the 2D overlay).
  getCutPreview() {
    if (this.mode !== 'cut' || !this._cutPreview) return null;
    return this._worldToScreen(this._cutPreview.point.x, 0.03, this._cutPreview.point.z, this._activeCamera());
  }

  // Screen position of the Smart Snap point-join highlight, or null — valid even
  // before the first point of a line has been placed, and while dragging a vertex
  // or edge in Edit mode (see _computeEditVertexPoint/_computeEditEdgePoint).
  getJoinTarget() {
    if ((this.mode !== 'draw' && this.mode !== 'stairs' && this.mode !== 'edit') || !this._joinTarget) return null;
    return this._worldToScreen(this._joinTarget.x, 0.03, this._joinTarget.z, this._activeCamera());
  }

  // Alignment guide lines from each axis-align reference point to the pending point,
  // in screen space — ToolManager draws these as dashed lines. Also valid before the
  // first point of a line has been placed, and while dragging a vertex or edge in
  // Edit mode.
  getAxisGuides() {
    if ((this.mode !== 'draw' && this.mode !== 'stairs' && this.mode !== 'edit') || !this._axisGuides.length || !this._pending) return null;
    const cam = this._activeCamera();
    const to = this._worldToScreen(this._pending.x, 0.02, this._pending.z, cam);
    if (!to) return null;
    return this._axisGuides
      .map(p => { const from = this._worldToScreen(p.x, 0.02, p.z, cam); return from ? { from, to } : null; })
      .filter(Boolean);
  }

  // Rubber-band segment for the 2D overlay (ToolManager owns the canvas drawing itself)
  getRubberBand() {
    if ((this.mode !== 'draw' && this.mode !== 'stairs') || !this.activeLine?.points.length || !this._pending || !this._lastScreen) return null;
    const cam = this._activeCamera();
    const prevW = this.activeLine.points[this.activeLine.points.length - 1];
    const from = this._worldToScreen(prevW.x, 0.02, prevW.z, cam);
    const to   = this._worldToScreen(this._pending.x, 0.02, this._pending.z, cam);
    if (!from || !to) return null;

    let closeHit = false;
    if (this.activeLine.points.length >= 3) {
      const first = this.activeLine.points[0];
      const sp = this._worldToScreen(first.x, 0.02, first.z, cam);
      if (sp && Math.hypot(sp.x - this._lastScreen.x, sp.y - this._lastScreen.y) < CLOSE_SNAP_PX) closeHit = true;
    }
    return { from, to, closeHit };
  }

  // ── Line lifecycle ──────────────────────────────────────────
  closeLoop() {
    if (!this.activeLine || this.activeLine.points.length < 3) {
      showToast('Need at least 3 points to close a loop', 'error');
      return;
    }
    this.activeLine.segments.push({ tag: 'wall' }); // closing edge
    this.activeLine.closed = true;

    // Stairs mode: the perimeter becomes a pending draft, previewed with its step
    // divisions and only turned into a real line once the user hits Accept —
    // see acceptStairDraft()/cancelStairDraft().
    if (this.mode === 'stairs') {
      this._stairDraft = this.activeLine;
      this.activeLine = null;
      this._pending = null;
      this._joinTarget = null;
      this._axisGuides = [];
      this._lastPointScreen = null;
      this._rebuildHelper();
      showToast('Stair perimeter drawn — set steps and Accept', 'success', 2000);
      return;
    }

    this.lines.push(this.activeLine);
    this.activeLine = null;
    this._pending = null;
    this._joinTarget = null;
    this._axisGuides = [];
    this._lastPointScreen = null;
    this._rebuildHelper();
    showToast('Line closed', 'success', 1200);
  }

  finishLine() {
    if (!this.activeLine) return;
    // A stair's perimeter is an area, not an open polyline — it must be closed via
    // Close Loop instead. Leave the in-progress line alone so nothing is lost.
    if (this.mode === 'stairs') {
      showToast('Close the loop to finish a stair perimeter', 'error');
      return;
    }
    // The dblclick gesture that triggers this also fires as one or two ordinary
    // clicks first (see onDown's _isRepeatClick guard, which catches some but isn't
    // timing-proof) — deterministically strip any trailing point(s) left sitting
    // on top of the previous one so the line never ends with a zero-length segment,
    // regardless of exactly how the browser split the gesture into events.
    const pts = this.activeLine.points;
    while (pts.length >= 2) {
      const a = pts[pts.length - 2], b = pts[pts.length - 1];
      if (Math.hypot(a.x - b.x, a.z - b.z) > 1e-4) break;
      pts.pop();
      this.activeLine.segments.pop();
    }
    if (pts.length >= 2) this.lines.push(this.activeLine);
    this.activeLine = null;
    this._pending = null;
    this._joinTarget = null;
    this._axisGuides = [];
    this._lastPointScreen = null;
    this._rebuildHelper();
  }

  cancelDraw() {
    if (!this.activeLine) return;
    this.activeLine = null;
    this._pending = null;
    this._joinTarget = null;
    this._axisGuides = [];
    this._lastPointScreen = null;
    this._rebuildHelper();
  }

  clear() {
    this.lines = [];
    this.activeLine = null;
    this.selected = null;
    this.selectedSegments = [];
    this._pending = null;
    this._joinTarget = null;
    this._axisGuides = [];
    this._cutPreview = null;
    this._lastPointScreen = null;
    this._committedLayerId = null;
    this._dragVertex = null;
    this._dragEdge = null;
    this._hoverVertex = null;
    this._hoverEdge = null;
    this._selectedVertex = null;
    this._selectedEdge = null;
    this._bevelSelection = [];
    this._stairDraft = null;
    this._rebuildHelper();
  }

  // Switches the draft to whichever Blueprint layer is now active, so every layer's
  // own lines stay individually editable even after you've moved on and generated
  // another one — called both when the Blueprint tool is (re)selected and whenever
  // the active layer changes while it's already selected (see LayerManager.setActive).
  // Safe by construction: if you were mid-edit on a DIFFERENT layer, those in-progress
  // edits are flushed onto ITS blueprintData first (even without hitting Generate) so
  // nothing drawn is ever silently lost just by clicking another layer. The one case
  // this refuses to auto-switch out of is a brand-new drawing that was never tied to
  // any layer yet (nothing to flush it onto) — Clear or Generate it first.
  resumeFromActiveLayer() {
    const l = this._app.layers.getActive();
    if (!l?.blueprintData) return;
    if (l.id === this._committedLayerId) return; // already editing this one

    if (this._stairDraft) {
      showToast('Accept or Cancel the current stair before switching layers', 'info', 2500);
      return;
    }
    // An in-progress line (started, not yet closed/finished) can't be flushed —
    // _snapshotDraft() only ever serializes committed `this.lines`, never
    // `this.activeLine` — so unlike the committed-lines case below, this always
    // blocks rather than silently discarding it on switch.
    if (this.activeLine) {
      showToast('Finish or cancel the line you’re drawing before switching layers', 'info', 2500);
      return;
    }
    const hasDraft = this.lines.length > 0;
    if (hasDraft) {
      if (!this._committedLayerId) {
        showToast('Finish or Clear the current drawing before switching layers', 'info', 2500);
        return;
      }
      const prev = this._app.layers.getById(this._committedLayerId);
      if (prev) prev.blueprintData = this._snapshotDraft();
    }

    this._loadFromLayer(l);
  }

  _snapshotDraft() {
    return {
      lines: this.lines.map(ln => ({
        points:   ln.points.map(p => ({ ...p })),
        closed:   ln.closed,
        segments: ln.segments.map(s => ({ ...s })),
        ...(ln.isStair ? { isStair: true, stairSteps: ln.stairSteps, stairAxis: ln.stairAxis } : {}),
      })),
      thickness: this.thickness,
      direction: this.direction,
      workflow:  this.workflow,
    };
  }

  _loadFromLayer(l, quiet = false) {
    this.lines = l.blueprintData.lines.map(ln => ({
      points:   ln.points.map(p => ({ ...p })),
      closed:   ln.closed,
      segments: ln.segments.map(s => ({ ...s })),
      ...(ln.isStair ? { isStair: true, stairSteps: ln.stairSteps, stairAxis: ln.stairAxis } : {}),
    }));
    this.thickness = l.blueprintData.thickness;
    this.direction = l.blueprintData.direction;
    this.workflow  = l.blueprintData.workflow || 'blueprint'; // saves from before the split default to Blueprint
    this.activeLine = null;
    this.selected = null;
    this.selectedSegments = [];
    if (this.mode === 'tag' && this.workflow === 'collision') this.mode = 'draw'; // Tag mode doesn't exist in Collision
    this._committedLayerId = l.id;
    this._dragVertex = null;
    this._dragEdge = null;
    this._hoverVertex = null;
    this._hoverEdge = null;
    this._selectedVertex = null;
    this._selectedEdge = null;
    this._bevelSelection = [];
    this._stairDraft = null;
    this._rebuildHelper();
    if (!quiet) showToast(`Editing "${l.name}"`, 'info', 1500);
  }

  // Switches which authoring paradigm new drawing goes into. Flushes whatever draft
  // is in progress onto its own layer first (same safety as newPlan/
  // resumeFromActiveLayer), then starts blank in the new workflow — the two never
  // share a draft, so Blueprint's tagged lines can never be misread as Collision's
  // floor+holes or vice versa. Picking an existing plan's layer restores this.workflow
  // to match it automatically (see _loadFromLayer), so the toggle always reflects
  // whichever plan is actually loaded.
  setWorkflow(workflow) {
    if (workflow === this.workflow) return;

    if (this._stairDraft) {
      showToast('Accept or Cancel the current stair before switching workflow', 'info', 2500);
      return;
    }
    // Same reasoning as resumeFromActiveLayer(): an in-progress line has nowhere
    // to be flushed to (_snapshotDraft() never serializes `this.activeLine`), so
    // it must always block the switch rather than silently getting discarded.
    if (this.activeLine) {
      showToast('Finish or cancel the line you’re drawing before switching workflow', 'info', 2500);
      return;
    }
    const hasDraft = this.lines.length > 0;
    if (hasDraft) {
      if (!this._committedLayerId) {
        showToast('Finish or Clear the current drawing before switching workflow', 'info', 2500);
        return;
      }
      const prev = this._app.layers.getById(this._committedLayerId);
      if (prev) prev.blueprintData = this._snapshotDraft();
    }

    this.workflow = workflow;
    this.lines = [];
    this.activeLine = null;
    this.selected = null;
    this.selectedSegments = [];
    this._committedLayerId = null;
    if ((this.mode === 'tag' || this.mode === 'stairs') && workflow === 'collision') this.mode = 'draw';
    this._dragVertex = null;
    this._dragEdge = null;
    this._hoverVertex = null;
    this._hoverEdge = null;
    this._selectedVertex = null;
    this._selectedEdge = null;
    this._bevelSelection = [];
    this._stairDraft = null;

    this._rebuildHelper();
    showToast(`Switched to ${workflow === 'collision' ? 'Collision' : 'Blueprint'} workflow`, 'info', 1500);
  }

  // Explicitly starts a new, independent plan as its own layer — creates the layer
  // slot immediately (empty, ready to draw into) rather than waiting for the first
  // Generate, so multiple plans can exist and be picked between right away. Uses the
  // same flush-before-switching safety as resumeFromActiveLayer.
  newPlan() {
    if (this._stairDraft) {
      showToast('Accept or Cancel the current stair before starting a new plan', 'info', 2500);
      return;
    }
    // Same reasoning as resumeFromActiveLayer(): an in-progress line has nowhere
    // to be flushed to (_snapshotDraft() never serializes `this.activeLine`), so
    // it must always block rather than silently getting discarded.
    if (this.activeLine) {
      showToast('Finish or cancel the line you’re drawing before starting a new plan', 'info', 2500);
      return;
    }
    if (this.lines.length) {
      if (!this._committedLayerId) {
        showToast('Finish or Clear the current drawing first', 'info', 2500);
        return;
      }
      const prev = this._app.layers.getById(this._committedLayerId);
      if (prev) prev.blueprintData = this._snapshotDraft();
    } else if (this._committedLayerId) {
      const current = this._app.layers.getById(this._committedLayerId);
      if (current?.blueprintData && current.blueprintData.lines.length === 0 &&
          (current.blueprintData.workflow || 'blueprint') === this.workflow) {
        showToast('Already on a fresh, empty plan', 'info', 1500);
        return;
      }
    }

    this.lines = [];
    this.activeLine = null;
    this.selected = null;
    this.selectedSegments = [];
    this.mode = 'draw';
    this._dragVertex = null;
    this._dragEdge = null;
    this._hoverVertex = null;
    this._hoverEdge = null;
    this._selectedVertex = null;
    this._selectedEdge = null;
    this._bevelSelection = [];
    this._stairDraft = null;

    const name = this._nextBlueprintName();
    const layer = this._app.layers.addMeshLayer(name, new THREE.Group());
    layer.blueprintData = { lines: [], thickness: this.thickness, direction: this.direction, workflow: this.workflow };
    this._committedLayerId = layer.id;

    this._rebuildHelper();
    showToast(`Started "${name}"`, 'success', 1500);
  }

  // First unused "Blueprint N" / "Collision N" name for the current workflow — keeps
  // multiple plans distinguishable in the Layers panel by default (regenerating never
  // renames an already-named layer).
  _nextBlueprintName() {
    const label = this.workflow === 'collision' ? 'Collision' : 'Blueprint';
    const used = new Set(this._app.layers.layers.filter(l => l.blueprintData).map(l => l.name));
    let n = 1;
    while (used.has(`${label} ${n}`)) n++;
    return `${label} ${n}`;
  }

  // Welds every point (across all lines) that sits within WELD_TOLERANCE of another
  // point onto one shared, EXACTLY-equal position — fixes the near-misses freehand
  // clicking leaves behind (a loop that doesn't quite meet back at its start, two
  // lines meant to share a corner that land a few cm apart). Points already connected
  // by a real segment (sequential neighbors, or the wrap edge of an already-closed
  // line) are never merged with each other, so a legitimately short segment can't be
  // collapsed. Separate lines that now touch end-to-end are then chained into a
  // single line by _mergeConnectedChains, closing it if the chain loops back to its
  // own start — welding coordinates alone isn't enough to make e.g. four individually-
  // drawn wall segments count as one closed loop for floor generation, since that
  // only ever looks at one line's own `closed` flag, not coordinates shared across
  // otherwise-unrelated line objects.
  weldNearbyVertices() {
    const slots = [];
    for (const line of this.lines) {
      for (let i = 0; i < line.points.length; i++) slots.push({ line, idx: i });
    }
    if (slots.length < 2) { showToast('Nothing to join', 'info', 1500); return; }

    const parent = slots.map((_, i) => i);
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[a] = b; };

    for (let i = 0; i < slots.length; i++) {
      const si = slots[i], pi = si.line.points[si.idx];
      for (let j = i + 1; j < slots.length; j++) {
        const sj = slots[j];
        if (si.line === sj.line) {
          const d = Math.abs(si.idx - sj.idx);
          const n = si.line.points.length;
          const wrapAdjacent = si.line.closed && d === n - 1;
          if (d === 1 || wrapAdjacent) continue; // already joined by a real segment
        }
        const pj = sj.line.points[sj.idx];
        if (Math.hypot(pi.x - pj.x, pi.z - pj.z) < WELD_TOLERANCE) union(i, j);
      }
    }

    const groups = new Map();
    slots.forEach((s, i) => {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(s);
    });

    let mergedPoints = 0;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const cx = group.reduce((s, g) => s + g.line.points[g.idx].x, 0) / group.length;
      const cz = group.reduce((s, g) => s + g.line.points[g.idx].z, 0) / group.length;
      for (const g of group) { g.line.points[g.idx].x = cx; g.line.points[g.idx].z = cz; }
      mergedPoints += group.length;
    }

    const { closedCount, chainedCount } = this._mergeConnectedChains();
    this.selected = null; // a merge can retire the line/segIdx a selection pointed at
    this.selectedSegments = [];

    this._rebuildHelper();
    const parts = [];
    if (mergedPoints) parts.push(`${mergedPoints} points joined`);
    if (closedCount)  parts.push(`${closedCount} loop${closedCount !== 1 ? 's' : ''} closed`);
    if (chainedCount) parts.push(`${chainedCount} line${chainedCount !== 1 ? 's' : ''} connected`);
    showToast(parts.length ? parts.join(', ') : 'No nearby points to join', parts.length ? 'success' : 'info', 2000);
  }

  // Chains open lines whose endpoints coincide (exactly — after weldNearbyVertices's
  // coordinate pass) end-to-end into single lines, closing any chain that loops back
  // to its own start. Already-closed lines pass through untouched. Lines that don't
  // connect to anything are also passed through untouched (same object, so nothing
  // else holding a reference to them breaks).
  _mergeConnectedChains() {
    const key = (p) => `${p.x.toFixed(4)},${p.z.toFixed(4)}`;
    const open = this.lines.filter(l => !l.closed && l.points.length >= 2);
    const used = new Set();
    const results = [];
    let closedCount = 0, chainedCount = 0;

    const byEnd = new Map();
    const addEnd = (line, isStart) => {
      const p = isStart ? line.points[0] : line.points[line.points.length - 1];
      const k = key(p);
      if (!byEnd.has(k)) byEnd.set(k, []);
      byEnd.get(k).push(line);
    };
    for (const l of open) { addEnd(l, true); addEnd(l, false); }

    for (const start of open) {
      if (used.has(start)) continue;
      used.add(start);
      let points = start.points.slice();
      let segments = start.segments.slice();
      let extended = false;
      let closedLoop = false;

      for (;;) {
        const tailKey = key(points[points.length - 1]);
        // Loop-back can land on the chain's own start (a clean loop) OR on some
        // earlier interior point (a spur that walked INTO a loop rather than being
        // part of one) — e.g. a stub wall visited before the room loop it touches.
        // Checking only points[0] missed the latter, silently turning the loop into
        // one open, self-overlapping line with no wrap corner. Search the whole
        // chain so a mid-chain loop gets split out as its own closed line instead.
        const matchIdx = points.length > 1
          ? points.findIndex((p, i) => i < points.length - 1 && key(p) === tailKey)
          : -1;
        if (matchIdx !== -1) {
          if (matchIdx === 0) {
            closedLoop = true; // duplicate final point popped below, alongside the outer closedLoop branch
          } else {
            const loopPoints   = points.slice(matchIdx, points.length - 1);
            const loopSegments = segments.slice(matchIdx);
            results.push({ points: loopPoints, closed: true, segments: loopSegments });
            closedCount++;
            points = points.slice(0, matchIdx + 1);
            segments = segments.slice(0, matchIdx);
          }
          break;
        }
        const candidates = (byEnd.get(tailKey) || []).filter(l => !used.has(l));
        if (!candidates.length) break;
        const next = candidates[0];
        used.add(next);
        extended = true;
        const atStart = key(next.points[0]) === tailKey;
        const nextPoints   = atStart ? next.points   : next.points.slice().reverse();
        const nextSegments = atStart ? next.segments : next.segments.slice().reverse();
        points = points.concat(nextPoints.slice(1));
        segments = segments.concat(nextSegments);
      }

      if (closedLoop) {
        points.pop(); // duplicate of the start — the wrap segment already connects back to it
        results.push({ points, closed: true, segments });
        closedCount++;
      } else if (extended) {
        results.push({ points, closed: false, segments });
        chainedCount++;
      } else {
        results.push(start); // untouched — keep the same object identity
      }
    }

    const untouched = this.lines.filter(l => l.closed || l.points.length < 2);
    this.lines = [...untouched, ...results];
    return { closedCount, chainedCount };
  }

  // ── Vertex/edge editing (Edit mode) ─────────────────────────
  // Nearest existing vertex to the cursor, in screen space — same radius as Smart
  // Snap's point-join so grabbing a vertex feels consistent with the Draw tool.
  // Only considers committed lines: Edit mode never runs while a line is mid-draw.
  _pickVertex(mx, my) {
    const cam = this._activeCamera();
    let best = null, bestDist = POINT_SNAP_PX;
    for (const line of this.lines) {
      line.points.forEach((p, idx) => {
        const sp = this._worldToScreen(p.x, 0.02, p.z, cam);
        if (!sp) return;
        const d = Math.hypot(sp.x - mx, sp.y - my);
        if (d < bestDist) { bestDist = d; best = { line, idx }; }
      });
    }
    return best;
  }

  // Ends whatever Edit-mode drag is in progress (called on mouseup/mouseleave).
  onUp() {
    if (this._dragVertex || this._dragEdge) {
      this._dragVertex = null;
      this._dragEdge = null;
      this._joinTarget = null;
      this._axisGuides = [];
      this._pending = null;
      this._rebuildHelper();
    }
  }

  // Pure bevel math, shared by the live preview and the actual apply step — never
  // mutates the line. Given a vertex, a chamfer distance and a segment count, returns
  // the polyline of points it would become (p1 ... p2), clamped so the bevel can
  // never eat past the midpoint of either adjacent edge (which would overshoot the
  // neighboring vertex and invert the segment). Returns null if the vertex has fewer
  // than two neighbors (an open line's own endpoint — nothing on that side to cut
  // into) or the edges are too short for any positive clamp to survive.
  //
  // segments === 1 returns just [p1, p2] — a flat chamfer cut, identical to the
  // tool's original single-segment behavior. segments > 1 instead fits a circular
  // arc tangent to both edges at p1/p2 (radius r = d·tan(θ/2), center on the angle
  // bisector at distance d/cos(θ/2) from the vertex, where θ is the angle between
  // the two edges) and samples the interior points evenly along it, producing a
  // faceted/rounded fillet. Falls back to the flat [p1, p2] cut if the corner is too
  // close to a straight line (θ near π) or a cusp (θ near 0) for a fillet to make sense.
  _computeBevel(line, idx, dist, segments) {
    const n = line.points.length;
    if (n < 3) return null;
    const hasPrev = line.closed || idx > 0;
    const hasNext = line.closed || idx < n - 1;
    if (!hasPrev || !hasNext) return null;

    const prevIdx = (idx - 1 + n) % n;
    const nextIdx = (idx + 1) % n;
    const v = line.points[idx], pv = line.points[prevIdx], nv = line.points[nextIdx];

    const lenPrev = Math.hypot(pv.x - v.x, pv.z - v.z);
    const lenNext = Math.hypot(nv.x - v.x, nv.z - v.z);
    const d = Math.min(dist, lenPrev * 0.49, lenNext * 0.49);
    if (d < 1e-6) return null;

    const dPrevX = (pv.x - v.x) / lenPrev, dPrevZ = (pv.z - v.z) / lenPrev;
    const dNextX = (nv.x - v.x) / lenNext, dNextZ = (nv.z - v.z) / lenNext;
    const p1 = { x: v.x + dPrevX * d, z: v.z + dPrevZ * d };
    const p2 = { x: v.x + dNextX * d, z: v.z + dNextZ * d };

    const nSeg = Math.max(1, Math.round(segments) || 1);
    if (nSeg <= 1) return [p1, p2];

    const bisX = dPrevX + dNextX, bisZ = dPrevZ + dNextZ;
    const bisLen = Math.hypot(bisX, bisZ);
    const cosTheta = Math.max(-1, Math.min(1, dPrevX * dNextX + dPrevZ * dNextZ));
    const halfTheta = Math.acos(cosTheta) / 2;
    if (bisLen < 1e-6 || halfTheta < 1e-4 || halfTheta > Math.PI / 2 - 1e-4) return [p1, p2];

    const bisUX = bisX / bisLen, bisUZ = bisZ / bisLen;
    const L = d / Math.cos(halfTheta);
    const r = d * Math.tan(halfTheta);
    const cx = v.x + bisUX * L, cz = v.z + bisUZ * L;

    const a1 = Math.atan2(p1.z - cz, p1.x - cx);
    const a2 = Math.atan2(p2.z - cz, p2.x - cx);
    const delta = _angleDiff(a2, a1); // shortest signed sweep from a1 to a2

    const pts = [p1];
    for (let i = 1; i < nSeg; i++) {
      const a = a1 + delta * (i / nSeg);
      pts.push({ x: cx + r * Math.cos(a), z: cz + r * Math.sin(a) });
    }
    pts.push(p2);
    return pts;
  }

  // Actually chamfers/fillets a sharp corner: replaces the vertex at `idx` with the
  // polyline _computeBevel found, joined by new segments — a Blender-style vertex
  // bevel. Walks the original line in order, splicing that polyline in for the
  // beveled vertex plus one new {tag:'wall'} segment per new sub-edge. Every other
  // point/segment carries straight through unchanged — segments only hold
  // {tag, ...}, never a reference to a specific point, so reusing them as-is
  // preserves tags/door data even though their endpoints have shifted. This also
  // handles a closed loop's wrap-around seam for free: no special-casing needed
  // for idx === 0. Returns true if the vertex was actually beveled.
  _bevelVertexAt(line, idx, dist, segments) {
    const pts = this._computeBevel(line, idx, dist, segments);
    if (!pts) return false;
    const n = line.points.length;

    const newPoints = [], newSegments = [];
    for (let i = 0; i < n; i++) {
      if (i === idx) newPoints.push(...pts);
      else newPoints.push(line.points[i]);

      const hasOutgoing = line.closed || i < n - 1;
      if (hasOutgoing) {
        if (i === idx) {
          for (let k = 0; k < pts.length - 1; k++) newSegments.push({ tag: 'wall' });
          newSegments.push(line.segments[i]);
        } else newSegments.push(line.segments[i]);
      }
    }
    line.points = newPoints;
    line.segments = newSegments;
    return true;
  }

  // Commits every queued Bevel-mode vertex at once, at the current bevelSize/bevelSegments.
  // Vertices sharing a line are applied highest-index-first: splicing at `idx` only
  // ever shifts points AFTER idx, so processing high-to-low keeps every
  // not-yet-processed index valid — including two adjacent selected vertices or a
  // closed loop's own wrap-around pair. A later bevel that lands next to an already-
  // applied one naturally re-clamps against that fresh neighbor, so touching corners
  // can never cross or overlap even when beveled in the same batch.
  applyBevelSelection() {
    if (!this._bevelSelection.length) { showToast('Select at least one vertex first', 'error'); return; }
    const byLine = new Map();
    for (const { line, idx } of this._bevelSelection) {
      if (!byLine.has(line)) byLine.set(line, []);
      byLine.get(line).push(idx);
    }
    let count = 0;
    for (const [line, idxs] of byLine) {
      idxs.sort((a, b) => b - a);
      for (const idx of idxs) { if (this._bevelVertexAt(line, idx, this.bevelSize, this.bevelSegments)) count++; }
    }
    this._bevelSelection = [];
    this._rebuildHelper();
    showToast(count ? `Beveled ${count} ${count !== 1 ? 'vertices' : 'vertex'}` : 'Nothing to bevel — edges too short',
      count ? 'success' : 'error', 1500);
  }

  // Discards the pending Bevel-mode selection without changing anything.
  cancelBevelSelection() {
    if (!this._bevelSelection.length) return;
    this._bevelSelection = [];
    this._rebuildHelper();
  }

  // ── Stairs ───────────────────────────────────────────────────
  // Splits a stair perimeter's axis-aligned bounding box into `steps` equal bands
  // along `axis`, returning the `steps - 1` internal division lines between them —
  // the visual tread/riser lines of the stair. The band POSITIONS come from the
  // bounding box (evenly spaced across its width), but each line's extent is then
  // clipped to the actual polygon via _clipLineToPolygon — for a plain rectangle
  // that's the same as spanning the full bbox, but for an irregular/non-rectangular
  // perimeter it keeps every division line inside the perimeter instead of running
  // through the bbox corners where there's no stair. `steps` is clamped to at least
  // 1 (which yields zero division lines — just the bare perimeter).
  _computeStairDivisions(draftOrLine, steps, axis) {
    const pts = draftOrLine.points;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z; if (p.z > maxZ) maxZ = p.z;
    }
    const n = Math.max(1, Math.round(steps));
    const lines = [];
    for (let k = 1; k < n; k++) {
      const coord = axis === 'x' ? minX + (maxX - minX) * (k / n) : minZ + (maxZ - minZ) * (k / n);
      for (const [a, b] of this._clipLineToPolygon(pts, axis, coord)) {
        lines.push(axis === 'x' ? [{ x: coord, z: a }, { x: coord, z: b }] : [{ x: a, z: coord }, { x: b, z: coord }]);
      }
    }
    return lines;
  }

  // Clips the infinite line `axis === coord` (axis: 'x' or 'z') against polygon `pts`
  // via edge-crossing (ray-cast) intersection, returning the [start, end] pairs along
  // the OTHER axis that fall inside it. Pairing sorted crossings even/odd correctly
  // handles concave perimeters (multiple inside spans per line), which is what keeps
  // stair division lines from crossing outside a non-rectangular perimeter.
  _clipLineToPolygon(pts, axis, coord) {
    const other = axis === 'x' ? 'z' : 'x';
    const n = pts.length;
    const hits = [];
    for (let i = 0; i < n; i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      const av = a[axis], bv = b[axis];
      if ((av <= coord && bv > coord) || (bv <= coord && av > coord)) {
        const t = (coord - av) / (bv - av);
        hits.push(a[other] + (b[other] - a[other]) * t);
      }
    }
    hits.sort((x, y) => x - y);
    const segs = [];
    for (let i = 0; i + 1 < hits.length; i += 2) segs.push([hits[i], hits[i + 1]]);
    return segs;
  }

  // Commits the drawn perimeter as a real line — from here on it behaves like any
  // other line (visible, editable in Edit/Bevel/Cut) except that geometry
  // generation (buildGeometry()) skips it for walls AND floor entirely, instead
  // emitting the thin step-division strips computed by _stairGeometryForLine.
  acceptStairDraft() {
    if (!this._stairDraft) { showToast('Draw a stair perimeter first', 'error'); return; }
    const line = this._stairDraft;
    line.isStair    = true;
    line.stairSteps = Math.max(1, Math.round(this.stairSteps));
    line.stairAxis  = this.stairAxis;
    this.lines.push(line);
    this._stairDraft = null;
    this._rebuildHelper();
    showToast('Stairs added', 'success', 1500);
  }

  cancelStairDraft() {
    if (!this._stairDraft) return;
    this._stairDraft = null;
    this._rebuildHelper();
  }

  // Flat, floor-level ribbon strips (STAIR_THICKNESS wide, centered on each line —
  // same "thin strip on the ground" treatment as door leaves) for every step
  // division of a committed stair line, PLUS the mitered perimeter ring from
  // _stairPerimeterGeometry. Shared by both workflows' buildGeometry.
  _stairGeometryForLine(line) {
    const divisions = this._computeStairDivisions(line, line.stairSteps || 1, line.stairAxis || 'z');
    const geos = divisions.map(([p0, p1]) => this._polylineStrip([p0, p1], STAIR_THICKNESS));
    geos.push(this._stairPerimeterGeometry(line));
    return geos;
  }

  // The perimeter is a closed loop, unlike the internal step divisions (independent
  // straight segments) — building each edge as its own unmitered _polylineStrip left
  // a gap at every corner (no join between adjacent strips' ends). Instead, offset
  // the whole loop outward and inward by half STAIR_THICKNESS (same mitered-corner
  // _offsetChain machinery walls use, which already normalizes for winding so this
  // is correct regardless of which direction the perimeter was drawn) to build one
  // continuous ring shape with no seams, flattened at the same height as the
  // division-line strips so they read as one mesh.
  _stairPerimeterGeometry(line) {
    const half = STAIR_THICKNESS / 2;
    const outer = this._offsetChain(line.points, half, line.closed);
    const inner = this._offsetChain(line.points, -half, line.closed);
    const shape = this._ribbonShape(outer, inner, line.closed);
    const geo = new THREE.ShapeGeometry(shape);
    geo.rotateX(-Math.PI / 2);
    geo.translate(0, 0.02, 0);
    // ShapeGeometry adds normal/uv attributes that the rest of this bucket's pieces
    // (_polylineStrip's bare position-only geometry, shared via mergeGeometries) don't
    // have — mergeGeometries requires identical attribute sets across all inputs, so
    // drop them here rather than adding them everywhere else.
    geo.deleteAttribute('normal');
    geo.deleteAttribute('uv');
    return geo;
  }

  // ── Segment tagging ─────────────────────────────────────────
  _pickSegment(pt) {
    let best = null, bestDist = SEG_PICK_WORLD;
    for (const line of this.lines) {
      const n = line.points.length;
      const edges = line.closed ? n : n - 1;
      for (let i = 0; i < edges; i++) {
        const a = line.points[i], b = line.points[(i + 1) % n];
        const d = _pointSegDist2D(pt, a, b);
        if (d < bestDist) { bestDist = d; best = { line, segIdx: i }; }
      }
    }
    return best;
  }

  // ── Cutting (insert a vertex mid-segment to create new, independently taggable
  // segments — without this, a division could only ever land at an existing vertex) ──
  // Ignores the ~2% near each endpoint so a cut can't land on top of an existing
  // vertex and create a degenerate near-zero-length segment.
  _pickPointOnLine(pt) {
    let best = null, bestDist = SEG_PICK_WORLD;
    for (const line of this.lines) {
      const n = line.points.length;
      const edges = line.closed ? n : n - 1;
      for (let i = 0; i < edges; i++) {
        const a = line.points[i], b = line.points[(i + 1) % n];
        const { dist, t } = _pointSegProject2D(pt, a, b);
        if (dist < bestDist && t > 0.02 && t < 0.98) {
          bestDist = dist;
          best = { line, segIdx: i, point: { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t } };
        }
      }
    }
    return best;
  }

  // Splits line.segments[segIdx] into two segments meeting at `point`, both copies
  // of the original (tag + door options) — the user retags either half afterward in
  // Tag mode. The closing (wrap-around) edge of a closed line is the one case where
  // the new vertex must be appended at the END of points[], not spliced mid-array.
  cutSegmentAt({ line, segIdx, point }) {
    const n = line.points.length;
    const original = line.segments[segIdx];
    const isWrapEdge = line.closed && segIdx === n - 1;

    if (isWrapEdge) line.points.push(point);
    else line.points.splice(segIdx + 1, 0, point);

    line.segments.splice(segIdx, 1, { ...original }, { ...original });

    this.selected = { line, segIdx };
    this.selectedSegments = [this.selected];
    this._cutPreview = null;
    this._rebuildHelper();
    showToast('Segment cut', 'success', 1200);
  }

  // Applies `tag` to every segment currently in the Tag mode multi-selection at
  // once (see onDown's Shift+click handling) — with Whole Loop on, every segment of
  // each selected line, not just the exact ones clicked. A Set dedupes automatically
  // (e.g. two selected segments on the same line under Whole Loop both expand to
  // that line's full segment list) so nothing gets tagged more than once.
  setSegmentTag(tag) {
    if (!this.selectedSegments.length) { showToast('Click a segment first', 'error'); return; }
    const targets = new Set();
    if (this.tagWholeLoop) {
      for (const { line } of this.selectedSegments) for (const seg of line.segments) targets.add(seg);
    } else {
      for (const { line, segIdx } of this.selectedSegments) targets.add(line.segments[segIdx]);
    }
    for (const seg of targets) {
      seg.tag = tag;
      if (tag === 'door') {
        seg.doorType  = seg.doorType  || 'simple';  // 'simple' | 'double'
        seg.doorHinge = seg.doorHinge || 'start';   // 'start' | 'end' — which jamb hinges (simple only)
        seg.doorSwing = seg.doorSwing || 'inside';  // 'inside' | 'outside' — which side of the door
                                                     // line (gap) the leaf swings perpendicular into
      }
      if (tag !== 'wall') delete seg.open; // 'open' only ever means anything on a wall segment
    }
    if (targets.size > 1) showToast(`Tagged ${targets.size} segments`, 'success', 1200);
    this._rebuildHelper();
  }

  // Only meaningful for a single selected segment — with several selected at once
  // (see onDown's Shift+click multi-select), which one the door sub-controls would
  // even be editing is ambiguous, so hide them rather than silently acting on just
  // whichever was clicked last.
  getSelectedSegment() {
    if (this.selectedSegments.length !== 1) return null;
    return this.selected ? this.selected.line.segments[this.selected.segIdx] : null;
  }

  // Toggles the 'open' flag on every currently-selected WALL segment (same
  // Whole-Loop-aware target expansion as setSegmentTag). An open wall segment
  // keeps its 'wall' tag — and with it every other wall behavior: it stays part of
  // the same run for corner-fill purposes, doesn't split the loop, and a closed
  // loop containing one still gets its floor — but produces no geometry of its
  // own, leaving a plain gap in the wall ribbon (see _openSplitRun). Meant for
  // stair openings, gaps around obstacles, or doorless exits where a full
  // door/window jamb treatment isn't wanted.
  setSegmentOpen(open) {
    if (!this.selectedSegments.length) { showToast('Click a segment first', 'error'); return; }
    const targets = new Set();
    if (this.tagWholeLoop) {
      for (const { line } of this.selectedSegments) for (const seg of line.segments) targets.add(seg);
    } else {
      for (const { line, segIdx } of this.selectedSegments) targets.add(line.segments[segIdx]);
    }
    let count = 0;
    for (const seg of targets) {
      if (seg.tag !== 'wall') continue;
      seg.open = open;
      count++;
    }
    if (!count) { showToast('Open only applies to wall segments', 'error'); return; }
    this._rebuildHelper();
  }

  setDoorType(type) {
    const seg = this.getSelectedSegment();
    if (!seg || seg.tag !== 'door') return;
    seg.doorType = type;
  }

  setDoorHinge(hinge) {
    const seg = this.getSelectedSegment();
    if (!seg || seg.tag !== 'door') return;
    seg.doorHinge = hinge;
  }

  setDoorSwing(swing) {
    const seg = this.getSelectedSegment();
    if (!seg || seg.tag !== 'door') return;
    seg.doorSwing = swing;
  }

  _removeLine(line) {
    const idx = this.lines.indexOf(line);
    if (idx >= 0) this.lines.splice(idx, 1);
  }

  // Removes one segment from a line:
  //  - closed loop → opens it at that edge (same points, one fewer segment)
  //  - open line, only segment → the whole line is gone
  //  - open line, end segment  → line shortens by that one point
  //  - open line, middle segment → splits into two separate open lines
  _deleteSegment(line, segIdx) {
    const n = line.points.length;

    if (line.closed) {
      // Rotate so the deleted edge becomes the seam: the line now starts right
      // after it and runs the long way around back to the point before it.
      const points = [], segments = [];
      for (let k = 0; k < n; k++) points.push(line.points[(segIdx + 1 + k) % n]);
      for (let k = 0; k < n - 1; k++) segments.push(line.segments[(segIdx + 1 + k) % n]);
      line.points = points;
      line.segments = segments;
      line.closed = false;
      showToast('Loop opened', 'success', 1200);
      return;
    }

    if (n <= 2) {
      this._removeLine(line);
      showToast('Line deleted', 'success', 1200);
      return;
    }

    if (segIdx === 0) {
      line.points.shift();
      line.segments.shift();
      showToast('Segment deleted', 'success', 1200);
      return;
    }

    if (segIdx === n - 2) {
      line.points.pop();
      line.segments.pop();
      showToast('Segment deleted', 'success', 1200);
      return;
    }

    // Middle segment — split into two lines at the gap.
    const pointsA = line.points.slice(0, segIdx + 1);
    const segmentsA = line.segments.slice(0, segIdx);
    const pointsB = line.points.slice(segIdx + 1);
    const segmentsB = line.segments.slice(segIdx + 1);
    const newLines = [];
    if (pointsA.length >= 2) newLines.push({ points: pointsA, closed: false, segments: segmentsA });
    if (pointsB.length >= 2) newLines.push({ points: pointsB, closed: false, segments: segmentsB });
    const idx = this.lines.indexOf(line);
    if (idx >= 0) this.lines.splice(idx, 1, ...newLines);
    showToast('Segment deleted — line split', 'success', 1500);
  }

  // ── 3D draft helper (always-visible, camera-independent) ──────
  // One extra, larger point on top of the plain white vertex markers — used for the
  // Edit-mode drag/hover highlight and the Bevel-mode selection/hover markers.
  _addVertexMarker(p, color, size = 11) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([p.x, 0.04, p.z]), 3));
    const mat = new THREE.PointsMaterial({ color, size, sizeAttenuation: false, depthTest: false });
    const pts = new THREE.Points(geo, mat);
    pts.renderOrder = 9990;
    this._helperGroup.add(pts);
  }

  // True if segment `idx` of `line` is part of the current Tag mode multi-selection
  // — with Whole Loop on, every segment of ANY selected line counts, not just the
  // exact index(es) that were clicked (matches setSegmentTag's own Whole Loop reach).
  _isTagSelected(line, idx) {
    return this.selectedSegments.some(s => s.line === line && (this.tagWholeLoop || s.segIdx === idx));
  }

  _rebuildHelper() {
    this._helperGroup.children.forEach(c => { c.geometry?.dispose(); c.material?.dispose(); });
    this._helperGroup.clear();

    const allLines = [
      ...this.lines,
      ...(this.activeLine ? [this.activeLine] : []),
      ...(this._stairDraft ? [this._stairDraft] : []),
    ];
    let hasContent = false;

    // Edge being dragged, hovered, or persistently selected (from a click — what
    // Delete Edge will act on), in Edit mode — highlighted the same way Tag mode
    // highlights its selected segment.
    const editEdge = this.mode === 'edit' ? (this._dragEdge || this._hoverEdge || this._selectedEdge) : null;

    for (const line of allLines) {
      const n = line.points.length;
      if (!n) continue;
      hasContent = true;

      for (let i = 0; i < n - 1; i++) {
        const tag = line.segments[i]?.tag || 'wall';
        const hl  = this._isTagSelected(line, i) ||
                    (editEdge && editEdge.line === line && editEdge.segIdx === i);
        this._helperGroup.add(this._segmentLine(line.points[i], line.points[i + 1], tag, hl, line.isStair, !!line.segments[i]?.open));
      }
      if (line.closed && n > 2) {
        const idx = n - 1;
        const tag = line.segments[idx]?.tag || 'wall';
        const hl  = this._isTagSelected(line, idx) ||
                    (editEdge && editEdge.line === line && editEdge.segIdx === idx);
        this._helperGroup.add(this._segmentLine(line.points[idx], line.points[0], tag, hl, line.isStair, !!line.segments[idx]?.open));
      }

      const posArr = new Float32Array(n * 3);
      line.points.forEach((p, i) => { posArr[i*3] = p.x; posArr[i*3+1] = 0.03; posArr[i*3+2] = p.z; });
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
      const pts = new THREE.Points(geo, new THREE.PointsMaterial({ color: 0xffffff, size: 6, sizeAttenuation: false, depthTest: false }));
      pts.renderOrder = 9989;
      this._helperGroup.add(pts);

      // Stairs: preview the step-division lines — a committed stair uses its own
      // stored steps/axis, the pending draft uses the tool's LIVE values (so the
      // Steps/Axis controls update this preview immediately, before Accept).
      if (line.isStair || line === this._stairDraft) {
        const steps = line.isStair ? line.stairSteps : this.stairSteps;
        const axis  = line.isStair ? line.stairAxis  : this.stairAxis;
        for (const [p0, p1] of this._computeStairDivisions(line, steps, axis)) {
          const dGeo = new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(p0.x, 0.03, p0.z), new THREE.Vector3(p1.x, 0.03, p1.z),
          ]);
          const dMat = new THREE.LineBasicMaterial({ color: TYPE_COLORS.lines, depthTest: false, transparent: true, opacity: 0.85 });
          const divLine = new THREE.Line(dGeo, dMat);
          divLine.renderOrder = 9989;
          this._helperGroup.add(divLine);
        }
      }
    }

    // Vertex being dragged, or (if none) hovered, in Edit mode — drawn as one extra,
    // larger point on top of the plain white vertex markers above.
    const editVertex = this.mode === 'edit' ? (this._dragVertex || this._hoverVertex) : null;
    if (editVertex) {
      this._addVertexMarker(editVertex.line.points[editVertex.idx], this._dragVertex ? 0xffee44 : 0x78ff78);
      hasContent = true;
    }

    // Edit mode: the persistently-selected vertex (from a click, not just hover/drag)
    // gets its own marker — distinct from the drag/hover ones above, so it reads as
    // "selected" (i.e. what Delete Vertex, or the corner-align controls if this
    // happens to be a wall/window/door corner, will act on) rather than just "under
    // the cursor". A corner vertex additionally gets a short ray showing which world
    // axis its post will square off along once a non-default alignment is chosen.
    if (this.mode === 'edit' && this._selectedVertex && this.lines.includes(this._selectedVertex.line)) {
      const { line, idx } = this._selectedVertex;
      const v = line.points[idx];
      this._addVertexMarker(v, 0x4a9eff, 13);
      hasContent = true;
      const cornerSel = this.getSelectedCornerVertex();
      const dir = cornerSel ? BlueprintTool.CORNER_AXIS_DIRS[cornerSel.align] : null;
      if (dir) {
        const len = Math.max(0.3, this.thickness * 2);
        const geo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(v.x, 0.05, v.z),
          new THREE.Vector3(v.x + dir.x * len, 0.05, v.z + dir.z * len),
        ]);
        const mat = new THREE.LineBasicMaterial({ color: 0x4a9eff, depthTest: false, transparent: true, opacity: 0.95 });
        const ray = new THREE.Line(geo, mat);
        ray.renderOrder = 9991;
        this._helperGroup.add(ray);
      }
    }

    // Bevel mode: every queued vertex gets a gold marker plus a live preview of the
    // chamfer/fillet polyline at the CURRENT bevel size + segment count (so dragging
    // either control updates every pending corner at once, before anything is
    // actually committed), and the vertex under the cursor — if not already queued —
    // gets a lighter hover marker.
    if (this.mode === 'bevel') {
      for (const { line, idx } of this._bevelSelection) {
        this._addVertexMarker(line.points[idx], 0xffaa00);
        hasContent = true;
        const pts = this._computeBevel(line, idx, this.bevelSize, this.bevelSegments);
        if (pts) {
          const geo = new THREE.BufferGeometry().setFromPoints(
            pts.map(p => new THREE.Vector3(p.x, 0.035, p.z))
          );
          const mat = new THREE.LineBasicMaterial({ color: 0xffee44, depthTest: false, transparent: true, opacity: 0.95 });
          const previewLine = new THREE.Line(geo, mat);
          previewLine.renderOrder = 9991;
          this._helperGroup.add(previewLine);
        }
      }
      const hv = this._hoverVertex;
      if (hv && !this._bevelSelection.some(s => s.line === hv.line && s.idx === hv.idx)) {
        this._addVertexMarker(hv.line.points[hv.idx], 0x78ff78);
        hasContent = true;
      }
    }

    this._helperGroup.visible = hasContent && this._app.tools.tool === 'blueprint';
    this._app.renderer?.setDirty?.();
  }

  _segmentLine(p0, p1, tag, highlighted, isStair = false, open = false) {
    const geo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(p0.x, 0.02, p0.z),
      new THREE.Vector3(p1.x, 0.02, p1.z),
    ]);
    const color = highlighted ? 0xffffff : isStair ? TYPE_COLORS.lines : tagColor(tag);
    // Dashed rather than solid so an 'open' wall segment (see setSegmentOpen) reads
    // at a glance as "no geometry here" in the Tag mode preview, before solidifying.
    const mat = open
      ? new THREE.LineDashedMaterial({ color, depthTest: false, transparent: true, opacity: 0.95, dashSize: 0.1, gapSize: 0.08 })
      : new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95 });
    const line = new THREE.Line(geo, mat);
    if (open) line.computeLineDistances();
    line.renderOrder = 9988;
    return line;
  }

  // ── Geometry generation ─────────────────────────────────────
  // Groups a line's segments into contiguous same-tag runs, merging the first/last
  // run of a closed line when they share a tag (the loop wraps through them).
  _runsForLine(line) {
    const segs = line.segments;
    const n = segs.length;
    if (!n) return [];
    const runs = [];
    let curTag = segs[0].tag, curIdxs = [0];
    for (let i = 1; i < n; i++) {
      if (segs[i].tag === curTag) curIdxs.push(i);
      else { runs.push({ tag: curTag, idxs: curIdxs }); curTag = segs[i].tag; curIdxs = [i]; }
    }
    runs.push({ tag: curTag, idxs: curIdxs });

    if (line.closed && runs.length > 1 && runs[0].tag === runs[runs.length - 1].tag) {
      const first = runs.shift();
      const last  = runs.pop();
      runs.push({ tag: last.tag, idxs: [...last.idxs, ...first.idxs] });
    }

    // vertIdxs: the original line-vertex indices this run's centerline passes through,
    // in order — lets ribbon generation slice the whole-line mitered offset (computed
    // once per line, see buildGeometry) instead of re-offsetting just this run's own
    // points, which is what used to leave gaps at wall/window tag boundaries: an offset
    // computed from only one run's points treats that boundary as an open end (no miter
    // with the neighboring run's edge), so two runs meeting at an angle didn't line up.
    const nv = line.points.length;
    const fullLoop = line.closed && runs.length === 1 && runs[0].idxs.length === n;
    runs.forEach(r => {
      r.fullLoop = fullLoop;
      r.vertIdxs = fullLoop ? line.points.map((_, i) => i) : [r.idxs[0], ...r.idxs.map(i => (i + 1) % nv)];
      r.points = r.vertIdxs.map(vi => line.points[vi]);
    });
    return runs;
  }

  // Offsets a point chain by `dist` along its left-hand normal (negative = right),
  // with mitered joins at interior vertices (clamped so sharp corners don't spike).
  //
  // For a CLOSED loop, "left" only means "outward, away from the loop's own
  // interior" if the loop happens to have been traced clockwise. perpLeft() rotates
  // each edge direction +90° (a fixed rule), but a polygon's interior sits on its
  // LEFT when traced counter-clockwise and on its RIGHT when traced clockwise — so
  // without normalizing for winding, the exact same 'left' direction setting would
  // offset outward for a loop drawn one way and inward (cutting into / overlapping
  // the floor it's supposed to enclose) for the same loop drawn the other way.
  // That made wall generation depend on which way the user happened to click
  // around the room, producing a mesh that looked "broken" unpredictably. Normalize
  // by the loop's own signed area so a positive `dist` always grows away from that
  // loop's own interior, regardless of draw direction — walls then always end up
  // surrounding the floor rather than sometimes punching through it.
  // Sign to apply to a closed loop's offset distance so 'left' always means
  // "outward, away from this loop's own interior" regardless of draw direction (see
  // the comment above _offsetChain). Exposed separately so a partial run sliced out
  // of a bigger loop — which has no interior of its own to check, since it's just
  // an open arc — can borrow its PARENT LINE's sign instead of computing one from
  // just its own points (which either wouldn't apply at all, being open, or — for
  // a run that happens to be closed on its own — could disagree with the line and
  // send glass/walls offsetting in opposite directions from each other).
  _windingSign(points, closed) {
    if (!closed) return 1;
    let signedArea = 0;
    const k = points.length;
    for (let i = 0; i < k; i++) {
      const a = points[i], b = points[(i + 1) % k];
      signedArea += a.x * b.z - b.x * a.z;
    }
    return signedArea > 0 ? -1 : 1;
  }

  // `signOverride`, when given, replaces the winding sign _offsetChain would
  // otherwise derive from `points`/`closed` itself — see _windingSign.
  _offsetChain(points, dist, closed, signOverride = null) {
    const k = points.length;
    if (Math.abs(dist) < 1e-9) return points.map(p => ({ x: p.x, z: p.z }));
    dist *= signOverride ?? this._windingSign(points, closed);
    const out = [];
    for (let i = 0; i < k; i++) {
      let nIn = null, nOut = null;
      if (i > 0 || closed) {
        const a = points[(i - 1 + k) % k], b = points[i];
        nIn = perpLeft(b.x - a.x, b.z - a.z);
      }
      if (i < k - 1 || closed) {
        const a = points[i], b = points[(i + 1) % k];
        nOut = perpLeft(b.x - a.x, b.z - a.z);
      }
      let nx, nz, scale = 1;
      if (nIn && nOut) {
        const mx = nIn.x + nOut.x, mz = nIn.z + nOut.z;
        const mlen = Math.hypot(mx, mz);
        if (mlen < 1e-6) { nx = nIn.x; nz = nIn.z; }
        else {
          nx = mx / mlen; nz = mz / mlen;
          const cosHalf = nx * nIn.x + nz * nIn.z;
          scale = cosHalf > 0.15 ? Math.min(4, 1 / cosHalf) : 4; // clamp sharp-angle spikes
        }
      } else {
        const n = nIn || nOut;
        nx = n.x; nz = n.z;
      }
      out.push({ x: points[i].x + nx * dist * scale, z: points[i].z + nz * dist * scale });
    }
    return out;
  }

  // Builds a 2D ribbon (or annulus, for a full closed loop) Shape from an outer and
  // inner point chain that are already aligned index-for-index (same length, same
  // vertex order). Shared by _ribbonShapeForRun (slices a chain shared by the whole
  // line, for tags whose thickness matches the wall) and window runs (which offset
  // independently at their own, thinner thickness — see _buildBlueprintGeometry).
  // Shape Y is fed as -worldZ so that, after _extrude's rotateX(-90°), world X/Z
  // come out unflipped and height runs along +Y.
  _ribbonShape(outer, inner, closed) {
    const shape = new THREE.Shape();
    outer.forEach((p, i) => i === 0 ? shape.moveTo(p.x, -p.z) : shape.lineTo(p.x, -p.z));

    if (closed) {
      shape.closePath();
      const hole = new THREE.Path();
      const rev = inner.slice().reverse(); // opposite winding so it reads as a hole
      rev.forEach((p, i) => i === 0 ? hole.moveTo(p.x, -p.z) : hole.lineTo(p.x, -p.z));
      hole.closePath();
      shape.holes.push(hole);
    } else {
      inner.slice().reverse().forEach(p => shape.lineTo(p.x, -p.z));
      shape.closePath();
    }
    return shape;
  }

  // Builds a run's ribbon by slicing the whole-line mitered offset chains at this
  // run's vertex indices — see the comment in _runsForLine for why this must NOT
  // re-offset just the run's own points (adjacent same-thickness runs would gap).
  _ribbonShapeForRun(run, outerFull, innerFull) {
    const outer = run.vertIdxs.map(vi => outerFull[vi]);
    const inner = run.vertIdxs.map(vi => innerFull[vi]);
    return this._ribbonShape(outer, inner, run.fullLoop);
  }

  // Splits a 'wall' run into ribbon pieces around any segment flagged `open` (see
  // setSegmentOpen) — each piece skips the open segment's own span entirely,
  // leaving a plain gap (no jamb, no cap) rather than producing geometry for it.
  // An open segment at the wrap edge of a full closed loop breaks the ring open
  // there too, same as anywhere else in the run — a piece is never closed, since
  // cutting even one gap out of a loop leaves only open arcs.
  _openSplitRun(run, line) {
    const verts = run.fullLoop ? [...run.vertIdxs, run.vertIdxs[0]] : run.vertIdxs;
    const pieces = [];
    let cur = [verts[0]];
    for (let i = 0; i < run.idxs.length; i++) {
      if (line.segments[run.idxs[i]].open) {
        if (cur.length > 1) pieces.push({ vertIdxs: cur, closed: false });
        cur = [verts[i + 1]];
      } else {
        cur.push(verts[i + 1]);
      }
    }
    if (cur.length > 1) pieces.push({ vertIdxs: cur, closed: false });
    return pieces;
  }

  _extrude(shape, height) {
    const geo = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false, curveSegments: 1, steps: 1 });
    geo.rotateX(-Math.PI / 2);
    return geo;
  }

  // Small triangular fill patch, extruded to wall height, used below to close the
  // gap that otherwise appears wherever a window run meets a wall run.
  _cornerFillGeometry(p0, p1, p2) {
    const shape = new THREE.Shape();
    shape.moveTo(p0.x, -p0.z);
    shape.lineTo(p1.x, -p1.z);
    shape.lineTo(p2.x, -p2.z);
    shape.closePath();
    return this._extrude(shape, WALL_HEIGHT);
  }

  // ── Corner-align override (wall↔window/glass/door/opening boundary vertices) ──
  // AXIS_DIRS keys are the four choices offered in the options bar (Edit mode) for
  // a vertex sitting exactly on a wall<->window, wall<->door, or wall<->opening
  // boundary.
  static CORNER_AXIS_DIRS = { x: { x: 1, z: 0 }, '-x': { x: -1, z: 0 }, z: { x: 0, z: 1 }, '-z': { x: 0, z: -1 } };
  static CORNER_BOUNDARY_TAGS = ['window', 'door'];

  // True if segments `idx-1`/`idx` (the pair meeting at vertex `idx`) are both
  // tagged 'wall' but differ in their `open` flag (see setSegmentOpen) — the edge
  // of an opening cut into an otherwise-solid wall run. Distinct from the tag-run
  // boundaries _isWallCornerBoundary otherwise checks: 'open' is a flag on a
  // 'wall' segment, not a separate tag, so _runsForLine never splits a run there,
  // and this has to look at the two segments directly instead of at run edges.
  _isOpenBoundary(line, idx) {
    const segs = line.segments;
    const n = segs.length;
    if (!n) return false;
    if (!line.closed && (idx <= 0 || idx >= n)) return false; // no segment on one side
    const prev = segs[(idx - 1 + n) % n], next = segs[idx % n];
    return prev.tag === 'wall' && next.tag === 'wall' && !!prev.open !== !!next.open;
  }

  // True if vertex `idx` of `line` sits exactly where a 'wall' run meets a
  // 'window' or 'door' run, or where a wall run's own 'open' flag flips — the
  // corners _wallCornerFill patches during solidify. Gates the corner-align
  // controls so they only ever appear where they matter.
  _isWallCornerBoundary(line, idx) {
    if (line.isStair) return false;
    if (this._isOpenBoundary(line, idx)) return true;
    const runs = this._runsForLine(line);
    if (runs.length < 2) return false;
    const boundaries = [];
    for (let i = 1; i < runs.length; i++) boundaries.push([runs[i - 1], runs[i]]);
    if (line.closed) boundaries.push([runs[runs.length - 1], runs[0]]);
    const isBoundary = (ra, rb) =>
      (ra.tag === 'wall' && BlueprintTool.CORNER_BOUNDARY_TAGS.includes(rb.tag)) ||
      (BlueprintTool.CORNER_BOUNDARY_TAGS.includes(ra.tag) && rb.tag === 'wall');
    return boundaries.some(([ra, rb]) => isBoundary(ra, rb) && ra.vertIdxs[ra.vertIdxs.length - 1] === idx);
  }

  // The Edit-mode vertex the corner-align options-bar controls act on, or null if
  // nothing's selected or the selection isn't a wall/window/door boundary corner
  // (a stale selection — e.g. its line got merged away by Join Vertices — is
  // quietly dropped rather than throwing, since `this.lines` no longer contains it).
  getSelectedCornerVertex() {
    if (this.mode !== 'edit' || !this._selectedVertex) return null;
    const { line, idx } = this._selectedVertex;
    if (!this.lines.includes(line) || idx >= line.points.length) return null;
    if (!this._isWallCornerBoundary(line, idx)) return null;
    return { line, idx, align: line.points[idx].cornerAlign || 'normal' };
  }

  // Stores the override directly on the point object (not a side map keyed by
  // index) so it naturally survives Bevel/Cut/Delete/Weld reshuffling the points
  // array — those either keep reusing the same point objects or hand back fresh
  // ones (which simply fall back to 'normal', same as never having set it).
  // Immediately re-solidifies the already-generated layer (if any) so the change
  // is visible right away, instead of requiring a separate trip to Generate.
  setSelectedCornerAlign(mode) {
    const sel = this.getSelectedCornerVertex();
    if (!sel) return;
    const p = sel.line.points[sel.idx];
    if (mode === 'normal') delete p.cornerAlign;
    else p.cornerAlign = mode;
    this._rebuildHelper();
    this.regenerateCommittedLayer();
  }

  // Rebuilds the ALREADY-generated layer's mesh in place from the current draft —
  // the same swap-the-mesh operation Solidify/Generate's own live preview and its
  // Apply button perform, just without needing that panel open. No-ops if this
  // draft hasn't been solidified at least once yet (nothing committed to refresh);
  // the first Generate still goes through the panel as usual.
  regenerateCommittedLayer() {
    if (!this._committedLayerId) return;
    const layer = this._app.layers.getById(this._committedLayerId);
    if (!layer) return;
    const group = this.buildGeometry();
    if (!group) return;
    // This swaps the already-generated layer's live mesh + blueprintData in place —
    // unlike drawing/tagging (draft-only until Generate), nothing else on this path
    // ever pushes an undo snapshot, so corner-align and vertex/edge delete would
    // otherwise be permanent, un-undoable edits.
    pushUndo(this.workflow === 'collision' ? 'Edit Collision' : 'Edit Blueprint');
    const old = layer.mesh;
    if (old) {
      group.position.copy(old.position);
      group.quaternion.copy(old.quaternion);
      group.scale.copy(old.scale);
      this._app.scene.remove(old);
      old.traverse(c => {
        c.geometry?.dispose?.();
        (Array.isArray(c.material) ? c.material : [c.material]).forEach(m => m?.dispose?.());
      });
    }
    layer.mesh = group;
    layer.mesh.visible = this._app.layers.isVisible(layer);
    layer.setOpacity(layer.opacity);
    layer.blueprintData = this._snapshotDraft(); // keep the persisted draft in sync, same as Solidify's Apply
    this._app.scene.add(group);
    this._app.transformCtrl.sync();
    this._app.ui.renderLayers();
    this._app.renderer?.setDirty?.();
  }

  // Deletes the selected VERTEX (Edit mode) by dissolving it out of its line rather
  // than splitting/opening the line the way deleting a whole SEGMENT does: its two
  // neighboring segments merge into one, which inherits the tag/door-data of the
  // segment ARRIVING at this vertex (segments[idx - 1], or the wrap-around entry for
  // a closed loop) — the one leaving it (segments[idx]) is the one actually dropped,
  // since removing the point already collapses the two segments into a single edge
  // spanning past where it used to be. Degenerates to removing the whole line if too
  // few points would survive to stay meaningfully open/closed, same threshold
  // _deleteSegment already uses. Re-solidifies the committed layer immediately, same
  // as setSelectedCornerAlign.
  deleteSelectedVertex() {
    if (!this._selectedVertex) { showToast('Click a vertex first', 'error'); return; }
    const { line, idx } = this._selectedVertex;
    if (!this.lines.includes(line)) { this._selectedVertex = null; return; }

    const n = line.points.length;
    if (n <= 2 || (line.closed && n === 3)) {
      this._removeLine(line);
      this._selectedVertex = null;
      this._rebuildHelper();
      this.regenerateCommittedLayer();
      showToast('Line deleted', 'success', 1200);
      return;
    }

    // The only case where segments[idx] isn't the edge leaving this vertex is the
    // LAST point of an OPEN line — it has no outgoing edge of its own, so the edge
    // arriving at it (the line's final segment, at idx - 1) is dropped instead.
    const dropSegIdx = (!line.closed && idx === n - 1) ? idx - 1 : idx;
    line.points.splice(idx, 1);
    line.segments.splice(dropSegIdx, 1);

    this._selectedVertex = null;
    this._rebuildHelper();
    this.regenerateCommittedLayer();
    showToast('Vertex deleted', 'success', 1200);
  }

  // Deletes the selected EDGE (Edit mode) — unlike vertex deletion, this can rotate
  // a closed loop open, split an open line's middle segment into two, or (for a
  // 2-point line) remove the whole thing; see _deleteSegment for the exact rules.
  // Re-solidifies the committed layer immediately, same as setSelectedCornerAlign.
  deleteSelectedEdge() {
    if (!this._selectedEdge) { showToast('Click an edge first', 'error'); return; }
    const { line, segIdx } = this._selectedEdge;
    if (!this.lines.includes(line)) { this._selectedEdge = null; return; }

    this._deleteSegment(line, segIdx);
    this._selectedEdge = null;
    this._rebuildHelper();
    this.regenerateCommittedLayer();
  }

  // The wall's own edge already reaches the true, fully-mitered corner at a
  // wall/window or wall/door boundary (outerFull/innerFull are built over the
  // whole line and don't care about tags — see _buildBlueprintGeometry). For a
  // window, the fill patch below squares that corner off at FULL wall thickness —
  // not the window's own thinner GLASS_THICKNESS_RATIO — so the outer silhouette
  // reads as a clean 90° wall corner, like a solid corner post the recessed window
  // then starts behind (window generation itself is untouched; this patch is free
  // to reach past its near edge). A door has no thinner sibling geometry to bridge
  // (the doorway is just an open gap), so this patch is only invoked there when the
  // user has explicitly picked a `cornerAlign` override — see the door-only guard
  // in _buildBlueprintGeometry's caller. `otherSegIdx` is the window/door segment
  // touching `sharedVertex` — its normal (single-sided, unmitered, exactly like
  // _offsetChain would use for that same open end) gives the DEFAULT direction
  // this corner post extends along — unless the shared vertex carries an explicit
  // `cornerAlign` override (see getSelectedCornerVertex/setSelectedCornerAlign
  // above), in which case the post instead runs along that fixed world axis.
  // That's useful when the window/door segment itself isn't axis-aligned: the
  // default perpendicular post then comes out at an odd angle, and forcing it onto
  // a cardinal direction reads as a much more "regular" (rectilinear) corner.
  // `lineSign` must be the SAME sign the window/door branch itself applies (see
  // _buildBlueprintGeometry) — a loop drawn clockwise vs. counter-clockwise flips
  // which physical side "outer"/"inner" land on, and this patch has to land on
  // whichever side the window/door's own geometry actually used. That correction
  // only makes sense for the DEFAULT direction, though: perpLeft()'s rotation has
  // a fixed, arbitrary handedness that has to be normalized against the loop's own
  // winding to reliably mean "outward" (exactly why _offsetChain itself applies
  // the same sign to every offset it computes). An explicit axis override has no
  // such ambiguity to correct for — "Align Z" is meant to be an absolute world
  // direction the user chose by eye from the preview ray, so multiplying it by
  // lineSign too would silently flip it to -Z whenever the enclosing loop happens
  // to have been traced the other way — an invisible detail of drawing order the
  // user has no way to see or control, and exactly the "same button, opposite
  // result on a different corner" bug this avoids.
  _wallCornerFill(line, sharedVertex, otherSegIdx, halfL, halfR, outerFull, innerFull, lineSign) {
    const nv = line.points.length;
    const a = line.points[otherSegIdx], b = line.points[(otherSegIdx + 1) % nv];
    const v = line.points[sharedVertex];
    const align = BlueprintTool.CORNER_AXIS_DIRS[v.cornerAlign];
    const sign = align ? 1 : lineSign;
    const n = align || perpLeft(b.x - a.x, b.z - a.z);
    const geos = [];
    if (halfL > 1e-9) {
      const postOuter = { x: v.x + n.x * halfL * sign, z: v.z + n.z * halfL * sign };
      geos.push(this._cornerFillGeometry(v, outerFull[sharedVertex], postOuter));
    }
    if (halfR > 1e-9) {
      const postInner = { x: v.x - n.x * halfR * sign, z: v.z - n.z * halfR * sign };
      geos.push(this._cornerFillGeometry(v, innerFull[sharedVertex], postInner));
    }
    return geos;
  }

  _floorGeometry(line) {
    const shape = new THREE.Shape();
    line.points.forEach((p, i) => i === 0 ? shape.moveTo(p.x, -p.z) : shape.lineTo(p.x, -p.z));
    shape.closePath();
    const geo = new THREE.ShapeGeometry(shape);
    geo.rotateX(-Math.PI / 2);
    return geo;
  }

  // A fully-closed obstacle-only loop is a solid object (column, furniture block, …),
  // not a thin partition — extrude its own raw footprint (no thickness offset; a solid
  // box has no "wall thickness" to apply) as a genuinely closed, capped box from
  // 0→WALL_HEIGHT. Unlike walls/windows this uses no hole, so _extrude's ExtrudeGeometry
  // caps both ends solid instead of leaving the hollow ring/open-top a ribbon would.
  _solidLoopGeometry(line) {
    const shape = new THREE.Shape();
    line.points.forEach((p, i) => i === 0 ? shape.moveTo(p.x, -p.z) : shape.lineTo(p.x, -p.z));
    shape.closePath();
    return this._extrude(shape, WALL_HEIGHT);
  }

  // Thin flat ribbon strip along a polyline (used for both the door leaf and its
  // swing arc) — unmitered per-segment quads are fine here since the strip is only
  // ever a few centimeters wide, so any joint overlap on the arc is imperceptible.
  _polylineStrip(pts, width) {
    const hw = width / 2;
    const positions = [];
    const indices = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i], p1 = pts[i + 1];
      const n = perpLeft(p1.x - p0.x, p1.z - p0.z);
      const base = positions.length / 3;
      positions.push(
        p0.x + n.x*hw, 0.02, p0.z + n.z*hw,
        p1.x + n.x*hw, 0.02, p1.z + n.z*hw,
        p1.x - n.x*hw, 0.02, p1.z - n.z*hw,
        p0.x - n.x*hw, 0.02, p0.z - n.z*hw,
      );
      indices.push(base, base+1, base+2, base, base+2, base+3);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
    geo.setIndex(indices);
    return geo;
  }

  // A CAD-style door symbol, flat on the floor. The door LINE is the gap in the wall —
  // the leaf itself is drawn PERPENDICULAR to that line (a door lies flush in the wall
  // only while closed; the symbol shows it open, swung doorSwing's side into the room),
  // plus a quarter-circle swing arc — made of discrete tangent-oriented squares, not a
  // ribbon — connecting the leaf's open tip back to the opposite jamb. Matches the
  // door_planes_merged_mesh convention already used for bp_lines in the reference file.
  // 'simple' hinges at one jamb (doorHinge picks which); 'double' hinges at both jambs
  // with two half-width leaves swinging the same way.
  _doorGeometry(run, line) {
    const seg0 = line.segments[run.idxs[0]];
    const doorType  = seg0.doorType  || 'simple';
    const doorHinge = seg0.doorHinge || 'start';
    const doorSwing = seg0.doorSwing || 'inside';

    // Inset each jamb by DOOR_WALL_GAP so the door assembly (leaf + swing arc)
    // sits with a small clearance from the wall it's cut into, rather than the
    // leaf/arc's own thickness starting exactly at the jamb and visually touching
    // — or clipping into — the wall's cut face there.
    const rawA = run.points[0], rawB = run.points[run.points.length - 1];
    const rawDx = rawB.x - rawA.x, rawDz = rawB.z - rawA.z;
    const rawWidth = Math.hypot(rawDx, rawDz);
    if (rawWidth < 1e-6) return [];
    const rawDir = { x: rawDx / rawWidth, z: rawDz / rawWidth };
    const a = { x: rawA.x + rawDir.x * DOOR_WALL_GAP, z: rawA.z + rawDir.z * DOOR_WALL_GAP };
    const b = { x: rawB.x - rawDir.x * DOOR_WALL_GAP, z: rawB.z - rawDir.z * DOOR_WALL_GAP };
    const dx = b.x - a.x, dz = b.z - a.z;
    const width = Math.hypot(dx, dz);
    if (width < 1e-6) return []; // gap too narrow once both insets are applied
    const dir = { x: dx / width, z: dz / width }; // along the door line (the gap)
    const side = perpLeft(dx, dz);
    const nrm = doorSwing === 'outside' ? { x: -side.x, z: -side.z } : side;

    const geos = [];
    // hinge: the jamb the door pivots from. dirSign aims the arc back at the OPPOSITE
    // jamb; the leaf itself is always perpendicular to the door line (nrm), not along it.
    const addLeafAndArc = (hinge, dirSign, len) => {
      const leafEnd = { x: hinge.x + nrm.x * len, z: hinge.z + nrm.z * len };
      geos.push(this._polylineStrip([hinge, leafEnd], DOOR_PART_SIZE));
      geos.push(...this._doorCurveSquares(hinge, dir, dirSign, nrm, len));
    };

    if (doorType === 'double') {
      addLeafAndArc(a, 1, width / 2);
      addLeafAndArc(b, -1, width / 2);
    } else if (doorHinge === 'end') {
      addLeafAndArc(b, -1, width);
    } else {
      addLeafAndArc(a, 1, width);
    }
    return geos;
  }

  // Discrete DOOR_PART_SIZE squares tracing the quarter-circle swing arc from the
  // opposite jamb to the leaf's open tip, each oriented to the curve's local tangent,
  // spaced by their own size plus DOOR_CURVE_GAP so they don't sit edge-to-edge.
  // Squares sit at straight-line (chord) distance from one another, not distance
  // travelled along the curve — so the angular step is solved from the chord-length
  // formula, not arcLength/pitch, which would undershoot the gap on tight curves.
  _doorCurveSquares(center, dir, dirSign, nrm, radius) {
    const pitch = DOOR_PART_SIZE + DOOR_CURVE_GAP;
    const maxAngle = Math.PI / 2;
    const angleStep = Math.min(maxAngle, 2 * Math.asin(Math.min(1, pitch / (2 * radius))));
    const steps = Math.max(1, Math.round(maxAngle / angleStep));
    const squares = [];
    for (let i = 0; i <= steps; i++) {
      const t = (i / steps) * (Math.PI / 2);
      const ct = Math.cos(t), st = Math.sin(t);
      const px = center.x + (dir.x * dirSign * ct + nrm.x * st) * radius;
      const pz = center.z + (dir.z * dirSign * ct + nrm.z * st) * radius;
      // Tangent = d/dt of the arc position — the square's orientation follows it.
      const tx = -dir.x * dirSign * st + nrm.x * ct;
      const tz = -dir.z * dirSign * st + nrm.z * ct;
      squares.push(this._squareAlong(px, pz, tx, tz, DOOR_PART_SIZE));
    }
    return squares;
  }

  _squareAlong(cx, cz, tangentX, tangentZ, size) {
    const len = Math.hypot(tangentX, tangentZ) || 1;
    const tx = tangentX / len, tz = tangentZ / len;
    const nx = -tz, nz = tx;
    const h = size / 2;
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array([
      cx - tx*h - nx*h, 0.02, cz - tz*h - nz*h,
      cx + tx*h - nx*h, 0.02, cz + tz*h - nz*h,
      cx + tx*h + nx*h, 0.02, cz + tz*h + nz*h,
      cx - tx*h + nx*h, 0.02, cz - tz*h + nz*h,
    ]);
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    // Winding order matters even without an explicit normal attribute (this geometry
    // is position-only, like the rest of the bp_lines/col_lines bucket — see
    // _stairPerimeterGeometry) — exporters/viewers that derive flat normals from
    // vertex order need these triangles wound so the derived normal faces +Y (up),
    // matching every other flat mesh here (e.g. _polylineStrip's door leaf strip).
    geo.setIndex([0, 2, 1, 0, 3, 2]);
    return geo;
  }

  // Builds a named/colored THREE.Group per the bp_*/col_* naming convention. Which
  // one comes out depends entirely on this.workflow, never on a caller-chosen mode —
  // a Blueprint plan (tagged wall/window/obstacle/door segments) can only ever
  // produce bp_* output, and a Collision plan (floor + holes, walls auto-generated
  // around every loop) can only ever produce col_* output.
  buildGeometry() {
    return this.workflow === 'collision' ? this._buildCollisionGeometry() : this._buildBlueprintGeometry();
  }

  // Thickness is shared by the whole tool. Direction defaults to `this.direction`
  // (the Blueprint workflow's single tool-wide setting) but callers may pass an
  // explicit override — the Collision workflow does this per-line (see
  // _buildCollisionGeometry) so the floor's outer boundary and its holes can offset
  // opposite ways without a tool-wide direction applying to both.
  _thicknessOffsets(direction = this.direction) {
    const halfL = direction === 'center' ? this.thickness / 2 : direction === 'left'  ? this.thickness : 0;
    const halfR = direction === 'center' ? this.thickness / 2 : direction === 'right' ? this.thickness : 0;
    return { halfL, halfR };
  }

  _buildBlueprintGeometry() {
    const byOutput = { walls: [], glasses: [], obstacles: [], floor: [], doors: [] };
    const { halfL, halfR } = this._thicknessOffsets();

    for (const line of this.lines) {
      // Stairs are their own thing entirely — no walls, no floor fill (the area
      // under a stair isn't walkable floor at this level), just the step-division
      // strips — which share the bp_lines marker mesh with doors rather than
      // getting their own bp_stairs output. Handled once here rather than being
      // threaded through every run/tag branch below.
      if (line.isStair) { byOutput.doors.push(...this._stairGeometryForLine(line)); continue; }

      const runs = this._runsForLine(line);

      // A closed line whose every segment is tagged 'obstacle' is a solid object
      // (column, furniture block, …), not a thin partition threading through a room —
      // give it its own solid capped box and skip both the ribbon-wall treatment and
      // the shared room-floor fill (an obstacle's footprint isn't floor).
      const isSolidObstacleLoop = runs.length === 1 && runs[0].tag === 'obstacle' && runs[0].fullLoop;
      if (isSolidObstacleLoop) {
        byOutput.obstacles.push(this._solidLoopGeometry(line));
        continue;
      }

      // Offset the WHOLE line once — every wall/obstacle run then slices this shared
      // chain, so adjacent runs at the SAME thickness meet at identical points with
      // no gap. Windows are deliberately excluded from this: a glass pane is always
      // thinner than the wall it sits in (GLASS_THICKNESS_RATIO), so it could never
      // seam with this chain anyway — it gets its own offset at the reduced
      // thickness below, scoped to just that run's own points.
      const outerFull = this._offsetChain(line.points, halfL, line.closed);
      const innerFull = this._offsetChain(line.points, -halfR, line.closed);
      // Borrowed by window runs below so a glass pane always offsets to the SAME
      // side as the wall it sits in — a partial run has no interior of its own to
      // check winding against (see _windingSign), so it must use its parent line's.
      const lineSign = this._windingSign(line.points, line.closed);

      for (const run of runs) {
        if (run.tag === 'door') { byOutput.doors.push(...this._doorGeometry(run, line)); continue; }
        if (run.tag === 'wall' && run.idxs.some(i => line.segments[i].open)) {
          for (const piece of this._openSplitRun(run, line)) {
            const outer = piece.vertIdxs.map(vi => outerFull[vi]);
            const inner = piece.vertIdxs.map(vi => innerFull[vi]);
            byOutput.walls.push(this._extrude(this._ribbonShape(outer, inner, piece.closed), WALL_HEIGHT));
          }
          continue;
        }
        let shape;
        if (run.tag === 'window') {
          const outerRun = this._offsetChain(run.points, halfL * GLASS_THICKNESS_RATIO, run.fullLoop, lineSign);
          const innerRun = this._offsetChain(run.points, -halfR * GLASS_THICKNESS_RATIO, run.fullLoop, lineSign);
          shape = this._ribbonShape(outerRun, innerRun, run.fullLoop);
        } else {
          shape = this._ribbonShapeForRun(run, outerFull, innerFull);
        }
        const geo = this._extrude(shape, WALL_HEIGHT);
        const bucket = run.tag === 'window' ? 'glasses' : run.tag === 'obstacle' ? 'obstacles' : 'walls';
        byOutput[bucket].push(geo);
      }

      // Close the notch left at every wall/window boundary, and (only when the user
      // has explicitly picked a cornerAlign override there — see _wallCornerFill)
      // square off a wall/door boundary too — walk each pair of consecutive runs
      // (plus the wraparound pair for a closed loop, since _runsForLine only merges
      // same-tag wraparounds, never different-tag ones).
      if (runs.length > 1) {
        const boundaries = [];
        for (let i = 1; i < runs.length; i++) boundaries.push([runs[i - 1], runs[i]]);
        if (line.closed) boundaries.push([runs[runs.length - 1], runs[0]]);
        for (const [runA, runB] of boundaries) {
          const otherTag = runA.tag === 'wall' ? runB.tag : runB.tag === 'wall' ? runA.tag : null;
          if (!BlueprintTool.CORNER_BOUNDARY_TAGS.includes(otherTag)) continue;
          const otherRun = runA.tag === otherTag ? runA : runB;
          const sharedVertex = runA.vertIdxs[runA.vertIdxs.length - 1];
          // A window always needs the patch (its thinner offset always leaves a gap
          // to bridge); a door has nothing to bridge by default — its wall edge is
          // already just the plain mitered cut — so only add geometry there once the
          // user has explicitly overridden the corner to align with a world axis.
          if (otherTag === 'door' && !line.points[sharedVertex].cornerAlign) continue;
          const otherSegIdx = otherRun === runA ? otherRun.idxs[otherRun.idxs.length - 1] : otherRun.idxs[0];
          byOutput.walls.push(...this._wallCornerFill(line, sharedVertex, otherSegIdx, halfL, halfR, outerFull, innerFull, lineSign));
        }
      }

      // Same optional patch at wall<->opening boundaries (see _isOpenBoundary):
      // nothing by default — a clean gap, the whole point of 'open' — but a
      // squared-off post once the user explicitly aligns that vertex to an axis,
      // exactly like the wall/door case above.
      {
        const segCount = line.segments.length;
        const vertIdxs = line.closed
          ? Array.from({ length: segCount }, (_, i) => i)
          : Array.from({ length: Math.max(segCount - 1, 0) }, (_, i) => i + 1);
        for (const vIdx of vertIdxs) {
          if (!this._isOpenBoundary(line, vIdx) || !line.points[vIdx].cornerAlign) continue;
          const prevIdx = (vIdx - 1 + segCount) % segCount;
          const otherSegIdx = line.segments[prevIdx].open ? prevIdx : vIdx % segCount;
          byOutput.walls.push(...this._wallCornerFill(line, vIdx, otherSegIdx, halfL, halfR, outerFull, innerFull, lineSign));
        }
      }

      if (line.closed && line.points.length >= 3) byOutput.floor.push(this._floorGeometry(line));
    }

    const group = new THREE.Group();
    const addMesh = (name, geos, color) => {
      if (!geos.length) return;
      const merged = geos.length > 1 ? mergeGeometries(geos, false) : geos[0];
      if (!merged) return;
      const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }));
      mesh.name = name;
      group.add(mesh);
    };

    addMesh('bp_walls',     byOutput.walls,     TYPE_COLORS.walls);
    addMesh('bp_glasses',   byOutput.glasses,   TYPE_COLORS.glasses);
    addMesh('bp_obstacles', byOutput.obstacles, TYPE_COLORS.obstacles);
    addMesh('bp_floor',     byOutput.floor,     TYPE_COLORS.floor);
    addMesh('bp_lines',     byOutput.doors,     TYPE_COLORS.lines);

    if (!group.children.length) { showToast('Nothing to generate — draw at least one line', 'error'); return null; }
    return group;
  }

  // Collision workflow: there's no tagging — every drawn loop (open or closed) gets
  // a wall ring/ribbon around its own perimeter at the shared thickness, exactly like
  // a Blueprint 'wall' run. Direction is automatic rather than tool-wide, though: the
  // floor's outer boundary (and any open, non-looping wall) always offsets left, while
  // any other closed loop is a hole punched into the floor and offsets right instead —
  // so a hole's wall ring flares the opposite way from the perimeter, matching how a
  // hole reads as "inside-out" relative to the floor around it. The walkable floor
  // itself is a single shape: the largest-area closed loop as the outer boundary,
  // every other closed loop punched out of it as a hole — "the floor and its holes."
  _buildCollisionGeometry() {
    const outerLine = this._collisionOuterLine();
    const wallGeos = [];
    const lineGeos = []; // col_lines — stairs' marker strips (mirrors bp_lines)

    for (const line of this.lines) {
      if (line.points.length < 2) continue;
      // Same as the Blueprint workflow: a stair gets its own step-division strips
      // instead of a wall ring, and never contributes to the floor below.
      if (line.isStair) { lineGeos.push(...this._stairGeometryForLine(line)); continue; }
      const isHole = line.closed && line.points.length >= 3 && line !== outerLine;
      const { halfL, halfR } = this._thicknessOffsets(isHole ? 'right' : 'left');
      const outerFull = this._offsetChain(line.points, halfL, line.closed);
      const innerFull = this._offsetChain(line.points, -halfR, line.closed);
      const run = { fullLoop: line.closed, vertIdxs: line.points.map((_, i) => i) };
      wallGeos.push(this._extrude(this._ribbonShapeForRun(run, outerFull, innerFull), WALL_HEIGHT));
    }

    const floorGeo = this._collisionFloorGeometry();

    const group = new THREE.Group();
    if (wallGeos.length) {
      const merged = wallGeos.length > 1 ? mergeGeometries(wallGeos, false) : wallGeos[0];
      if (merged) {
        const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial({ color: TYPE_COLORS.walls, side: THREE.DoubleSide }));
        mesh.name = 'col_walls';
        group.add(mesh);
      }
    }
    if (floorGeo) {
      const mesh = new THREE.Mesh(floorGeo, new THREE.MeshBasicMaterial({ color: TYPE_COLORS.floor, side: THREE.DoubleSide }));
      mesh.name = 'col_floor';
      group.add(mesh);
    }
    if (lineGeos.length) {
      const merged = lineGeos.length > 1 ? mergeGeometries(lineGeos, false) : lineGeos[0];
      if (merged) {
        const mesh = new THREE.Mesh(merged, new THREE.MeshBasicMaterial({ color: TYPE_COLORS.lines, side: THREE.DoubleSide }));
        mesh.name = 'col_lines';
        group.add(mesh);
      }
    }

    if (!group.children.length) { showToast('Nothing to generate — draw the walkable floor first', 'error'); return null; }
    return group;
  }

  // Identifies which closed loop is the walkable floor's outer boundary — the
  // largest-area closed loop, normalized winding aside (via signed area, so it never
  // matters which direction the user happened to click each one in). Every other
  // closed loop is a hole. Shared by _collisionFloorGeometry (which punches the holes
  // out of the outer shape) and _buildCollisionGeometry (which offsets a hole's wall
  // ring the opposite way from the perimeter) so both always agree on the same
  // designation. Stairs never count as either — they're not floor at this level, and
  // they're excluded even from being considered as a hole (their own step-division
  // strips already represent them). Returns null if there's no closed loop at all.
  _collisionOuterLine() {
    const closed = this.lines.filter(l => l.closed && l.points.length >= 3 && !l.isStair);
    if (!closed.length) return null;
    let outer = closed[0], outerAbsArea = -Infinity;
    for (const l of closed) {
      const a = Math.abs(_shapeArea(l.points));
      if (a > outerAbsArea) { outerAbsArea = a; outer = l; }
    }
    return outer;
  }

  _collisionFloorGeometry() {
    const closed = this.lines.filter(l => l.closed && l.points.length >= 3 && !l.isStair);
    if (!closed.length) return null;
    const outer = this._collisionOuterLine();
    const holes = closed.filter(l => l !== outer);

    const shape = new THREE.Shape();
    const outerPts = _shapeArea(outer.points) < 0 ? outer.points.slice().reverse() : outer.points;
    outerPts.forEach((p, i) => i === 0 ? shape.moveTo(p.x, -p.z) : shape.lineTo(p.x, -p.z));
    shape.closePath();

    for (const h of holes) {
      const pts = _shapeArea(h.points) > 0 ? h.points.slice().reverse() : h.points; // opposite winding to the outer boundary
      const hole = new THREE.Path();
      pts.forEach((p, i) => i === 0 ? hole.moveTo(p.x, -p.z) : hole.lineTo(p.x, -p.z));
      hole.closePath();
      shape.holes.push(hole);
    }

    const geo = new THREE.ShapeGeometry(shape);
    geo.rotateX(-Math.PI / 2);
    return geo;
  }
}

// Shoelace formula in shape space (x, -z) — matches the (x,-z) convention every
// other shape builder in this file already uses (_floorGeometry, _ribbonShapeForRun,
// _collisionFloorGeometry, …).
function _shapeArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    s += a.x * -b.z - b.x * -a.z;
  }
  return s / 2;
}

// Shortest distance from point `p` to segment a-b, all in the XZ plane.
function _pointSegDist2D(p, a, b) {
  const abx = b.x - a.x, abz = b.z - a.z;
  const apx = p.x - a.x, apz = p.z - a.z;
  const abLen2 = abx * abx + abz * abz;
  const t = abLen2 > 1e-12 ? Math.max(0, Math.min(1, (apx * abx + apz * abz) / abLen2)) : 0;
  const cx = a.x + abx * t, cz = a.z + abz * t;
  return Math.hypot(p.x - cx, p.z - cz);
}

// Like _pointSegDist2D, but also returns the clamped parametric position (0..1)
// of the closest point along a-b — used to place a cut exactly under the cursor.
function _pointSegProject2D(p, a, b) {
  const abx = b.x - a.x, abz = b.z - a.z;
  const apx = p.x - a.x, apz = p.z - a.z;
  const abLen2 = abx * abx + abz * abz;
  const t = abLen2 > 1e-12 ? Math.max(0, Math.min(1, (apx * abx + apz * abz) / abLen2)) : 0;
  const cx = a.x + abx * t, cz = a.z + abz * t;
  return { dist: Math.hypot(p.x - cx, p.z - cz), t };
}
