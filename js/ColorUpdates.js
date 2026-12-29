// Splat IDs can be scattered over every row of PlayCanvas' RGBA16F texture.
// One 1-pixel point per changed ID avoids both a full upload and thousands
// of texSubImage2D calls. This pass runs inside the viewer's GL state boundary.
export class ColorUpdates {
  constructor(gl) {
    this.gl = gl;
    this.supported = !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
    this.packed = new Uint32Array(0);
  }

  init() {
    const gl = this.gl;
    const program = gl.createProgram();
    const attach = (type,source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader,source);
      gl.compileShader(shader);
      gl.attachShader(program,shader);
      gl.deleteShader(shader);
    };
    attach(gl.VERTEX_SHADER, `#version 300 es
      layout(location=0) in uint id;
      layout(location=1) in vec4 rgba;
      uniform uvec2 size;
      flat out vec4 value;
      void main() {
        vec2 pixel = vec2(id % size.x, id / size.x) + 0.5;
        gl_Position = vec4(pixel / vec2(size) * 2.0 - 1.0, 0.0, 1.0);
        gl_PointSize = 1.0;
        value = rgba;
      }`);
    attach(gl.FRAGMENT_SHADER, `#version 300 es
      precision highp float;
      flat in vec4 value;
      out vec4 color;
      void main() { color = value; }`);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      this.supported=false;
      return;
    }
    this.program=program;
    this.size=gl.getUniformLocation(program,'size');
    this.fbo=gl.createFramebuffer();
    this.vao=gl.createVertexArray();
    this.buffer=gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER,this.buffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribIPointer(0,1,gl.UNSIGNED_INT,12,0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1,4,gl.HALF_FLOAT,false,12,4);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER,null);
  }

  write(texture, rgba, ids) {
    // Use the ordinary engine upload for dense updates, unavailable float
    // targets or a different PlayCanvas texture backend.
    const handle=texture.impl?._glTexture;
    if (!handle || !this.supported || ids.length*3 >= rgba.length/2) return false;
    if (!this.program) this.init();
    if (!this.supported) return false;
    const gl=this.gl, count=ids.length;
    const words=new Uint32Array(rgba.buffer,rgba.byteOffset,rgba.length/2);
    if (this.packed.length < count*3) this.packed=new Uint32Array(3*Math.max(1024,2**Math.ceil(Math.log2(count))));
    const batch=this.packed;
    for (let j=0;j<count;j++) {
      const id=ids[j];
      batch[3*j]=id;
      batch[3*j+1]=words[2*id];
      batch[3*j+2]=words[2*id+1];
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER,this.fbo);
    try {
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,handle,0);
      if (this.lastTarget!==handle) {
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE) return false;
        this.lastTarget=handle;
      }
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.viewport(0,0,texture.width,texture.height);
      gl.useProgram(this.program);
      gl.uniform2ui(this.size,texture.width,texture.height);
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER,this.buffer);
      gl.bufferData(gl.ARRAY_BUFFER,batch,gl.STREAM_DRAW,0,3*count);
      gl.drawArrays(gl.POINTS,0,count);
      return true;
    } finally {
      gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,null,0);
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER,null);
      gl.useProgram(null);
    }
  }
}
