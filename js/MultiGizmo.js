import * as THREE from 'three';

const axes = ['x', 'y', 'z'];
const colors = ['#ff6866', '#66dc84', '#579fff'];
const labels = { translate: 'Move', rotate: 'Rotate', scale: 'Scale' };
const degrees = 180 / Math.PI;
const snap = x => Math.round(x * 1000) / 1000;
const unit = i => new THREE.Vector3().setComponent(i, 1);

// The SVG stays a constant size in CSS pixels. Only the handles receive
// pointer events, leaving empty space to the camera or the current tool.
export class MultiGizmo {
  constructor(app) {
    this.app = app;
    this.mode = 'all';
    this.space = 'world';
    this.dragging = false;
    this.object = null;
    this.layoutKey = null;
    this.svg = document.getElementById('multi-gizmo');
    const handle = (mode, axis, shape, title) =>
      `<g data-mode="${mode}" data-axis="${axis}" style="color:${colors[axes.indexOf(axis)] || '#f7f9ff'}">
        <title>${title} · Shift for fine adjustment · Esc to cancel</title>${shape}</g>`;
    this.svg.innerHTML = [
      ...axes.map(a => handle('rotate', a,
        '<ellipse class="hit ring" /><ellipse class="outline" /><ellipse class="stroke" />', 'Rotate ' + a.toUpperCase())),
      ...axes.map(a => handle('translate', a,
        `<path class="hit" d="M22 0H93"/><path class="outline" d="M12 0H89"/>
          <path class="stroke" d="M12 0H89"/><path class="tip" d="M100 0L84 -6V6Z"/>
          <text x="111" y="0">${a.toUpperCase()}</text>`, 'Move ' + a.toUpperCase())),
      ...axes.map(a => handle('scale', a,
        '<circle class="target" r="10"/><rect class="tip" x="-5.5" y="-5.5" width="11" height="11" rx="1.5"/>',
        'Scale local ' + a.toUpperCase())),
      handle('translate', 'view', '<circle class="tip" r="7"/>', 'Move in view plane'),
      handle('scale', 'uniform', '<circle class="target" r="10"/><path class="tip" d="M0 -8L8 0L0 8L-8 0Z"/>', 'Scale uniformly'),
    ].join('');
    this.svg.classList.add('hidden');
    this.handles = [...this.svg.children];
    this.readout = document.getElementById('gizmo-readout');
    this.svg.addEventListener('pointerdown', e => this.pointerDown(e));
    this.svg.addEventListener('pointermove', e => this.pointerMove(e));
    this.svg.addEventListener('pointerup', e => {
      if (e.pointerId === this.pointer?.id) this.end();
    });
    for (const event of ['pointercancel', 'lostpointercapture']) {
      this.svg.addEventListener(event, e => {
        if (e.pointerId === this.pointer?.id) this.end(true);
      });
    }
    window.addEventListener('blur', () => { this.end(true); });
  }

  setMode(mode) {
    this.mode = mode;
    for (const h of this.handles) h.classList.toggle('muted', mode !== 'all' && h.dataset.mode !== mode);
  }

  setSpace(space) {
    this.space = space;
    this.layoutKey = null;
  }

  detach() {
    this.end(true);
    this.object = null;
    this.layoutKey = null;
    if (this.readout) this.readout.hidden = true;
    this.svg.classList.add('hidden');
  }

  sync() {
    const { layers, tools, pivotHelper, undo } = this.app;
    const active = layers.getActive();
    if (
      tools.tool !== 'transform' ||
      !active?.mesh ||
      !layers.isVisible(active) ||
      layers.isLocked(active) ||
      undo._busy
    ) {
      if (this.object || !this.svg.classList.contains('hidden')) this.detach();
      return;
    }
    if (!this.dragging) {
      if (active.pivot) pivotHelper.position.fromArray(active.pivot);
      else pivotHelper.position.copy(active.mesh.position);
      this.object = pivotHelper;
    }
    // Pivot picking / active drags on canvas must still work under the handles.
    const passive = tools._pickingPivot || tools._painting || tools._selecting;
    this.svg.classList.toggle('passive', passive && !this.dragging);
    this.layout(active);
  }

  layout(active) {
    const { camera, orthoCamera, isOrtho, canvas } = this.app;
    const cam = isOrtho ? orthoCamera : camera;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const p = this.object.position.clone().project(cam);
    const offscreen = !Number.isFinite(p.x) || !Number.isFinite(p.y) || p.z < -1 || p.z > 1;
    this.svg.classList.toggle('hidden', offscreen);
    if (offscreen) return;

    const x = (1 + p.x) * w / 2, y = (1 - p.y) * h / 2;
    const key = [x, y, w, h, ...cam.quaternion, ...active.mesh.quaternion, this.space].join(',');
    if (key === this.layoutKey) return;
    this.layoutKey = key;
    this.svg.style.transform = `translate(${x}px,${y}px)`;
    this.readout.style.transform = `translate(${x+16}px,${y+28}px)`;
    const inverse = cam.quaternion.clone().invert();
    const local = active.mesh.quaternion;
    const project = (i, useLocal) => {
      const v = unit(i);
      if (useLocal) v.applyQuaternion(local);
      v.applyQuaternion(inverse);
      // A head-on axis has no projected length. Give it a diagonal depth
      // handle so it is still reachable in orthographic and straight-on views.
      const angle = Math.hypot(v.x, v.y) < 0.075 ? 135 : Math.atan2(-v.y, v.x) * degrees;
      return { angle, facing: v.z };
    };
    for (let i = 0; i < 3; i++) {
      const { angle, facing } = project(i, this.space === 'local');
      const ring = this.handles[i];
      ring.setAttribute('transform', `rotate(${angle})`);
      for (const el of ring.querySelectorAll('ellipse')) {
        el.setAttribute('rx', Math.max(0.23, Math.abs(facing)) * 66);
        el.setAttribute('ry', 66);
      }
      const arrow = this.handles[3 + i];
      arrow.setAttribute('transform', `rotate(${angle})`);
      arrow.querySelector('text').setAttribute('transform', `rotate(${-angle} 111 0)`);
      arrow.dataset.angle = angle;
      const scale = this.handles[6 + i];
      const localAngle = project(i, true).angle;
      scale.setAttribute('transform', `rotate(${localAngle}) translate(42 0) rotate(${-localAngle})`);
      scale.dataset.angle = localAngle;
    }
    this.handles[10].setAttribute('transform', 'translate(18 18)');
  }

  begin(mode, axis) {
    const { layers, orbit, undo, pivotHelper } = this.app;
    if (this.dragging || undo._busy || !this.object) return false;
    const targets = layers.getSelectedLayers();
    if (!targets.length || !targets.includes(layers.getActive())) return false;
    const basis = layers.getActive().mesh.quaternion.clone();
    const direction = axes.includes(axis) ? unit(axes.indexOf(axis)) : null;
    if (direction && (mode === 'scale' || this.space === 'local')) direction.applyQuaternion(basis);
    this.gesture = {
      mode, axis, basis, direction, center: pivotHelper.position.clone(),
      orbitEnabled: orbit.enabled, before: undo._capture('transform'),
      entries: targets.map(layer => ({
        layer, pos: layer.mesh.position.clone(), rotation: layer.mesh.quaternion.clone(),
        scale: layer.mesh.scale.clone(), pivot: layer.pivot ? new THREE.Vector3(...layer.pivot) : null,
      })),
    };
    this.dragging = true;
    orbit.enabled = false;
    return true;
  }

  // Always derive the preview from the start state. This avoids cumulative
  // floating point drift and keeps one history entry per completed gesture.
  apply(value) {
    const g = this.gesture;
    const { pivotHelper, individualPivots } = this.app;
    const rotation = new THREE.Quaternion();
    const scale = new THREE.Vector3(1, 1, 1);
    if (g.mode === 'rotate') rotation.setFromAxisAngle(g.direction, value);
    if (g.mode === 'scale') {
      if (g.axis === 'uniform') scale.setScalar(value);
      else scale[g.axis] = value;
    }
    if (g.mode === 'translate') pivotHelper.position.copy(g.center).add(value);
    for (const { layer, pos, rotation: initial, scale: size, pivot } of g.entries) {
      const mesh = layer.mesh;
      const center = individualPivots ? (pivot || pos) : g.center;
      const transform = point => {
        if (g.mode === 'translate') return point.add(value);
        point.sub(center);
        if (g.mode === 'rotate') point.applyQuaternion(rotation);
        else {
          const basis = individualPivots ? initial : g.basis;
          point.applyQuaternion(basis.clone().invert()).multiply(scale).applyQuaternion(basis);
        }
        return point.add(center);
      };
      transform(mesh.position.copy(pos));
      mesh.quaternion.copy(initial).premultiply(rotation);
      mesh.scale.copy(size).multiply(scale);
      if (pivot) layer.pivot = transform(pivot.clone()).toArray();
      mesh.updateMatrixWorld(true);
    }
    this.app.ui.syncTransformFields();
    this.app.renderer.setDirty();
  }

  end(cancel = false) {
    if (!this.dragging || !this.gesture) return;
    const { mode, before, entries, orbitEnabled } = this.gesture;
    const changed = entries.some(({ layer, pos, rotation, scale }) =>
      layer.mesh && (pos.distanceToSquared(layer.mesh.position) > 1e-18 ||
        scale.distanceToSquared(layer.mesh.scale) > 1e-18 ||
        1 - Math.abs(rotation.dot(layer.mesh.quaternion)) > 1e-12));
    if (cancel || !changed) {
      for (const { layer, pos, rotation, scale, pivot } of entries) {
        if (!layer.mesh) continue;
        layer.mesh.position.copy(pos);
        layer.mesh.quaternion.copy(rotation);
        layer.mesh.scale.copy(scale);
        layer.mesh.updateMatrixWorld(true);
        layer.pivot = pivot?.toArray() ?? null;
      }
    } else {
      this.app.undo.pushSnapshot(labels[mode], before, 'transform');
    }
    const pointer = this.pointer;
    this.gesture = this.pointer = null;
    this.dragging = false;
    this.app.orbit.enabled = orbitEnabled;
    if (pointer && this.svg.hasPointerCapture(pointer.id)) this.svg.releasePointerCapture(pointer.id);
    this.svg.querySelector('.grabbed')?.classList.remove('grabbed');
    this.readout.hidden = true;
    this.app.ui.syncTransformFields();
    this.app.renderer.setDirty();
  }

  pointerDown(e) {
    if (this.app.tools?.tool !== 'transform') return;
    const handle = e.target.closest('[data-mode]');
    if (e.button !== 0 || !handle || !this.begin(handle.dataset.mode, handle.dataset.axis)) return;
    e.preventDefault();
    this.svg.setPointerCapture(e.pointerId);
    handle.classList.add('grabbed');
    const { canvas, camera, orthoCamera, isOrtho } = this.app;
    const cam = isOrtho ? orthoCamera : camera;
    const c = this.gesture.center.clone().applyMatrix4(cam.matrixWorldInverse);
    const units = isOrtho ? (cam.top - cam.bottom) / cam.zoom :
      2 * Math.abs(c.z) * Math.tan(cam.getEffectiveFOV() / degrees / 2);
    const rect = this.svg.getBoundingClientRect();
    const angle = (Number(handle.dataset.angle) || 0) / degrees;
    this.pointer = {
      id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, dy: 0,
      ux: Math.cos(angle), uy: Math.sin(angle), units: units / canvas.clientHeight,
      cx: rect.x, cy: rect.y, view: cam.quaternion.clone(), angle: 0,
    };
  }

  pointerMove(e) {
    const p = this.pointer;
    if (!p || e.pointerId !== p.id) return;
    const { mode, direction, axis } = this.gesture;
    const fine = e.shiftKey ? 0.1 : 1;
    p.dx += (e.clientX - p.x) * fine;
    p.dy += (e.clientY - p.y) * fine;
    const along = p.dx * p.ux + p.dy * p.uy;
    let value, text;
    if (mode === 'translate') {
      const distance = snap(along * p.units);
      value = direction ? direction.clone().multiplyScalar(distance) :
        new THREE.Vector3(snap(p.dx * p.units), snap(-p.dy * p.units), 0).applyQuaternion(p.view);
      text = (direction ? distance : value.length()).toFixed(3) + ' m';
    } else if (mode === 'scale') {
      const amount = axis === 'uniform' ? p.dx - p.dy : along;
      value = Math.max(0.001, snap(2 ** (amount / 90)));
      text = '×' + value.toFixed(3);
    } else {
      const facing = direction.clone().applyQuaternion(p.view.clone().invert()).z;
      const ax = p.x - p.cx, ay = p.y - p.cy, bx = e.clientX - p.cx, by = e.clientY - p.cy;
      p.angle += Math.atan2(ay * bx - ax * by, ax * bx + ay * by) * fine * (facing < 0 ? -1 : 1);
      value = p.angle;
      text = (value * degrees).toFixed(1) + '°';
    }
    p.x = e.clientX; p.y = e.clientY;
    this.apply(value);
    this.readout.hidden = false;
    this.readout.textContent = labels[mode] + ' ' + axis.toUpperCase() + '  ' + text;
  }
}
