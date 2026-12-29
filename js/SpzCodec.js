// SPZ stores positions in signed fixed point, colors as quantized DC, and
// orientation as xyzw. Convert file axes only at the two I/O boundaries.
import { DataUtils } from 'three';

const MAGIC = 0x5053474e;
const DC_RANGE = 0.28209479177387814 / 0.15;
const byte = x => Math.max(0, Math.min(255, Math.round(x)));
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

async function gzipStream(bytes, compress) {
  const codec = compress ? new CompressionStream('gzip') : new DecompressionStream('gzip');
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(codec)).arrayBuffer());
}

async function streams(bytes, version, n) {
  const sizes = [n * (version === 1 ? 6 : 9), n, n * 3, n * 3, n * (version < 3 ? 3 : 4)];
  let offset = 16;
  if (version < 4) {
    return sizes.map(size => {
      const field = bytes.subarray(offset, offset += size);
      if (field.length !== size) throw new Error('Truncated SPZ data');
      return field;
    });
  }

  const dv = view(bytes);
  const toc = dv.getUint32(16, true);
  offset = toc + 16 * bytes[15];
  if (toc < 32 || bytes[15] < 5 || offset > bytes.length) throw new Error('Invalid SPZ directory');
  const { decompress } = await import('fzstd');
  return sizes.map((size, i) => {
    const length = Number(dv.getBigUint64(toc + 16*i, true));
    if (Number(dv.getBigUint64(toc + 16*i + 8, true)) !== size || offset + length > bytes.length) {
      throw new Error('Invalid SPZ stream size');
    }
    const field = decompress(bytes.subarray(offset, offset += length));
    if (field.length !== size) throw new Error('Truncated SPZ stream');
    return field;
  });
}

export async function decodeSPZ(bytes, allocate) {
  if (bytes[0] === 31 && bytes[1] === 139) bytes = await gzipStream(bytes, false);
  const dv = view(bytes);
  if (bytes.length < 16 || dv.getUint32(0, true) !== MAGIC) throw new Error('Invalid SPZ header');
  const version = dv.getUint32(4, true), n = dv.getUint32(8, true);
  if (version < 1 || version > 4 || !n || bytes[13] > 24) throw new Error('Invalid or unsupported SPZ version or count');
  const [pos, alpha, rgb, scales, rotations] = await streams(bytes, version, n);
  const data = allocate(n);
  const frac = 2 ** -bytes[13];
  const xyz = view(pos), rot = view(rotations);
  for (let j = 0; j < n * 3; j++) {
    const k = j * 3;
    const value = version === 1 ? DataUtils.fromHalfFloat(xyz.getUint16(2*j, true)) :
      ((pos[k] << 8 | pos[k+1] << 16 | pos[k+2] << 24) >> 8) * frac;
    data.positions[j] = j % 3 ? -value : value;
    data.colors[j] = Math.max(0, Math.min(1, (rgb[j] / 255 - 0.5) * DC_RANGE + 0.5));
    data.scales[j] = Math.exp(scales[j] / 16 - 10);
  }
  const q = new Float64Array(4);
  for (let i = 0; i < n; i++) {
    data.opacities[i] = alpha[i] / 255;
    let bits = version >= 3 ? rot.getUint32(i*4, true) : 0;
    const largest = version >= 3 ? bits >>> 30 : 3;
    let sum = 0;
    for (let a = 3; a >= 0; a--) {
      if (a === largest) continue;
      const x = version >= 3 ? (bits & 511) * (bits & 512 ? -1 : 1) * (Math.SQRT1_2 / 511)
                             : rotations[i*3+a] / 127.5 - 1;
      q[a] = x;
      sum += x*x;
      bits >>>= 10;
    }
    q[largest] = Math.sqrt(Math.max(0, 1 - sum));
    const norm = sum > 1 ? 1/Math.sqrt(sum) : 1;
    data.rotations[4*i] = q[3] * norm;
    data.rotations[4*i+1] = q[0] * norm;
    data.rotations[4*i+2] = -q[1] * norm;
    data.rotations[4*i+3] = -q[2] * norm;
  }
  return data;
}

// Export the same widely supported v3, degree-zero layout as existing projects.
export class SpzWriter {
  constructor(count) {
    this.bytes = new Uint8Array(16 + count * 20);
    this.dv = view(this.bytes);
    this.dv.setUint32(0, MAGIC, true);
    this.dv.setUint32(4, 3, true);
    this.dv.setUint32(8, count, true);
    this.bytes[13] = 12;
    this.bytes[14] = 1;
    this.count = count;
    this.q = new Float64Array(4);
  }

  setCenter(i, x, y, z) {
    let offset = 16 + 9*i;
    for (const value of [x, y, z]) {
      const fixed = Math.round(value * 4096);
      if (!Number.isFinite(fixed) || fixed < -8388608 || fixed > 8388607) {
        throw new Error('SPZ position outside ±2048. Recenter the layer or export PLY.');
      }
      this.bytes[offset++] = fixed;
      this.bytes[offset++] = fixed >> 8;
      this.bytes[offset++] = fixed >> 16;
    }
  }

  setAlpha(i, value) { this.bytes[16 + 9*this.count + i] = byte(value * 255); }

  setRgb(i, r, g, b) {
    let offset = 16 + 10*this.count + i*3;
    for (const c of [r,g,b]) this.bytes[offset++] = byte(((c - 0.5) / DC_RANGE + 0.5) * 255);
  }

  setScale(i, x, y, z) {
    let offset = 16 + 13*this.count + i*3;
    for (const s of [x,y,z]) this.bytes[offset++] = byte((Math.log(Math.max(s, 1e-8)) + 10) * 16);
  }

  setQuat(i, x, y, z, w) {
    const q = this.q;
    q[0] = x; q[1] = y; q[2] = z; q[3] = w;
    let largest = 0;
    for (let a = 1; a < 4; a++) if (Math.abs(q[a]) > Math.abs(q[largest])) largest = a;
    const factor = (q[largest] < 0 ? -1 : 1) * 511 * Math.SQRT2 / (Math.hypot(x,y,z,w) || 1);
    let bits = largest;
    for (let a = 0; a < 4; a++) {
      if (a === largest) continue;
      const value = q[a] * factor;
      bits = (bits << 10) | (value < 0 ? 512 : 0) | Math.round(Math.abs(value));
    }
    this.dv.setUint32(16 + 16*this.count + 4*i, bits, true);
  }

  finalize() { return gzipStream(this.bytes, true); }
}
