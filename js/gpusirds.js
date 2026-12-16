'use strict';
/*
 * Stereogram built on the GPU with sub-pixel depth ("smooth depth" mode).
 *
 * The CPU generator links whole pixels, so depth comes in as many steps as there are whole-pixel separations
 * (about a dozen). Here every pixel instead carries a pattern coordinate u, and a pixel copies u from the point
 * one separation to its left with linear interpolation. Separations no longer need to be whole pixels, so depth
 * is continuous. The final pass looks up the random-dot pattern at u, blending the two dots a pixel straddles,
 * so dot edges sit at their exact sub-pixel positions in both eyes.
 *
 * A pixel's source lies at least one minimum separation to its left, so the screen is solved in vertical strips
 * of that width from left to right, one render pass per strip. The leftmost strip is the seed: u is simply x.
 * Two textures ping-pong; each pass writes the new strip and recomputes the one before it, so the target always
 * holds every strip solved so far.
 *
 * Everything is a function of the current depth map, so anything whose depth does not change (flat ground,
 * the sky) keeps exactly the same dots, and a surface that changes depth makes its dots slide smoothly.
 */
class GpuSirds {
  constructor(gl, fail) {
    this.gl = gl;
    const VS = `#version 300 es
      void main() {
        vec2 p = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0;
        gl_Position = vec4(p, 0.0, 1.0);
      }`;
    // the separation for each pixel, or -1 where it has no partner. The pixel at x is the right eye's view of
    // a point whose left eye sees x - s, where s belongs to the depth at the point's centre x - s/2 (found by a
    // short fixed-point iteration)
    const SEPARATE = `#version 300 es
      precision highp float;
      uniform highp sampler2D uDepth;
      uniform float uE, uMu, uHsrStep;
      uniform bool uHsr;
      out float o;
      float sep(float z) { return (1.0 - uMu * z) * uE / (2.0 - uMu * z); }
      float depthAt(float x, int y) {
        return texelFetch(uDepth, ivec2(clamp(int(x), 0, textureSize(uDepth, 0).x - 1), y), 0).r;
      }
      void main() {
        float x = gl_FragCoord.x;
        int y = int(gl_FragCoord.y);
        float s = sep(depthAt(x, y));
        s = sep(depthAt(x - 0.5 * s, y));
        s = sep(depthAt(x - 0.5 * s, y));
        o = s;
        // the left eye's view is off screen: nothing to match
        if (x - s < 0.5) o = -1.0;
        else if (uHsr) {
          // hidden-surface removal as in the CPU generator: if something nearer crosses either eye's line of
          // sight to the point, there is no pair to match
          float c = x - 0.5 * s, z = depthAt(c, y), k = 2.0 * (2.0 - uMu * z) / (uMu * uE);
          for (float t = uHsrStep; z + k * t < 1.0; t += uHsrStep) {
            float zt = z + k * t;
            if (depthAt(c - t, y) > zt || depthAt(c + t, y) > zt) { o = -1.0; break; }
          }
        }
      }`;
    // u for one strip: copy u from one separation to the left; pixels without a partner get a dot of their own
    const PROPAGATE = `#version 300 es
      precision highp float;
      uniform highp sampler2D uSep, uSrc;
      uniform float uSeed;
      out float o;
      void main() {
        float x = gl_FragCoord.x;
        int y = int(gl_FragCoord.y);
        float s = texelFetch(uSep, ivec2(gl_FragCoord.xy), 0).r;
        if (x < uSeed || s < 0.0) { o = x; return; }
        float q = x - s - 0.5;
        int j = int(floor(q));
        float f = q - float(j);
        float a = texelFetch(uSrc, ivec2(j, y), 0).r, b = texelFetch(uSrc, ivec2(j + 1, y), 0).r;
        // across a depth edge u jumps; take the nearer side instead of inventing a value in between
        o = abs(b - a) < 2.0 ? mix(a, b, f) : (f < 0.5 ? a : b);
      }`;
    const SHADE = `#version 300 es
      precision highp float;
      uniform highp sampler2D uU, uDepth;
      uniform highp usampler2D uPattern;
      uniform vec3 uPal[16];
      uniform float uDot;
      uniform bool uShowDepth;
      out vec4 o;
      vec3 dotColor(float cx, int cy) {
        ivec2 n = textureSize(uPattern, 0);
        return uPal[int(texelFetch(uPattern, ivec2(clamp(int(cx), 0, n.x - 1), cy % n.y), 0).r)];
      }
      void main() {
        ivec2 p = ivec2(gl_FragCoord.xy);
        if (uShowDepth) { o = vec4(vec3(texelFetch(uDepth, p, 0).r), 1.0); return; }
        // the pixel covers [u - 0.5, u + 0.5] of the pattern; blend by how much of it each dot covers
        float u = texelFetch(uU, p, 0).r, a = (u - 0.5) / uDot, b = (u + 0.5) / uDot;
        float ca = floor(a), cb = floor(b);
        int cy = int(gl_FragCoord.y / uDot);
        float t = ca == cb ? 0.0 : (b - cb) / (b - a);
        o = vec4(mix(dotColor(ca, cy), dotColor(cb, cy), t), 1.0);
      }`;
    const program = fs => {
      const prog = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, fs]]) {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) fail(gl.getShaderInfoLog(s));
        gl.attachShader(prog, s);
      }
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) fail(gl.getProgramInfoLog(prog));
      const u = {};
      for (let i = 0, n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS); i < n; i++) {
        const name = gl.getActiveUniform(prog, i).name.replace('[0]', '');
        u[name] = gl.getUniformLocation(prog, name);
      }
      return { prog, u };
    };
    this.separate = program(SEPARATE);
    this.propagate = program(PROPAGATE);
    this.shade = program(SHADE);
    this.vao = gl.createVertexArray();
    this.targets = [];
    this.pattern = null;
    this.W = 0;
    this.H = 0;
  }

  resize(W, H) {
    const gl = this.gl;
    this.W = W;
    this.H = H;
    for (const t of this.targets) { gl.deleteFramebuffer(t.fbo); gl.deleteTexture(t.tex); }
    if (this.sepTarget) { gl.deleteFramebuffer(this.sepTarget.fbo); gl.deleteTexture(this.sepTarget.tex); }
    [this.sepTarget, ...this.targets] = [0, 1, 2].map(() => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, W, H);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fbo };
    });
    this.newDots();
  }

  // colors: [[r,g,b] in 0..1]; table: 256 entries of colour indices, weighted like the CPU generator's
  setPalette(colors, table) {
    this.pal = new Float32Array(16 * 3);
    colors.forEach((c, i) => this.pal.set(c, i * 3));
    this.table = table;
    this.newDots();
  }

  // a fresh random-dot pattern, one texel per dot, wide enough for any seed strip
  newDots(dot = this.dot) {
    const gl = this.gl;
    this.dot = dot;
    if (!this.W || !this.table || !dot) return;
    const w = Math.ceil(this.W / dot) + 2, h = Math.ceil(this.H / dot) + 1, data = new Uint8Array(w * h);
    for (let i = 0; i < data.length; i++) data[i] = this.table[(Math.random() * 256) | 0];
    if (this.pattern) gl.deleteTexture(this.pattern);
    this.pattern = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.pattern);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8UI, w, h);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED_INTEGER, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }

  /*
   * Draw the stereogram into the default framebuffer.
   * depthTex: the depth pass's texture (r = depth in [0,1], 1 = nearest). E, mu as in Sirds, in pixels;
   * dot: dot size in pixels; hsrStep: how many pixels the hidden-surface test steps at a time.
   * Returns the number of strip passes.
   */
  run(depthTex, { E, mu, dot, hsr, hsrStep, showDepth }) {
    const gl = this.gl, W = this.W, H = this.H, { separate: D, propagate: P, shade: S } = this;
    // strips must be narrower than the smallest separation so each one reads only strips already solved
    const strip = Math.max(4, Math.floor((1 - mu) * E / (2 - mu)) - 1);
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, W, H);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, depthTex);
    gl.useProgram(D.prog);
    gl.uniform1i(D.u.uDepth, 0);
    gl.uniform1f(D.u.uE, E);
    gl.uniform1f(D.u.uMu, mu);
    gl.uniform1i(D.u.uHsr, hsr ? 1 : 0);
    gl.uniform1f(D.u.uHsrStep, hsrStep || 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sepTarget.fbo);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.useProgram(P.prog);
    gl.uniform1f(P.u.uSeed, strip);
    gl.uniform1i(P.u.uSrc, 1);
    gl.uniform1i(P.u.uSep, 2);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.sepTarget.tex);
    gl.enable(gl.SCISSOR_TEST);
    let k = 0, dst = null;
    for (; k * strip < W; k++) {
      const src = this.targets[(k + 1) & 1];
      dst = this.targets[k & 1];
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, src.tex);
      const x0 = Math.max(0, k - 1) * strip;
      gl.scissor(x0, 0, Math.min(W, (k + 1) * strip) - x0, H);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.SCISSOR_TEST);

    if (this.dot !== dot) this.newDots(dot);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(S.prog);
    gl.uniform1i(S.u.uU, 1);
    gl.uniform1i(S.u.uDepth, 0);
    gl.uniform1i(S.u.uPattern, 2);
    gl.uniform3fv(S.u.uPal, this.pal);
    gl.uniform1f(S.u.uDot, dot);
    gl.uniform1i(S.u.uShowDepth, showDepth ? 1 : 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, dst.tex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.pattern);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE0);
    return k;
  }
}
