import { app, computeEffectiveColors, downloadBlob, mergeSplatData, showToast } from './app.js';
import { SogPreview } from './SogPreview.js';
const formatSize = bytes => bytes < 1000000 ? (bytes/1000).toFixed(1)+' KB' : (bytes/1000000).toFixed(2)+' MB';

// Limit the lifetime of editable data copies. Every worker acknowledgement
// schedules one more small batch and gives the browser a chance to cancel.
function* snapshot(layers) {
  for(const layer of layers) {
    layer.mesh?.updateMatrixWorld(true);
    const mat=layer.mesh?.matrixWorld.clone() ?? null;
    const source=layer.data;
    const widths={positions:3,scales:3,colors:3,rotations:4,opacities:1};
    for(let i=0;i<source.numSplats;i+=16384) {
      const n=Math.min(16384,source.numSplats-i);
      const data={numSplats:n};
      for(const [key,w] of Object.entries(widths)) data[key]=source[key].subarray(w*i,w*(i+n));
      data.colors=computeEffectiveColors({data,adjustments:layer.adjustments});
      const chunk=mergeSplatData([{data,mat,opacity:layer.opacity}]);
      delete chunk.selection;
      yield chunk;
    }
  }
}


export function openSogExport() {
  const dialog = document.getElementById('sog-dialog');
  if (dialog.open) return;
  const form = dialog.querySelector('form');
  const controls = form.querySelector('fieldset');
  const get = id => dialog.querySelector('#sog-' + id);
  const scope = get('source'), levels = get('levels'), submit = get('submit');
  const status = get('status');
  const active = app.layers.getActive();
  const visible = app.layers.getVisibleLayers();
  const canExportActive = !!active?.data?.numSplats;
  if (!canExportActive && !visible.length) {
    showToast('Choose a splat layer or make one visible first', 'error');
    return;
  }
  scope.options[0].disabled = !canExportActive;
  scope.options[1].disabled = !visible.length;
  scope.value = canExportActive ? 'active' : 'visible';

  const sources = () => scope.value === 'active' ? [active] : visible;
  function preview() {
    const n = sources().reduce((sum, l) => sum + l.data.numSplats, 0);
    const base = Math.max(1, Math.floor(n * Number(get('quality').value) / 100));
    const max = Math.min(levels.options.length, 1 + Math.floor(Math.log2(base)));
    for (const opt of levels.options) opt.disabled = Number(opt.value) > max;
    levels.value = String(Math.min(Number(levels.value), max));
    const counts = Array.from({ length: Number(levels.value) }, (_, i) => Math.floor(base / 2**i));
    get('preview').textContent = counts.map((n, i) => 'LOD ' + i + ' · ' + n.toLocaleString()).join('   /   ') + ' splats';
    const estimate=counts.reduce((sum,n)=>sum+12*n+14000,0);
    get('preview').textContent+=' · Est. '+formatSize(estimate);
    status.textContent = counts.length === 1 ? 'One bundled .sog file with edited colors and transforms.'
      : 'Extract the ZIP and open lod-meta.json with its texture folders alongside it.';
    submit.textContent = counts.length === 1 ? 'Export SOG' : 'Export ZIP';
    return counts;
  }

  let worker, viewer, cached;
  const stage=get('stage'), level=get('level'), build=get('build');
  const busy=value=>{controls.disabled=submit.disabled=build.disabled=value;};
  function stop() {
    worker?.terminate();
    viewer?.destroy();
    worker=viewer=cached=null;
    busy(false);
    stage.hidden=true;
    build.hidden=false;
  }
  function fail(message) {
    stop();
    status.textContent='Export failed. '+message;
  }
  function save() {
    const {bytes,name,multi}=cached;
    downloadBlob(bytes,name+(multi?'-lod.zip':'.sog'),multi?'application/zip':'application/octet-stream');
    dialog.close();
    showToast('Exported '+formatSize(bytes.byteLength),'success');
  }
  function showLevel() {
    status.textContent='Loading LOD '+level.value+'…';
    worker.postMessage({type:'level',level:Number(level.value)});
  }
  function run(wantPreview) {
    if(cached) return save();
    if(worker) return;
    const counts=preview(), layers=sources();
    const total=layers.reduce((sum,l)=>sum+l.data.numSplats,0);
    const chunks=snapshot(layers);
    const name=scope.value==='active'?active.name:'merged';
    busy(true);
    status.textContent='Preparing splats…';
    try {
      const job=worker=new Worker(new URL('./vendor/sog-worker.js',import.meta.url),{type:'module'});
      job.onerror=e=>{if(worker===job) fail(e.message || 'Could not load SOG encoder');};
      job.onmessage=async ({data})=>{
        if(!dialog.open || worker!==job) return;
        try {
          if(data.error) return fail(data.error);
          if(data.progress) {status.textContent=data.progress;return;}
          if(data.next!==undefined) {
            const {value:chunk,done}=chunks.next();
            if(done) {
              job.postMessage({type:'encode',counts,webpEffort:Number(get('effort').value),preview:wantPreview});
            } else {
              status.textContent='Preparing splats · '+Math.floor(100*data.next/total)+'%';
              job.postMessage({type:'chunk',chunk},Object.values(chunk).filter(ArrayBuffer.isView).map(a=>a.buffer));
            }
          } else if(data.files) {
            if(data.level!==Number(level.value)) return;
            const n=await viewer.show(data.files,data.level);
            if(worker!==job || n===undefined || data.level!==Number(level.value)) return;
            status.textContent=n.toLocaleString()+' splats in view · '+formatSize(cached.bytes.length)+' total download';
          } else {
            cached={name,bytes:data.bytes,multi:counts.length>1};
            if(!wantPreview) return save();
            busy(false);
            build.hidden=true;
            stage.hidden=false;
            viewer=new SogPreview(get('surface'),app.isOrtho?app.orthoCamera:app.camera,app.orbit.target);
            level.replaceChildren(...counts.map((n,i)=>new Option('LOD '+i+' · '+n.toLocaleString(),String(i))));
            get('preview').textContent='Ready · '+formatSize(data.bytes.length)+' · '+counts.length+' level'+(counts.length>1?'s':'');
            submit.textContent=counts.length>1?'Download ZIP':'Download SOG';
            showLevel();
          }
        } catch(e) { if(worker===job) fail(e.message); }
      };
      job.postMessage({type:'start',count:total});
    } catch(e) {fail(e.message);}
  }
  get('cancel').onclick=()=>dialog.close();
  dialog.onclose=()=>{
    stop();
    form.onsubmit=controls.onchange=level.onchange=build.onclick=get('fit').onclick=dialog.onclose=null;
  };
  controls.onchange=()=>{stop();preview();};
  level.onchange=showLevel;
  get('fit').onclick=()=>viewer?.fit();
  build.onclick=()=>run(true);
  form.onsubmit=e=>{e.preventDefault();run(false);};
  preview();
  dialog.showModal();
}
