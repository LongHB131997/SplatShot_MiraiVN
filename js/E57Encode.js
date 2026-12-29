import { checksum } from './E57Binary.js';

function guid() {
  const b=crypto.getRandomValues(new Uint8Array(16));
  b[6]=(b[6]&15)|64;
  b[8]=(b[8]&63)|128;
  return '{'+Array.from(b,(v,i)=>([4,6,8,10].includes(i)?'-':'')+v.toString(16).padStart(2,'0')).join('')+'}';
}

// One Cartesian RGB point per editable splat. Write the registered positions
// in conventional Z-up meters, inverse of the default import orientation.
export function encodeE57({positions:p,colors,matrix:m}) {
  const n=p.length/3, batch=4096, payload=1020;
  if(!n || n!==Math.floor(n) || colors.length!==p.length) throw Error('Invalid E57 point arrays');
  const physical=i=>i+4*Math.floor(i/payload);
  const packetSize=count=>Math.ceil((18+15*count)/4)*4;
  const xmlStart=80+Math.floor(n/batch)*packetSize(batch)+(n%batch?packetSize(n%batch):0);
  const xml=new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<e57Root type="Structure" xmlns="http://www.astm.org/COMMIT/E57/2010-e57-v1.0">
  <formatName type="String">ASTM E57 3D Imaging Data File</formatName>
  <guid type="String">${guid()}</guid>
  <versionMajor type="Integer">1</versionMajor><versionMinor type="Integer">0</versionMinor>
  <data3D type="Vector" allowHeterogeneousChildren="1">
    <vectorChild type="Structure">
      <guid type="String">${guid()}</guid>
      <name type="String">Splatshot</name>
      <colorLimits type="Structure">
      ${['Red','Green','Blue'].map(c=>`<color${c}Minimum type="Integer">0</color${c}Minimum><color${c}Maximum type="Integer">255</color${c}Maximum>`).join('')}
      </colorLimits>
      <points type="CompressedVector" fileOffset="48" recordCount="${n}">
        <prototype type="Structure">
          <cartesianX type="Float" precision="single"/>
          <cartesianY type="Float" precision="single"/>
          <cartesianZ type="Float" precision="single"/>
          <colorRed type="Integer" minimum="0" maximum="255"/>
          <colorGreen type="Integer" minimum="0" maximum="255"/>
          <colorBlue type="Integer" minimum="0" maximum="255"/>
        </prototype>
        <codecs type="Vector" allowHeterogeneousChildren="1"/>
      </points>
    </vectorChild>
  </data3D>
</e57Root>`);
  const xmlLength=4*Math.ceil(xml.length/4);
  const output=new Uint8Array(Math.ceil((xmlStart+xmlLength)/payload)*1024);
  const header=new DataView(output.buffer);
  output.set(new TextEncoder().encode('ASTM-E57'));
  header.setUint32(8,1,true);
  for(const [key,val] of [[16,output.length],[24,physical(xmlStart)],[32,xmlLength],[40,1024],
    [56,xmlStart-48],[64,80]]) header.setBigUint64(key,BigInt(val),true);
  output[48]=1;
  let cursor=80;
  function append(src) {
    for(let i=0;i<src.length;){
      const size=Math.min(src.length-i,payload-cursor%payload);
      output.set(src.subarray(i,i+size),physical(cursor));
      cursor+=size;i+=size;
    }
  }
  for(let base=0;base<n;base+=batch) {
    const count=Math.min(batch,n-base);
    const bytes=new Uint8Array(packetSize(count)), packet=new DataView(bytes.buffer);
    bytes[0]=1;
    packet.setUint16(2,bytes.length-1,true);
    packet.setUint16(4,6,true);
    for(let k=0;k<6;k++) packet.setUint16(6+2*k,k<3?4*count:count,true);
    for(let i=0;i<count;i++) {
      const j=3*(base+i),x=p[j],y=p[j+1],z=p[j+2];
      const worldX=m[0]*x+m[4]*y+m[8]*z+m[12];
      const worldY=m[1]*x+m[5]*y+m[9]*z+m[13];
      const worldZ=m[2]*x+m[6]*y+m[10]*z+m[14];
      if(!Number.isFinite(worldX+worldY+worldZ)) throw Error('Nonfinite coordinate in layer');
      packet.setFloat32(18+4*i,worldX,true);
      packet.setFloat32(18+4*(count+i),-worldZ,true);
      packet.setFloat32(18+4*(2*count+i),worldY,true);
      for(let k=0;k<3;k++) bytes[18+(12+k)*count+i]=Math.min(255,Math.max(0,Math.round(colors[j+k]*255)));
    }
    append(bytes);
  }
  append(xml);
  while(cursor<xmlStart+xmlLength) output[physical(cursor++)]=32;
  for(let i=0;i<output.length;i+=1024) header.setUint32(i+payload,checksum(output,i,i+payload),false);
  return output;
}
