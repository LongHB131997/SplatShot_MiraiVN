import * as pc from 'playcanvas';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

// An isolated preview camera keeps the editor scene and its history untouched.
export class SogPreview {
  constructor(surface, camera, target) {
    this.canvas=document.createElement('canvas');
    this.canvas.id='sog-canvas';
    this.canvas.width=800;
    this.canvas.height=600;
    surface.replaceChildren(this.canvas);
    this.engine=new pc.Application(this.canvas, {graphicsDeviceOptions:{antialias:false,preserveDrawingBuffer:true}});
    this.eye=new pc.Entity('Preview',this.engine);
    this.eye.addComponent('camera',{fov:60,nearClip:.001,farClip:5000,clearColor:new pc.Color(.05,.05,.05)});
    this.engine.root.addChild(this.eye);
    this.camera=new THREE.PerspectiveCamera(60,4/3,.001,5000);
    this.camera.position.copy(camera.position);
    this.controls=new OrbitControls(this.camera,this.canvas);
    this.controls.target.copy(target);
    this.controls.update();
    this.items=[];
    this.version=0;
    this.engine.autoRender=false;
    const redraw=()=>{ this.engine.renderNextFrame=true; };
    this.controls.addEventListener('change',redraw);
    this.engine.systems.gsplat.on('frame:request',redraw);
    this.engine.systems.gsplat.on('frame:ready',(_camera,_layer,ready)=>{if(!ready)redraw();});
    this.engine.scene.on('gsplat:sorted',redraw);
    this.engine.on('update',()=>{
      this.eye.setPosition(...this.camera.position);
      this.eye.setRotation(...this.camera.quaternion);
    });
    this.engine.start();
    redraw();
  }

  clear() {
    this.version++;
    for(const {entity,asset} of this.items) {
      entity.destroy();
      this.engine.assets.remove(asset);
      asset.unload();
    }
    this.items=[];
  }

  async show(files,level) {
    this.clear();
    const version=this.version;
    if(!files.length) throw Error('Missing SOG level');
    this.canvas.removeAttribute('data-loaded');
    await Promise.all(files.map((file,i)=>new Promise((resolve,reject)=>{
      const name='preview-'+version+'-'+i+'.sog';
      const asset=new pc.Asset(name,'gsplat',{url:name,filename:name,contents:file.buffer});
      const entity=new pc.Entity(name,this.engine);
      this.items.push({asset,entity});
      this.engine.assets.add(asset);
      asset.once('error',e=>reject(Error(String(e))));
      asset.once('load',()=>{
        if(version===this.version && asset.resource) {
          entity.setEulerAngles(0,0,180);
          entity.addComponent('gsplat',{resource:asset.resource});
          this.engine.root.addChild(entity);
        }
        resolve();
      });
      this.engine.assets.load(asset);
    })));
    if(this.version!==version) return;
    this.canvas.dataset.loaded=level;
    this.engine.renderNextFrame=true;
    return this.items.reduce((n,item)=>n+item.asset.resource.numSplats,0);
  }

  fit() {
    const box=new THREE.Box3();
    for(const {asset} of this.items) {
      const bound=asset.resource?.aabb;
      if(!bound) continue;
      const {x,y,z}=bound.center, e=bound.halfExtents;
      const c=new THREE.Vector3(-x,-y,z);
      box.expandByPoint(c.clone().sub(e));box.expandByPoint(c.clone().add(e));
    }
    if(box.isEmpty()) return;
    const direction=this.camera.position.clone().sub(this.controls.target).normalize();
    const distance=Math.max(.01,box.getSize(new THREE.Vector3()).length()*1.1);
    box.getCenter(this.controls.target);
    this.camera.position.copy(this.controls.target).addScaledVector(direction,distance);
    this.eye.camera.farClip=Math.max(5000,4*distance);
    this.controls.update();
    this.engine.renderNextFrame=true;
  }

  destroy() {
    this.clear();
    this.controls.dispose();
    this.engine.destroy();
    this.canvas.remove();
  }
}
