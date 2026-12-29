import * as THREE from 'three';

// Selected points occupy a dense prefix. Removing one moves the last point
// into its slot. Only pages containing changed positions need a GPU update.
const pageSize=256;
export class SelectionOverlay extends THREE.Points {
  constructor(data,capacity) {
    super(new THREE.BufferGeometry(),new THREE.PointsMaterial({
      color:0xffff00,size:5,sizeAttenuation:false,depthTest:false,
      depthWrite:false,transparent:true,opacity:.95,
    }));
    this.frustumCulled=false;
    this.renderOrder=9999;
    this.data=data;
    this.slots=null;
    this.ids=new Uint32Array(0);
    this.pages=new Set();
    this.count=0;
    this.grow(Math.min(data.numSplats,Math.max(1024,capacity)));
  }

  // Restore a complete mask in one sequential pass. Reverse lookup is only
  // needed when the user next adds or subtracts individual points.
  loadMask(mask) {
    const p=this.data.positions, out=this.positionBuffer.array;
    for(let i=0,j=0;i<mask.length;i++) {
      if(!mask[i]) continue;
      this.ids[this.count++]=i;
      out[j++]=p[3*i];
      out[j++]=p[3*i+1];
      out[j++]=p[3*i+2];
    }
    this.geometry.setDrawRange(0,this.count);
  }

  grow(capacity) {
    const ids=new Uint32Array(capacity);
    ids.set(this.ids);
    this.ids=ids;
    const positions=new Float32Array(3*capacity);
    if(this.positionBuffer) positions.set(this.positionBuffer.array);
    this.positionBuffer=new THREE.BufferAttribute(positions,3).setUsage(THREE.DynamicDrawUsage);
    this.geometry.dispose();
    this.geometry=new THREE.BufferGeometry();
    this.geometry.setAttribute('position',this.positionBuffer);
    this.geometry.setDrawRange(0,this.count);
  }

  setPoint(id,on) {
    if(!this.slots) {
      this.slots=new Uint32Array(this.data.numSplats);
      for(let j=0;j<this.count;j++) this.slots[this.ids[j]]=j+1;
    }
    const old=this.slots[id]-1;
    if((old>=0)===!!on) return;
    let slot;
    if(on) {
      if(this.count===this.ids.length) this.grow(Math.min(this.data.numSplats,2*this.count));
      slot=this.count++;
    } else {
      this.slots[id]=0;
      slot=old;
      if(slot===--this.count) return;
      id=this.ids[this.count];
    }
    this.slots[id]=slot+1;
    this.ids[slot]=id;
    const p=this.data.positions;
    this.positionBuffer.setXYZ(slot,p[id*3],p[id*3+1],p[id*3+2]);
    this.pages.add(Math.floor(slot/pageSize));
  }

  flush() {
    this.geometry.setDrawRange(0,this.count);
    const attr=this.positionBuffer;
    for(const page of this.pages) {
      const first=page*pageSize;
      attr.addUpdateRange(first*3,Math.min(pageSize,attr.count-first)*3);
    }
    if(this.pages.size) attr.needsUpdate=true;
    this.pages.clear();
  }

  dispose() {
    this.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}
