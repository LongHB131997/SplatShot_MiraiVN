import {
  Column, DataTable, MemoryFileSystem, WorkerQueue, WebPCodec, Transform, bakeTransform, createChunkDataPool,
  dataTableToChunkSource, decimateSource, materializeToDataTable, stackLods, writeLodSource, writeSog
} from '@playcanvas/splat-transform';
import { zipSync } from 'fflate';

// Already in a dedicated, cancellable worker. Keep the CPU encoder in this worker.
WorkerQueue.maxWorkers = 0;
WebPCodec.wasmUrl = LOCAL_WEBP
  ? new URL('./webp.wasm', import.meta.url).href
  : 'https://cdn.jsdelivr.net/npm/@playcanvas/splat-transform@3.13.1/lib/webp.wasm';

function makeTable(count) {
  // The merged snapshot is in PlayCanvas world space. The writer handles SOG's file transform.
  const names = ['x', 'y', 'z', 'scale_0', 'scale_1', 'scale_2', 'f_dc_0', 'f_dc_1', 'f_dc_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3', 'opacity'];
  const cols = names.map(name => new Column(name, new Float32Array(count)));
  return new DataTable(cols);
}

function append(table,data,offset) {
  const out = table.columns.map(c => c.data);
  for (let i = 0; i < data.numSplats; i++) {
    const row=offset+i;
    for (let k = 0; k < 3; k++) {
      const t = i * 3 + k;
      out[k][row] = data.positions[t];
      out[k+3][row] = Math.log(Math.max(1e-6, data.scales[t]));
      out[k+6][row] = (data.colors[t] - 0.5) / 0.28209479177387814;
    }
    for (let k = 0; k < 4; k++) out[k+9][row] = data.rotations[i*4+k];
    const a = Math.min(1 - 1e-6, Math.max(1e-6, data.opacities[i]));
    out[13][row] = Math.log(a / (1 - a));
  }
}

let incoming, offset, previewFiles;
async function encode(table, { counts, webpEffort, preview }) {
  const fs = new MemoryFileSystem();
  const pool = createChunkDataPool();
  const levels = [];
  for (const [i, targetCount] of counts.entries()) {
    if (targetCount < table.numRows) {
      self.postMessage({ progress: 'Building LOD ' + i + ' of ' + (counts.length - 1) + '…' });
      const reduced = await decimateSource(dataTableToChunkSource(table), pool, { targetCount });
      try {
        table = await materializeToDataTable(reduced, pool);
      } finally {
        await reduced.close();
      }
    }
    if (table.numRows !== targetCount) throw new Error('Unexpected detail level size');
    // The decimator returns PLY-space data. A full-resolution first level
    // still uses editor coordinates and must share the same space to stack.
    if (counts.length > 1) levels.push(bakeTransform(dataTableToChunkSource(table), Transform.PLY));
  }
  self.postMessage({ progress: 'Compressing SOG textures…' });
  if (counts.length === 1) {
    await writeSog({ dataTable: table, filename: 'scene.sog', bundle: true,
      version: 3, webpEffort, iterations: 10, logging: 'silent' }, fs);
    const bytes=fs.results.get('scene.sog');
    if(preview) previewFiles = [bytes.slice()];
    return bytes;
  }

  const mainSource = stackLods(levels);
  try {
    await writeLodSource({ filename: '/lod-meta.json', mainSource, envSource: null, iterations: 10,
      webpEffort, chunkCount: 256, chunkExtent: 16, sogVersion: 3 }, fs);
  } finally {
    await mainSource.close();
  }
  // SOG textures are already compressed.
  // The writer resolves chunk paths to the filesystem root. ZIP entries must be relative.
  const entries = {};
  for (const [path, bytes] of fs.results) entries[path.replace(/^\/+/, '')] = bytes;
  if (preview) previewFiles = entries;
  return zipSync(entries, { level: 0 });
}

// Wrap the already encoded texture sets for the requested level. This
// previews exactly the files that will be downloaded without re-encoding.
function bundles(level) {
  if(Array.isArray(previewFiles)) return [previewFiles[0].slice()];
  const dirs=Object.keys(previewFiles).filter(p=>p.startsWith(level+'_') && p.endsWith('/meta.json'));
  return dirs.map(path=>{
    const prefix=path.slice(0,-'meta.json'.length), files={};
    for(const [name,bytes] of Object.entries(previewFiles)) {
      if(name.startsWith(prefix)) files[name.slice(prefix.length)]=bytes;
    }
    return zipSync(files,{level:0});
  });
}

self.onmessage = async ({ data }) => {
  try {
    if(data.type==='level'){
      const files=bundles(data.level);
      self.postMessage({files,level:data.level},files.map(f=>f.buffer));
    } else if(data.type==='start'){
      incoming=makeTable(data.count);
      offset=0;
      self.postMessage({next:offset});
    } else if(data.type==='chunk'){
      append(incoming,data.chunk,offset);
      offset+=data.chunk.numSplats;
      self.postMessage({next:offset});
    } else if(data.type==='encode'){
      if(offset!==incoming.numRows) throw Error('Incomplete scene snapshot');
      const pending=encode(incoming,data);
      incoming=null;
      const bytes=await pending;
      self.postMessage({bytes},[bytes.buffer]);
    }
  } catch(e) {
    self.postMessage({error:e.message || String(e)});
  }
};
