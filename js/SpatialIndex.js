// A Morton-ordered octree in layer space. Moving a layer or editing its
// colors doesn't change the tree. Each node stores actual bounds, including
// outliers clamped to the outermost grid cells during partitioning.
const cache = new WeakMap();
export const invalidateIndex = positions => cache.delete(positions);
export function indexFor(data) {
  let index = cache.get(data.positions);
  if (!index || index.count !== data.numSplats) {
    index = new SpatialIndex(data.positions, data.numSplats);
    cache.set(data.positions, index);
  }
  return index;
}

function partitionAxis(p, n, axis, dim) {
  const sample = [];
  for (let i=0; i<n; i+=Math.max(1,Math.floor(n/2048))) sample.push(p[3*i+axis]);
  sample.sort((a,b)=>a-b);
  const lo = sample[Math.floor(sample.length*.005)] || 0;
  const hi = sample[Math.floor(sample.length*.995)] || 0;
  return [lo, dim / (hi - lo || 1)];
}

export class SpatialIndex {
  constructor(p, count) {
    this.count = count;
    const depth = count < 4096 ? 0 : count < 100000 ? 4 : count < 1500000 ? 5 : 6;
    const dim = 1 << depth, cells = dim**3, first = (cells-1)/7;
    const b = this.bounds = new Float32Array((first+cells)*6);
    const start = this.start = new Uint32Array(first+cells+1);
    const end = this.end = new Uint32Array(first+cells);
    const order = this.order = new Uint32Array(count);
    const spread = new Uint32Array(dim);
    for(let i=0;i<dim;i++) for(let j=0;j<depth;j++) spread[i] |= (i>>j & 1) << (3*j);
    const [x0,dx]=partitionAxis(p,count,0,dim), [y0,dy]=partitionAxis(p,count,1,dim), [z0,dz]=partitionAxis(p,count,2,dim);
    const bin = v => spread[Math.max(0,Math.min(dim-1,Math.floor(v)))];
    const keys = new Uint32Array(count);
    for(let i=0;i<count;i++){
      const j=3*i;
      const key=bin((p[j]-x0)*dx) | bin((p[j+1]-y0)*dy)<<1 | bin((p[j+2]-z0)*dz)<<2;
      keys[i] = first + key;
      end[first+key]++;
    }
    let offset=0;
    for(let k=first;k<first+cells;k++){
      start[k]=offset;
      offset+=end[k];
      end[k]=offset;
    }
    for(let i=count-1;i>=0;i--) order[--end[keys[i]]]=i;
    for(let k=first;k<first+cells;k++) end[k]= k===first+cells-1 ? count : start[k+1];
    for(let k=first+cells-1;k>=0;k--){
      const leaf=k>=first;
      const from=leaf?start[k]:k*8+1, to=leaf?end[k]:from+8;
      if(!leaf){ start[k]=start[from]; end[k]=end[to-1]; }
      if(start[k]===end[k]) continue;
      let ax=Infinity,ay=Infinity,az=Infinity,bx=-Infinity,by=-Infinity,bz=-Infinity;
      for(let j=from;j<to;j++){
        if(!leaf && start[j]===end[j]) continue;
        const a=leaf?p:b, i=leaf?3*order[j]:6*j, h=leaf?i:i+3;
        ax=Math.min(ax,a[i]); ay=Math.min(ay,a[i+1]); az=Math.min(az,a[i+2]);
        bx=Math.max(bx,a[h]); by=Math.max(by,a[h+1]); bz=Math.max(bz,a[h+2]);
      }
      b.set([ax,ay,az,bx,by,bz],k*6);
    }
    this.firstLeaf = first;
  }

  visit(intersects, fn) {
    const { bounds, start, end, order, firstLeaf } = this;
    const walk = k => {
      if(start[k]===end[k] || !intersects(bounds,k*6)) return;
      if(k>=firstLeaf || end[k]-start[k]<=96) {
        for(let i=start[k];i<end[k];i++) fn(order[i]);
      } else {
        for(let i=k*8+1;i<=k*8+8;i++) walk(i);
      }
    };
    walk(0);
  }

  // Reject nodes outside the six clip planes of a pixel rectangle. Test
  // homogeneous coordinates so nodes crossing the eye plane stay eligible.
  screen(m,w,h,x0,y0,x1,y1,fn) {
    const planes = [];
    function plane(row,sign,c) {
      planes.push([0,4,8,12].map(i=>sign*m[i+row] + c*m[i+3]));
    }
    plane(0,1,1-2*x0/w); plane(0,-1,2*x1/w-1);
    plane(1,1,2*y1/h-1); plane(1,-1,1-2*y0/h);
    plane(2,1,1); plane(2,-1,1);
    this.visit((b,i)=>{
      for(const [x,y,z,t] of planes) {
        if(x*b[i+(x>0?3:0)] + y*b[i+(y>0?4:1)] + z*b[i+(z>0?5:2)] + t < -1e-8) return false;
      }
      return true;
    },fn);
  }

  // Intersect the ray with radius-expanded boxes in the rotated layer frame.
  brush(origin,dir,scale,radius,fn) {
    const o=[origin.x,origin.y,origin.z], d=[dir.x,dir.y,dir.z], s=[scale.x,scale.y,scale.z];
    this.visit((b,i)=>{
      let near=0, far=Infinity;
      for(let a=0;a<3;a++){
        const a0=b[i+a]*s[a],a1=b[i+3+a]*s[a];
        const lo=Math.min(a0,a1)-o[a]-radius,hi=Math.max(a0,a1)-o[a]+radius;
        if(!d[a]) { if(lo>0 || hi<0) return false; continue; }
        const t0=lo/d[a],t1=hi/d[a];
        near=Math.max(near,Math.min(t0,t1));far=Math.min(far,Math.max(t0,t1));
        if(far<near) return false;
      }
      return true;
    },fn);
  }
}
