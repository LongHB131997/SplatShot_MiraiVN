const crcTable = Uint32Array.from({length:256},(_,c)=>{
  for(let i=0;i<8;i++) c=(c>>>1)^((c&1)?0x82f63b78:0);
  return c;
});
export function checksum(bytes,start,end) {
  let crc=-1;
  for(let i=start;i<end;i++) crc=crcTable[(crc^bytes[i])&255]^(crc>>>8);
  return (~crc)>>>0;
}

const view = data=>new DataView(data.buffer,data.byteOffset,data.byteLength);
function u64(d,offset) {
  const x=Number(d.getBigUint64(offset,true));
  if(!Number.isSafeInteger(x)) throw Error('E57 offset exceeds supported range');
  return x;
}

export class Pages {
  constructor(file,reader=new FileReaderSync()) {
    this.file=file;
    this.reader=reader;
    const header=this.reader.readAsArrayBuffer(file.slice(0,48));
    const dv=new DataView(header);
    if(header.byteLength<48 || new TextDecoder().decode(header.slice(0,8))!=='ASTM-E57' || dv.getUint32(8,true)!==1)
      throw Error('Expected an ASTM E57 v1 file');
    const page=this.page=u64(dv,40);
    if(page<48 || page>1048576 || file.size%page || u64(dv,16)!==file.size) throw Error('Invalid E57 file or page size');
    this.size=file.size/page*(page-4);
    this.start=-1;
    this.xmlStart=this.logical(u64(dv,24));
    this.xmlLength=u64(dv,32);
    if(this.xmlLength>64*1024*1024) throw Error('E57 metadata exceeds 64 MiB');
    this.read(0,48);
  }
  logical(offset) {
    if(offset%this.page>=this.page-4) throw Error('Invalid physical page offset');
    return offset-4*Math.floor(offset/this.page);
  }
  read(offset,n) {
    if(offset<0 || offset+n>this.size) throw Error('Truncated E57 data');
    if(this.start<0 || offset<this.start || offset+n>this.start+this.buffer.length) {
      const page=this.page, payload=page-4;
      this.start=Math.floor(offset/payload)*payload;
      const from=this.start/payload*page;
      const nPages=Math.ceil(Math.max(2**21,n+offset-this.start)/payload);
      const bytes=new Uint8Array(this.reader.readAsArrayBuffer(this.file.slice(from,from+nPages*page)));
      const d=view(bytes);
      this.buffer=new Uint8Array(bytes.length/page*payload);
      for(let pos=0,j=0;pos<bytes.length;pos+=page,j+=payload) {
        if(checksum(bytes,pos,pos+payload)!==d.getUint32(pos+payload,false)) throw Error('E57 checksum failed at page '+((from+pos)/page));
        this.buffer.set(bytes.subarray(pos,pos+payload),j);
      }
    }
    return this.buffer.subarray(offset-this.start,offset-this.start+n);
  }
}

// Packet streams can contain different numbers of records. Preserve the
// unconsumed bits of each channel, including sub-byte integer fields.
class Channel {
  constructor(field) {
    Object.assign(this,field);
    this.bits=this.float || Math.ceil(Math.log2(this.max-this.min+1));
    if(!this.float && (!Number.isInteger(this.bits) || this.bits<0 || this.bits>53))
      throw Error('Invalid integer range for '+this.name);
    this.bytes=new Uint8Array(0);
    this.bit=0;
  }
  append(bytes) {
    const rest=this.bytes.subarray(Math.floor(this.bit/8));
    this.bit%=8;
    if(rest.length) {
      if(rest.length+bytes.length>16777216) throw Error('Unbalanced E57 packet streams');
      this.bytes=new Uint8Array(rest.length+bytes.length);
      this.bytes.set(rest);this.bytes.set(bytes,rest.length);
    } else this.bytes=bytes;
    this.dv=view(this.bytes);
    return this.bits ? Math.floor((this.bytes.length*8-this.bit)/this.bits) : Infinity;
  }
  get(index) {
    const bit=this.bit+index*this.bits;
    const byte=Math.floor(bit/8);
    if(this.float===32) return this.dv.getFloat32(byte,true);
    if(this.float===64) return this.dv.getFloat64(byte,true);
    let value=0;
    if(this.bits===8) value=this.bytes[byte];
    else if(this.bits===16) value=this.dv.getUint16(byte,true);
    else if(this.bits===32) value=this.dv.getUint32(byte,true);
    else {
      let left=this.bits, pos=byte, shift=bit%8, multiplier=1;
      while(left>0) {
        const take=Math.min(8-shift,left);
        value+=((this.bytes[pos++]>>shift)&((1<<take)-1))*multiplier;
        multiplier*=1<<take;left-=take;shift=0;
      }
    }
    return (value+this.min)*this.scale+this.offset;
  }
  color(i) {
    const v=(this.get(i)-this.low)/(this.high-this.low||1);
    return Number.isFinite(v)?Math.min(1,Math.max(0,v)):0;
  }
}

function* packets(pages,scan) {
  const section=pages.logical(scan.offset);
  const header=view(pages.read(section,32));
  if(header.getUint8(0)!==1) throw Error('Missing compressed vector');
  const end=section+u64(header,8);
  let cursor=pages.logical(u64(header,16));
  if(cursor<section+32 || end>pages.size) throw Error('Invalid E57 section');
  const channels=scan.fields.map(f=>new Channel(f));
  const fields=Object.fromEntries(channels.map(c=>[c.name,c]));
  let remaining=scan.count;
  while(remaining>0 && cursor<end) {
    const head=view(pages.read(cursor,6));
    const type=head.getUint8(0), length=head.getUint16(2,true)+1;
    if(length<4 || length%4 || cursor+length>end) throw Error('Invalid packet size');
    const packet=pages.read(cursor,length);
    cursor+=length;
    if(type===0 || type===2) continue;
    if(type!==1 || head.getUint16(4,true)!==channels.length) throw Error('Unsupported E57 packet');
    const sizes=view(packet);
    let start=6+2*channels.length, count=remaining;
    for(let i=0;i<channels.length;i++) {
      const stop=start+sizes.getUint16(6+2*i,true);
      if(stop>length) throw Error('Truncated channel data');
      count=Math.min(count,channels[i].append(packet.subarray(start,stop)));
      start=stop;
    }
    if(count) yield {count,fields};
    for(const c of channels) c.bit+=count*c.bits;
    remaining-=count;
  }
  if(remaining) throw Error('Missing E57 records');
}

export function decode(pages,{scans,budget,radius,center,yUp},onProgress=()=>{}) {
  const total=scans.reduce((sum,s)=>sum+s.count,0);
  const cap=Math.min(total,budget);
  if(!Number.isSafeInteger(total) || !Number.isFinite(radius) || radius<=0 || !Number.isSafeInteger(cap) || cap<1 || cap>5000000) throw Error('Invalid E57 point budget');
  const p=new Float32Array(cap*3), colors=new Float32Array(cap*3);
  const min=[Infinity,Infinity,Infinity], max=[-Infinity,-Infinity,-Infinity];
  const anchor=[0,0,0];
  let n=0,base=0,slot=0,last=-1;
  for(const scan of scans) {
    const [qx,qy,qz,qw,tx,ty,tz]=scan.pose;
    for(const {count,fields:f} of packets(pages,scan)) {
      const invalid=scan.spherical?f.sphericalInvalidState:f.cartesianInvalidState;
      // One candidate per stratum of the complete source, across scan boundaries.
      while(slot<cap) {
        const i=Math.floor((slot+.5)*(total/cap))-base;
        if(i>=count) break;
        slot++;
        if(invalid?.get(i)) continue;
        let x,y,z;
        if(scan.spherical) {
          const r=f.sphericalRange.get(i), a=f.sphericalAzimuth.get(i), e=f.sphericalElevation.get(i);
          if(!(r>0)) continue;
          x=r*Math.cos(e)*Math.cos(a);y=r*Math.cos(e)*Math.sin(a);z=r*Math.sin(e);
        } else {
          x=f.cartesianX.get(i);y=f.cartesianY.get(i);z=f.cartesianZ.get(i);
        }
        const u=2*(qy*z-qz*y),v=2*(qz*x-qx*z),w=2*(qx*y-qy*x);
        const X=x+qw*u+qy*w-qz*v+tx,Y=y+qw*v+qz*u-qx*w+ty,Z=z+qw*w+qx*v-qy*u+tz;
        if(!Number.isFinite(X+Y+Z)) continue;
        if(!n && center) { anchor[0]=X;anchor[1]=Y;anchor[2]=Z; }
        const j=n*3;
        p[j]=X-anchor[0];p[j+1]=yUp?Z-anchor[2]:Y-anchor[1];p[j+2]=yUp?anchor[1]-Y:Z-anchor[2];
        for(let a=0;a<3;a++) {min[a]=Math.min(min[a],p[j+a]);max[a]=Math.max(max[a],p[j+a]);}
        if(f.colorRed && f.colorGreen && f.colorBlue && !f.isColorInvalid?.get(i)) {
          colors[j]=f.colorRed.color(i);colors[j+1]=f.colorGreen.color(i);colors[j+2]=f.colorBlue.color(i);
        } else {
          const gray=f.intensity && !f.isIntensityInvalid?.get(i)?f.intensity.color(i):.78;
          colors[j]=colors[j+1]=colors[j+2]=gray;
        }
        n++;
      }
      base+=count;
      const progress=Math.floor(100*base/total);
      if(progress!==last){last=progress;onProgress(progress);}
    }
  }
  if(!n) throw Error('No valid points in the selected scans');
  if(center) {
    const mid=min.map((x,i)=>(x+max[i])/2);
    for(let j=0;j<n*3;j++) p[j]-=mid[j%3];
  }
  const rotations=new Float32Array(n*4);
  for(let i=0;i<n;i++) rotations[4*i]=1;
  const data={numSplats:n,positions:n===cap?p:p.slice(0,n*3),colors:n===cap?colors:colors.slice(0,n*3),
    scales:new Float32Array(n*3).fill(radius),rotations,opacities:new Float32Array(n).fill(1),selection:new Uint8Array(n)};
  return data;
}

