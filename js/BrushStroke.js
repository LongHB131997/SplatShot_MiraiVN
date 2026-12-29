// Coalesce repeated touches within a frame without losing the order or
// cumulative strength of the dabs themselves. History has its own stroke-wide set.
export class DirtyPoints {
  constructor(count) {
    this.bits=new Uint8Array(Math.ceil(count/8));
    this.ids=new Uint32Array(1024);
    this.size=0;
  }
  add(id) {
    const mask=1<<(id&7);
    if(this.bits[id>>3]&mask) return;
    this.bits[id>>3]|=mask;
    if(this.size===this.ids.length) {
      const next=new Uint32Array(this.size*2);
      next.set(this.ids);
      this.ids=next;
    }
    this.ids[this.size++]=id;
  }
  // The consumer must read the returned range synchronously.
  take() {
    const ids=this.ids.subarray(0,this.size);
    for(let i=0;i<ids.length;i++) this.bits[ids[i]>>3]=0;
    this.size=0;
    return ids;
  }
}

// Track consecutive animation frames, even those skipped on purpose. Never
// slow the input stream or the final commit, only the presentation rate.
export class BrushCadence {
  constructor() {
    this.hz=60;
    this.next=0;
    this.last=null;
    this.slow=0;
    this.fast=0;
  }
  due(now) {
    const elapsed=this.last===null ? 0 : now-this.last;
    this.last=now;
    this.slow=elapsed>21 ? this.slow+1 : 0;
    this.fast=elapsed>0 && elapsed<19 ? this.fast+1 : 0;
    if(this.slow>=2) this.hz=30;
    if(this.fast>=12) this.hz=60;
    return now>=this.next-1;
  }
  presented(now,cost) {
    if(cost>14) {this.hz=30;this.fast=0;}
    const period=1000/this.hz;
    this.next=(Math.abs(now-this.next)<period/2 ? this.next : now)+period;
  }
}

// A pointer segment sweeps a sector in perspective or a strip in orthographic
// projection. Work in a rotated world frame (scale is applied to each point).
// Measuring perpendicular distance to that surface keeps even distant strokes
// continuous without stamping hundreds of dabs between two pointer events.
export function sweepBrush(index,positions,scale,radius,ray,previous,ortho,paint) {
  const {origin:o,direction:d}=ray, r2=radius*radius;
  const {x:sx,y:sy,z:sz}=scale;
  const edge=previous && (ortho ? previous.origin.clone().sub(o) : previous.direction.clone());
  const dot=edge?.dot(d);
  if(edge) edge.addScaledVector(d,-dot);
  const span=edge?.length() || 0;
  if(span<1e-10) {
    index.brush(o,d,scale,radius,i=>{
      const x=positions[i*3]*sx-o.x,y=positions[i*3+1]*sy-o.y,z=positions[i*3+2]*sz-o.z;
      const t=x*d.x+y*d.y+z*d.z;
      const dist=x*x+y*y+z*z-t*t;
      if(t>=0 && dist<r2) paint(i,Math.max(0,dist));
    });
    return;
  }
  edge.multiplyScalar(1/span);
  const normal=d.clone().cross(edge);
  // For pruning, distance to the entire closed sector is a conservative lower
  // bound (including both endpoints). The previous endpoint was already painted.
  function distance(x,y,z,bounds) {
    const t=x*d.x+y*d.y+z*d.z;
    const u=x*edge.x+y*edge.y+z*edge.z;
    const v=x*normal.x+y*normal.y+z*normal.z;
    if(ortho) {
      if(!bounds && t<0) return Infinity;
      const h=bounds ? Math.min(t,0) : 0;
      const du=u<=0 ? u : u<=span ? 0 : bounds ? u-span : u;
      return v*v+du*du+h*h;
    }
    if(u>=0 && u*dot<=t*span) return v*v;
    if(!bounds) return t<0 ? Infinity : u*u+v*v;
    const nearest=Math.max(0,t,t*dot+u*span);
    return Math.max(0,t*t+u*u+v*v-nearest*nearest);
  }
  index.visit((b,i)=>{
    const x=(b[i]+b[i+3])*.5*sx-o.x, y=(b[i+1]+b[i+4])*.5*sy-o.y, z=(b[i+2]+b[i+5])*.5*sz-o.z;
    const dx=(b[i+3]-b[i])*sx,dy=(b[i+4]-b[i+1])*sy,dz=(b[i+5]-b[i+2])*sz;
    const limit=radius+.5*Math.sqrt(dx*dx+dy*dy+dz*dz);
    return distance(x,y,z,true)<=limit*limit;
  },i=>{
    const d2=distance(positions[3*i]*sx-o.x,positions[3*i+1]*sy-o.y,positions[3*i+2]*sz-o.z,false);
    if(d2<r2) paint(i,d2);
  });
}
