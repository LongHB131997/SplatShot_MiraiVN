import { invalidateIndex, indexFor } from './SpatialIndex.js';
import { ColorUpdates } from './ColorUpdates.js';
import * as pc from 'playcanvas';

// One WebGL2 framebuffer. The existing editor draws opaque references first,
// PlayCanvas draws globally sorted Gaussians, then the editor draws helpers.
// Keeping the depth buffer also preserves occlusion by reference geometry.
export class PlayCanvasViewer {
  constructor(canvas, editorRenderer) {
    this.editorRenderer = editorRenderer;
    this.engine = new pc.Application(canvas, {
      graphicsDeviceOptions: {
        gl: editorRenderer.getContext(),
        antialias: false, // the shared canvas already owns MSAA
        preserveDrawingBuffer: true,
      },
    });
    this.device = this.engine.graphicsDevice;
    this.colorUpdates = new ColorUpdates(this.device.gl);
    this.device.on('devicerestored', () => { this.colorUpdates = new ColorUpdates(this.device.gl); });
    this.engine.setCanvasResolution(pc.RESOLUTION_FIXED, canvas.width, canvas.height);
    this.camera = new pc.Entity('Viewport', this.engine);
    this.camera.addComponent('camera', {
      clearColorBuffer: false, clearDepthBuffer: false, clearStencilBuffer: false,
      toneMapping: pc.TONEMAP_NONE,
    });
    this.engine.root.addChild(this.camera);
    this.engine.scene.on('gsplat:sorted', () => this.setDirty());
    this.engine.systems.gsplat.on('frame:request', () => this.setDirty());
    this.engine.systems.gsplat.on('frame:ready', (_camera, _layer, ready) => {
      if (!ready) {
        this.setDirty();
        return;
      }
      for (const { entity } of this.layers.values()) {
        if (entity.enabled && entity.gsplat.workBufferUpdate === pc.WORKBUFFER_UPDATE_ALWAYS) {
          entity.gsplat.workBufferUpdate = pc.WORKBUFFER_UPDATE_AUTO;
        }
      }
    });
    this.format = pc.GSplatFormat.createDefaultFormat(this.device);
    this.layers = new Map();
    this.setDirty();
    editorRenderer.resetState();
  }

  resize(width, height) {
    this.device.setResolution(width, height);
    this.setDirty();
  }

  setDirty() {
    this.dirty = true;
  }

  remove(layer) {
    const item = this.layers.get(layer);
    if (!item) return;
    this.layers.delete(layer);
    item.entity.destroy();
    item.resource.destroy();
    this.setDirty();
  }

  upload(layer, colors, colorsOnly = false) {
    // Texture.unlock() uploads immediately on WebGL, including between frames.
    // A previous helper pass may have changed the active texture and bindings.
    this.editorRenderer.resetState();
    this.device.initializeRenderState();
    this.device.initializeContextCaches();
    try {
      this.updateResource(layer, colors, colorsOnly);
    } finally {
      this.editorRenderer.resetState();
    }
  }

  updateResource(layer, colors, colorsOnly) {
    const data = layer.data;
    const n = data.numSplats;
    let item = this.layers.get(layer);
    if (!item || item.resource.numSplats !== n) {
      const resource = new pc.GSplatContainer(this.device, n, this.format);
      const entity = new pc.Entity(layer.id, this.engine);
      try {
        this.writeGeometry(resource, data);
        this.writeColors(resource, data, colors);
        resource.update(n);
        entity.addComponent('gsplat', { resource });
        entity.gsplat.setWorkBufferModifier({ glsl: `
          uniform float layerOpacity;
          void modifySplatCenter(inout vec3 center) {}
          void modifySplatRotationScale(vec3 originalCenter, vec3 center, inout vec4 rotation, inout vec3 scale) {}
          void modifySplatColor(vec3 center, inout vec4 color) { color.a *= layerOpacity; }
        ` });
        this.engine.root.addChild(entity);
      } catch (error) {
        entity.destroy();
        resource.destroy();
        throw error;
      }
      this.remove(layer);
      item = { entity, resource, opacity: null };
      this.layers.set(layer, item);
      if (n >= 100000 && window.requestIdleCallback) {
        window.requestIdleCallback(() => {
          if (this.layers.get(layer) === item && layer.data === data) indexFor(data);
        });
      }
    } else {
      const centersChanged = !colorsOnly && this.writeGeometry(item.resource, data);
      if (centersChanged) invalidateIndex(data.positions);
      this.writeColors(item.resource, data, colors, colorsOnly instanceof Uint32Array ? colorsOnly : null);
      item.resource.update(n, centersChanged);
      // An in-flight sort can reuse the previous work-buffer allocation and
      // consume a single dirty flag before the replacement data gets copied.
      // Keep refreshing the edited placement through the first ready frame.
      item.entity.gsplat.workBufferUpdate = pc.WORKBUFFER_UPDATE_ALWAYS;
    }
    this.setDirty();
  }

  writeColors(resource, data, colors, indices = null) {
    const { numSplats, opacities } = data;
    const tex = resource.getTexture('dataColor');
    // Keep the CPU mirror current for subsequent edits and context restoration.
    const rgba = indices ? tex.getSource() : tex.lock();
    const compact = indices && colors !== data.colors;
    const half = pc.FloatPacking.float2Half;
    const count = indices ? indices.length : numSplats;
    for (let j = 0; j < count; j++) {
      const i = indices ? indices[j] : j;
      const k = 3 * (compact ? j : i);
      rgba[4*i]   = half(colors[k]);
      rgba[4*i+1] = half(colors[k+1]);
      rgba[4*i+2] = half(colors[k+2]);
      rgba[4*i+3] = half(opacities[i]);
    }
    if (!indices) tex.unlock();
    else if (!this.colorUpdates.write(tex,rgba,indices)) tex.upload();
  }

  writeGeometry(resource, { numSplats, positions, rotations, scales }) {
    const centerTex = resource.getTexture('dataCenter');
    const scaleTex = resource.getTexture('dataScale');
    const rotationTex = resource.getTexture('dataRotation');
    const xyz = centerTex.lock(), size = scaleTex.lock(), quat = rotationTex.lock();
    const centers = resource.centers;
    let changed = false;
    const half = pc.FloatPacking.float2Half;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < numSplats; i++) {
      const j = 3*i, k = 4*i;
      const x = positions[j], y = positions[j+1], z = positions[j+2];
      changed ||= centers[j] !== x || centers[j+1] !== y || centers[j+2] !== z;
      xyz[k] = x; xyz[k+1] = y; xyz[k+2] = z;
      size[k] = half(scales[j]); size[k+1] = half(scales[j+1]); size[k+2] = half(scales[j+2]);
      // Both the editor and GSplatFormat use w,x,y,z.
      for (let a = k; a < k+4; a++) quat[a] = half(rotations[a]);
      const r = 3 * Math.max(scales[j], scales[j+1], scales[j+2]);
      minX = Math.min(minX, x-r); minY = Math.min(minY, y-r); minZ = Math.min(minZ, z-r);
      maxX = Math.max(maxX, x+r); maxY = Math.max(maxY, y+r); maxZ = Math.max(maxZ, z+r);
    }
    centerTex.unlock();
    rotationTex.unlock();
    scaleTex.unlock();
    if (changed) centers.set(positions);
    resource.aabb.setMinMax(new pc.Vec3(minX, minY, minZ), new pc.Vec3(maxX, maxY, maxZ));
    return changed;
  }

  render(camera, hideSplats) {
    if (!this.layers.size && !this.dirty) return;
    const cam = this.camera.camera;
    const ortho = camera.isOrthographicCamera;
    cam.projection = ortho ? pc.PROJECTION_ORTHOGRAPHIC : pc.PROJECTION_PERSPECTIVE;
    if (ortho) cam.orthoHeight = (camera.top - camera.bottom) / (2 * camera.zoom);
    else cam.fov = camera.getEffectiveFOV();
    cam.nearClip = camera.near;
    cam.farClip = camera.far;
    this.camera.setPosition(...camera.position);
    this.camera.setRotation(...camera.quaternion);

    for (const [layer, item] of this.layers) {
      const { entity } = item;
      const mesh = layer.mesh;
      entity.enabled = !!mesh?.visible && !hideSplats && layer.opacity > 0;
      if (!entity.enabled) continue;
      if (item.opacity !== layer.opacity) {
        item.opacity = layer.opacity;
        entity.gsplat.setParameter('layerOpacity', layer.opacity);
      }
      const p = mesh.position, q = mesh.quaternion, s = mesh.scale;
      if (!entity.getLocalPosition().equals(p)) entity.setLocalPosition(p.x, p.y, p.z);
      if (!entity.getLocalRotation().equals(q)) entity.setLocalRotation(q.x, q.y, q.z, q.w);
      if (!entity.getLocalScale().equals(s)) entity.setLocalScale(s.x, s.y, s.z);
    }

    // Invalidate each renderer's state cache at the boundary. Never clear the
    // framebuffer here. The camera and tools share the same projection/depth.
    this.editorRenderer.resetState();
    this.device.initializeRenderState();
    this.device.initializeContextCaches();
    try {
      this.dirty = false;
      this.engine.update(0);
      // The editor owns requestAnimationFrame. Mirror the engine's frame
      // events so the GSplat system advances its placement and sorting state.
      this.engine.fire('framerender');
      this.engine.render();
      this.engine.fire('frameend');
    } finally {
      this.editorRenderer.resetState();
    }
  }
}
