const child=(node,key)=>node && [...node.children].find(el=>el.localName===key);
const read=(node,key,fallback=0)=>Number(child(node,key)?.textContent || fallback);

export function scanList(xml) {
  const root=new DOMParser().parseFromString(xml,'application/xml').documentElement;
  const clouds=child(root,'data3D');
  if(!clouds) throw Error('E57 file contains no data3D scans');
  return [...clouds.children].map((cloud,index)=>{
    const points=child(cloud,'points'), proto=child(points,'prototype');
    if(!proto || points.getAttribute('type')!=='CompressedVector') throw Error('Unsupported E57 points type');
    const count=Number(points.getAttribute('recordCount')),offset=Number(points.getAttribute('fileOffset'));
    if(!Number.isSafeInteger(count) || count<0 || !Number.isSafeInteger(offset)) throw Error('Invalid E57 scan header');
    const fields=[...proto.children].map(field=>{
      const name=field.localName,type=field.getAttribute('type');
      if(!['Integer','ScaledInteger','Float'].includes(type)) throw Error('Unsupported E57 field '+name);
      const float=type==='Float'?(field.getAttribute('precision')==='single'?32:64):0;
      const min=Number(field.getAttribute('minimum')??0);
      const max=Number(field.getAttribute('maximum')??(float?1:255));
      const scale=Number(field.getAttribute('scale')??1), shift=Number(field.getAttribute('offset')??0);
      const limits=child(cloud,name==='intensity'?'intensityLimits':'colorLimits');
      const low=read(limits,name+'Minimum',min*scale+shift);
      const high=read(limits,name+'Maximum',max*scale+shift);
      return {name,float,min,max,scale,offset:shift,low,high};
    });
    const has=names=>names.every(key=>fields.some(f=>f.name===key));
    const spherical=!has(['cartesianX','cartesianY','cartesianZ']);
    if(spherical && !has(['sphericalRange','sphericalAzimuth','sphericalElevation'])) throw Error('Scan is missing coordinates');
    const pose=child(cloud,'pose'),q=child(pose,'rotation'),t=child(pose,'translation');
    const rot=[read(q,'x'),read(q,'y'),read(q,'z'),read(q,'w',1)];
    const norm=Math.hypot(...rot);
    if(!(norm>0)) throw Error('Invalid scan rotation');
    return {count,offset,fields,spherical,name:child(cloud,'name')?.textContent || 'Scan '+(index+1),
      pose:[...rot.map(v=>v/norm),read(t,'x'),read(t,'y'),read(t,'z')]};
  }).filter(scan=>scan.count>0);
}

export function importE57(file) {
  return new Promise((resolve,reject)=>{
    const dialog=document.getElementById('e57-dialog');
    const get=key=>dialog.querySelector('#e57-'+key);
    const form=dialog.querySelector('form'), options=form.querySelector('fieldset');
    const select=get('scan'), status=get('status'), run=get('run');
    const worker=new Worker(new URL('./E57Worker.js',import.meta.url),{type:'module'});
    let scans,finished=false;
    const finish=(data,error)=>{
      if(finished) return;
      finished=true;
      worker.terminate();
      dialog.oncancel=get('cancel').onclick=form.onsubmit=options.onchange=null;
      dialog.close();
      if(error) reject(error);
      else resolve(data);
    };
    const selected=()=>select.value==='all'?scans:[scans[Number(select.value)]];
    const count=()=>selected().reduce((n,s)=>n+s.count,0);
    const settings=()=>{
      const n=count(), cap=Math.min(n,Number(get('budget').value));
      status.textContent=n.toLocaleString()+' records · Up to '+cap.toLocaleString()+' editable splats · '+Math.ceil(cap*57/1e6)+' MB of point data';
    };
    worker.onmessage=({data})=>{
      try {
        if(data.error) return finish(null,Error(data.error));
        if(data.xml!==undefined) {
          scans=scanList(data.xml);
          if(!scans.length) throw Error('E57 file has no points');
          select.replaceChildren(new Option('All scans ('+scans.length+')','all'),
            ...scans.map((s,i)=>new Option((i+1)+' · '+s.name,String(i))));
          run.disabled=options.disabled=false;
          settings();
        } else if(data.data) finish(data.data);
        else status.textContent='Reading point data · '+data.progress+'%';
      } catch(e) {finish(null,e);}
    };
    worker.onerror=e=>finish(null,Error(e.message||'E57 worker failed'));
    options.onchange=settings;
    dialog.oncancel=e=>{e.preventDefault();finish(null);};
    get('cancel').onclick=()=>finish(null);
    form.onsubmit=e=>{
      e.preventDefault();
      if(run.disabled) return;
      options.disabled=run.disabled=true;
      status.textContent='Reading point data…';
      worker.postMessage({scans:selected(),budget:Number(get('budget').value),radius:Number(get('radius').value)/1000,
        center:get('center').checked,yUp:get('yup').checked});
    };
    options.disabled=run.disabled=true;
    status.textContent='Reading scan directory…';
    select.replaceChildren();
    dialog.showModal();
    worker.postMessage({file});
  });
}
