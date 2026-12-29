// Standalone RAD v1 files. Keep only the leaves of a level-of-detail tree,
// so editing, selection and exports never include duplicate parent splats.
import { inflateSync } from 'fflate';
import { DataUtils } from 'three';

function readHeader(bytes, offset, magic) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset);
  if (view.getUint32(0, true) !== magic) throw new Error('Invalid RAD header');
  const end = offset + 8 + view.getUint32(4, true);
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(offset + 8, end)));
  if (meta.version !== 1) throw new Error('Unsupported RAD version');
  return [meta, Math.ceil(end / 8) * 8];
}

function property(bytes, start, chunk, key, dims) {
  const p = chunk.properties.find(p => p.property === key);
  if (!p) throw new Error('Missing RAD ' + key);
  let raw = bytes.subarray(start + p.offset, start + p.offset + p.bytes);
  const n = chunk.count, length = n * dims;
  const type = p.encoding;
  const width = { f32:4, f32_lebytes:4, f16:2, f16_lebytes:2, ln_f16:2, u16:2,
    r8:1, r8_delta:1, ln_0r8:1, oct88r8:1 }[type];
  if (!width || (p.compression && p.compression !== 'gz')) throw new Error('Unsupported RAD encoding ' + type);
  if (p.compression) raw = inflateSync(raw, { out: new Uint8Array(length * width) });
  if (raw.length !== length * width) throw new Error('Invalid RAD ' + key + ' length');
  if (type === 'oct88r8') return raw;

  if (type.endsWith('_lebytes')) {
    const interleaved = new Uint8Array(raw.length);
    for (let b = 0; b < width; b++) {
      for (let i = 0; i < length; i++) interleaved[i * width + b] = raw[b * length + i];
    }
    raw = interleaved;
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const values = new Float32Array(length);
  for (let d = 0; d < dims; d++) {
    let previous = 0;
    for (let i = 0; i < n; i++) {
      const j = d * n + i;
      let v;
      if (width === 4) v = view.getFloat32(j*4, true);
      else if (width === 2) {
        v = view.getUint16(j*2, true);
        if (type !== 'u16') v = DataUtils.fromHalfFloat(v);
        if (type === 'ln_f16') v = Math.exp(v);
      } else {
        const value = type === 'r8_delta' ? previous = (previous + raw[j]) & 255 : raw[j];
        v = p.min + value / 255 * (p.max - p.min);
        if (type === 'ln_0r8') v = value ? Math.exp(v) : 0;
      }
      values[i*dims+d] = v;
    }
  }
  return values;
}

function readRotation(out, offset, rotations, j) {
  let x = rotations[j], y = rotations[j+1], z = rotations[j+2], w;
  if (rotations instanceof Uint8Array) {
    const angle = z * Math.PI / 510;
    x = x / 127.5 - 1;
    y = y / 127.5 - 1;
    z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) {
      const oldX = x;
      x = (1 - Math.abs(y)) * (oldX < 0 ? -1 : 1);
      y = (1 - Math.abs(oldX)) * (y < 0 ? -1 : 1);
    }
    const s = Math.sin(angle) / Math.hypot(x, y, z);
    x *= s; y *= s; z *= s; w = Math.cos(angle);
  } else w = Math.sqrt(Math.max(0, 1 - x*x - y*y - z*z));
  out[offset] = w; out[offset+1] = x; out[offset+2] = y; out[offset+3] = z;
}

export function decodeRAD(bytes, allocate) {
  const [meta, base] = readHeader(bytes, 0, 0x30444152);
  if (meta.type !== 'gsplat') throw new Error('Expected a Gaussian RAD file');
  let count = 0;
  const chunks = meta.chunks.map(range => {
    if (range.filename) throw new Error('External RAD chunks require a self-contained export.');
    const [chunk, offset] = readHeader(bytes, base + range.offset, 0x43444152);
    const start = offset + 8;
    if (start + chunk.payloadBytes > bytes.length || !Number.isSafeInteger(chunk.count) ||
        chunk.count < 0 || chunk.count > meta.count) throw new Error('Invalid RAD chunk');
    const children = chunk.lodTree ? property(bytes, start, chunk, 'child_count', 1) : null;
    count += children ? children.reduce((n, c) => n + (c === 0), 0) : chunk.count;
    return { start, chunk, children };
  });
  const result = allocate(count);
  let index = 0;
  for (const { start, chunk, children } of chunks) {
    const centers = property(bytes, start, chunk, 'center', 3);
    const rgb = property(bytes, start, chunk, 'rgb', 3);
    const alpha = property(bytes, start, chunk, 'alpha', 1);
    const scales = property(bytes, start, chunk, 'scales', 3);
    const rotations = property(bytes, start, chunk, 'orientation', 3);
    for (let i = 0; i < chunk.count; i++) {
      if (children?.[i]) continue;
      for (let d = 0; d < 3; d++) {
        result.positions[index*3+d] = centers[i*3+d];
        result.colors[index*3+d] = rgb[i*3+d];
        result.scales[index*3+d] = scales[i*3+d];
      }
      result.opacities[index] = Math.min(1, alpha[i]);
      readRotation(result.rotations, index*4, rotations, i*3);
      index++;
    }
  }
  return result;
}
