'use strict';
(() => {
  // ---- settings ----

  const PALETTES = [
    { name: 'Rainbow', colors: ['#ff3b30', '#ff9500', '#ffd60a', '#30d158', '#64d2ff', '#0a84ff', '#bf5af2', '#ff375f'] },
    { name: 'Sparse dots on black', colors: ['#000000', '#ff453a', '#ffd60a', '#32d74b', '#0a84ff', '#ffffff'], weights: [10, 1, 1, 1, 1, 1] },
    { name: 'Two colours', colors: ['#e63946', '#1d3557'] },
    { name: 'Black & white', colors: ['#000000', '#ffffff'] },
    { name: 'Forest', colors: ['#1b4332', '#2d6a4f', '#52b788', '#95d5b2', '#d8f3dc', '#6b4f2c', '#a47148'] },
    { name: 'Sunset', colors: ['#03071e', '#370617', '#9d0208', '#dc2f02', '#f48c06', '#ffba08'] },
    { name: 'Pastel', colors: ['#ffadad', '#ffd6a5', '#fdffb6', '#caffbf', '#9bf6ff', '#a0c4ff', '#bdb2ff', '#ffc6ff'] },
  ];
  const MODES = [
    ['world', 'World-anchored (tracked)'],
    ['screen', 'Screen-anchored (classic)'],
    ['random', 'Fresh random every frame'],
    ['smooth', 'Smooth depth (GPU)'],
  ];
  const DEFAULTS = {
    mode: 'world', palette: 0, dot: innerWidth > 1800 ? 3 : 2, period: 140, depth: 0.3, stability: 3,
    renew: 2, refresh: 0, speed: 1, hsr: true, guides: true, depthView: false, panel: true,
  };
  const STORE = 'stgr-mov-settings';
  const S = Object.assign({}, DEFAULTS, (() => {
    try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch (e) { return {}; }
  })());
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* private mode */ } };

  // ---- WebGL depth + motion pass ----

  const view = document.getElementById('view');
  const ctx = view.getContext('2d');
  const gl = document.createElement('canvas').getContext('webgl2', { antialias: false, alpha: false });
  const fail = msg => {
    const e = document.getElementById('error');
    e.textContent = msg;
    e.hidden = false;
    throw new Error(msg);
  };
  if (!gl) fail('This browser has no WebGL2.');
  if (!gl.getExtension('EXT_color_buffer_float')) fail('This browser cannot render to float textures (EXT_color_buffer_float).');

  const Z_NEAR = 1.0, Z_FAR = 220;
  const VS = `#version 300 es
    layout(location = 0) in vec3 aPos;
    uniform mat4 uMVP, uPrevMVP;
    out float vW;
    out vec4 vPrev;
    void main() {
      gl_Position = uMVP * vec4(aPos, 1.0);
      vW = gl_Position.w;
      vPrev = uPrevMVP * vec4(aPos, 1.0);
    }`;
  // r: stereo depth (1 = near, 0 = far/sky) on a log scale; g,b: last frame's pixel position; a: last frame's depth
  const FS = `#version 300 es
    precision highp float;
    in float vW;
    in vec4 vPrev;
    uniform vec2 uRes;
    out vec4 o;
    float depth(float w) {
      return clamp(1.0 - log(max(w, ${Z_NEAR.toFixed(2)}) / ${Z_NEAR.toFixed(2)}) / ${Math.log(Z_FAR / Z_NEAR).toFixed(6)}, 0.0, 1.0);
    }
    void main() {
      float z = depth(vW);
      if (vPrev.w < 0.05) { o = vec4(z, -1e5, -1e5, 0.0); return; }
      vec2 n = vPrev.xy / vPrev.w;
      o = vec4(z, (n.x * 0.5 + 0.5) * uRes.x - 0.5, (0.5 - n.y * 0.5) * uRes.y - 0.5, depth(vPrev.w));
    }`;
  const shader = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) fail(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, shader(gl.VERTEX_SHADER, VS));
  gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) fail(gl.getProgramInfoLog(prog));
  const uMVP = gl.getUniformLocation(prog, 'uMVP');
  const uPrevMVP = gl.getUniformLocation(prog, 'uPrevMVP');
  const uRes = gl.getUniformLocation(prog, 'uRes');

  const mesh = verts => {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    return { vao, count: verts.length / 3 };
  };

  const world = buildWorld();
  const ground = mesh(world.staticVerts);
  const movers = world.dynamic.map(d => Object.assign(mesh(d.verts), { model: d.model, prev: null }));
  const sky = mesh(sphere(900, 24, 12));

  let W = 0, H = 0, scale = 1, fbo = null, fboTex = null, fboDepth = null, pixels = null, image = null, image32 = null, proj = null;
  const sirds = new SirdsPool(Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1)));
  const gpu = new GpuSirds(gl, fail);
  // smooth depth draws straight from the WebGL canvas; the other modes paint dots into the 2D canvas
  gl.canvas.id = 'smooth';
  view.after(gl.canvas);
  const isSmooth = () => S.mode === 'smooth';

  function setup() {
    const smooth = isSmooth(), canvas = smooth ? gl.canvas : view;
    // CSS pixels per canvas pixel: one dot per pixel on the CPU, the screen's own pixels for smooth depth
    scale = smooth ? 1 / Math.min(2, devicePixelRatio || 1) : S.dot;
    W = Math.max(64, Math.floor(innerWidth / scale));
    H = Math.max(48, Math.floor(innerHeight / scale));
    canvas.width = W;
    canvas.height = H;
    canvas.style.width = W * scale + 'px';
    canvas.style.height = H * scale + 'px';
    view.style.display = smooth ? 'none' : 'block';
    gl.canvas.style.display = smooth ? 'block' : 'none';

    if (fbo) { gl.deleteFramebuffer(fbo); gl.deleteTexture(fboTex); gl.deleteRenderbuffer(fboDepth); }
    fboTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, fboTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, W, H);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    fboDepth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, fboDepth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, W, H);
    fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fboTex, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, fboDepth);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) fail('Could not create the float render target.');

    if (smooth) gpu.resize(W, H);
    else {
      pixels = new Float32Array(W * H * 4);
      image = ctx.createImageData(W, H);
      image32 = new Uint32Array(image.data.buffer);
      sirds.resize(W, H);
    }
    proj = M4.perspective(58 * Math.PI / 180, W / H, 0.1, 2000);
    prevVP = null;
    positionGuides();
  }

  // ---- palette ----

  let K = 0, pal32 = null, table = null;
  function buildPalette() {
    const p = PALETTES[S.palette];
    K = p.colors.length;
    pal32 = new Uint32Array(p.colors.map(h => {
      const v = parseInt(h.slice(1), 16);
      return (0xff000000 | ((v & 0xff) << 16) | (v & 0xff00) | (v >> 16)) >>> 0;
    }));
    const w = p.weights || p.colors.map(() => 1), total = w.reduce((a, b) => a + b, 0);
    table = new Uint8Array(256);
    for (let i = 0, c = 0, acc = w[0]; i < 256; i++) {
      while ((i + 0.5) / 256 > acc / total && c < K - 1) acc += w[++c];
      table[i] = c;
    }
    sirds.reset();
    gpu.setPalette(p.colors.map(h => [1, 3, 5].map(i => parseInt(h.substr(i, 2), 16) / 255)), table);
  }

  // ---- camera, input, guided tour ----

  const cam = { x: world.start.x, z: world.start.z, y: 0, yaw: world.start.yaw, pitch: -0.1, v: 0, side: 0, turn: 0 };
  cam.y = terrainHeight(cam.x, cam.z) + 1.7;
  const keys = {};
  let tour = false, tourIdx = 0, time = 0;

  function startTour() {
    let best = 0, bd = Infinity;
    world.tour.forEach(([x, z], i) => { const d = Math.hypot(x - cam.x, z - cam.z); if (d < bd) { bd = d; best = i; } });
    tourIdx = (best + 1) % world.tour.length;
    tour = true;
  }

  function move(dt) {
    let fwd = 0, turn = 0, side = 0;
    if (keys.ArrowUp || keys.KeyW) fwd += 1;
    if (keys.ArrowDown || keys.KeyS) fwd -= 1;
    if (keys.ArrowLeft) turn += 1;
    if (keys.ArrowRight) turn -= 1;
    if (keys.KeyA) side -= 1;
    if (keys.KeyD) side += 1;
    if (fwd || turn || side) tour = false;
    if (tour) {
      const [tx, tz] = world.tour[tourIdx];
      if (Math.hypot(tx - cam.x, tz - cam.z) < 4) tourIdx = (tourIdx + 1) % world.tour.length;
      let err = Math.atan2(-(tx - cam.x), -(tz - cam.z)) - cam.yaw;
      err = Math.atan2(Math.sin(err), Math.cos(err));
      turn = Math.max(-1, Math.min(1, err * 1.5)) * 0.45;
      fwd = 0.5 * Math.max(0.15, 1 - Math.abs(err));
    }
    const run = keys.ShiftLeft || keys.ShiftRight ? 2.2 : 1, ease = Math.min(1, dt * 5);
    cam.v += (fwd * 3.2 * S.speed * run - cam.v) * ease;
    cam.side += (side * 2.4 * S.speed * run - cam.side) * ease;
    cam.turn += (turn * 0.9 * S.speed - cam.turn) * ease;
    cam.yaw += cam.turn * dt;
    const s = Math.sin(cam.yaw), c = Math.cos(cam.yaw);
    [cam.x, cam.z] = collide(world, cam.x + (-s * cam.v + c * cam.side) * dt, cam.z + (-c * cam.v - s * cam.side) * dt, 0.4);
    cam.y += (terrainHeight(cam.x, cam.z) + 1.7 - cam.y) * Math.min(1, dt * 8);
  }

  // ---- frame ----

  let prevVP = null, prevSky = null;
  const stats = { fps: 0, ms: 0, kept: NaN, broken: 0, changed: NaN, renewed: NaN, passes: 0 };

  function render() {
    const { translate: T, chain } = M4;
    const VP = chain(proj, M4.rotateX(-cam.pitch), M4.rotateY(-cam.yaw), T(-cam.x, -cam.y, -cam.z));
    const skyM = T(cam.x, cam.y, cam.z);
    if (!prevVP) { prevVP = VP; prevSky = skyM; }

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, W, H);
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.clearBufferfv(gl.COLOR, 0, [0, -1e5, -1e5, 0]);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(prog);
    gl.uniform2f(uRes, W, H);
    const draw = (m, mvp, prevMvp) => {
      gl.uniformMatrix4fv(uMVP, false, mvp);
      gl.uniformMatrix4fv(uPrevMVP, false, prevMvp);
      gl.bindVertexArray(m.vao);
      gl.drawArrays(gl.TRIANGLES, 0, m.count);
    };
    draw(sky, M4.multiply(VP, skyM), M4.multiply(prevVP, prevSky));
    draw(ground, VP, prevVP);
    for (const m of movers) {
      const model = m.model(time);
      draw(m, M4.multiply(VP, model), M4.multiply(prevVP, m.prev || model));
      m.prev = model;
    }
    if (!isSmooth()) gl.readPixels(0, 0, W, H, gl.RGBA, gl.FLOAT, pixels);
    prevVP = VP;
    prevSky = skyM;
  }

  function paint() {
    if (S.depthView) {
      const z = sirds.z;
      for (let i = 0; i < W * H; i++) { const v = (z[i] * 255) | 0; image32[i] = 0xff000000 | (v << 16) | (v << 8) | v; }
    } else {
      const lab = sirds.lab;
      for (let i = 0; i < W * H; i++) image32[i] = pal32[lab[i]];
    }
    ctx.putImageData(image, 0, 0);
  }

  let last = performance.now();
  async function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    time += dt;
    move(dt);
    render();
    if (isSmooth()) {
      stats.passes = gpu.run(fboTex, { E: 2 * S.period / scale, mu: S.depth, dot: S.dot / scale, hsr: S.hsr, hsrStep: 1 / scale, showDepth: S.depthView });
      stats.fps += ((dt > 0 ? 1 / dt : 0) - stats.fps) * 0.1;
      showStats();
      requestAnimationFrame(frame);
      return;
    }
    const t0 = performance.now(), size = W * H;
    const r = await sirds.run(pixels, {
      mode: S.mode, K, table, hsr: S.hsr, refresh: S.refresh, renew: S.renew,
      E: 2 * S.period / S.dot, mu: S.depth, B: S.stability >= 10 ? 1e9 : S.stability,
    });
    const ms = performance.now() - t0;
    if (size === W * H) paint(); // skip a frame that finished after a resize
    const a = 0.1, ratios = {
      kept: r.nOwn ? r.nKept / r.nOwn : NaN,
      renewed: r.nChains ? r.nRenewed / r.nChains : NaN,
      broken: r.nLinks ? r.nBroken / r.nLinks : 0,
      changed: r.nChanged / r.nPixels,
    };
    stats.fps += ((dt > 0 ? 1 / dt : 0) - stats.fps) * a;
    stats.ms += (ms - stats.ms) * a;
    for (const k in ratios) {
      if (isNaN(ratios[k])) stats[k] = NaN;
      else stats[k] = isNaN(stats[k]) ? ratios[k] : stats[k] + (ratios[k] - stats[k]) * a;
    }
    showStats();
    requestAnimationFrame(frame);
  }

  // ---- UI ----

  const guides = document.getElementById('guides');
  function positionGuides() {
    guides.hidden = !S.guides;
    guides.style.width = S.period + 'px';
  }

  const CONTROLS = [
    { key: 'mode', label: 'Dots', type: 'select', options: MODES, then: modeChanged },
    { key: 'palette', label: 'Colours', type: 'select', options: PALETTES.map((p, i) => [i, p.name]), num: true, then: buildPalette },
    { key: 'stability', label: 'Link strictness', min: 0.5, max: 10, step: 0.25, fmt: v => v >= 10 ? '∞ (never break)' : v.toFixed(2), cpu: true },
    { key: 'renew', label: 'Chain renewal', min: 0, max: 3, step: 0.1, fmt: v => v.toFixed(1) + '×', cpu: true },
    { key: 'refresh', label: 'Dot refresh', min: 0, max: 0.05, step: 0.0025, fmt: v => (v * 100).toFixed(2) + ' %/frame', cpu: true },
    { key: 'period', label: 'Pattern width', min: 70, max: 280, step: 2, fmt: v => v + ' px', then: positionGuides },
    { key: 'depth', label: 'Depth strength', min: 0.1, max: 0.6, step: 0.01, fmt: v => v.toFixed(2) },
    { key: 'dot', label: 'Dot size', min: 1, max: 5, step: 1, fmt: v => v + ' px', then: setup },
    { key: 'speed', label: 'Move speed', min: 0.25, max: 2, step: 0.05, fmt: v => v.toFixed(2) + '×' },
    { key: 'hsr', label: 'Hidden-surface removal', type: 'check' },
    { key: 'guides', label: 'Guide dots', type: 'check', then: positionGuides },
    { key: 'depthView', label: 'Show depth map (cheat)', type: 'check' },
  ];
  const panel = document.getElementById('panel');
  const statsEl = document.getElementById('stats');
  const inputs = {};

  function buildPanel() {
    const box = document.getElementById('controls');
    for (const c of CONTROLS) {
      const row = document.createElement('label');
      row.className = 'row' + (c.type === 'check' ? ' check' : '');
      const name = document.createElement('span');
      name.textContent = c.label;
      let input, out = null;
      if (c.type === 'select') {
        input = document.createElement('select');
        for (const [v, t] of c.options) input.add(new Option(t, v));
      } else if (c.type === 'check') {
        input = document.createElement('input');
        input.type = 'checkbox';
      } else {
        input = document.createElement('input');
        Object.assign(input, { type: 'range', min: c.min, max: c.max, step: c.step });
        out = document.createElement('output');
      }
      const read = () => {
        if (c.type === 'check') S[c.key] = input.checked;
        else if (c.type === 'select') S[c.key] = c.num ? +input.value : input.value;
        else S[c.key] = +input.value;
        if (out) out.textContent = c.fmt(S[c.key]);
        save();
        if (c.then) c.then();
      };
      input.addEventListener('input', read);
      input.addEventListener('change', () => input.blur());
      if (c.type === 'check') row.append(input, name);
      else row.append(name, input);
      if (out) row.append(out);
      box.append(row);
      inputs[c.key] = { c, input, out, row };
    }
    syncPanel();
  }

  function syncPanel() {
    for (const { c, input, out, row } of Object.values(inputs)) {
      row.style.display = c.cpu && isSmooth() ? 'none' : '';
      if (c.type === 'check') input.checked = S[c.key];
      else input.value = S[c.key];
      if (out) out.textContent = c.fmt(S[c.key]);
    }
    panel.hidden = !S.panel;
  }

  const pct = v => isNaN(v) ? '–' : (v * 100).toFixed(1) + '%';
  let statsTick = 0;
  function showStats() {
    if (++statsTick % 10 || panel.hidden) return;
    if (isSmooth()) {
      statsEl.innerHTML = `<b>${stats.fps.toFixed(0)}</b> fps · GPU, ${stats.passes} strip passes · ${W}×${H}${tour ? ' · <b>TOUR</b>' : ''}<br>` +
        'depth is continuous; dots only move where depth changes';
      return;
    }
    statsEl.innerHTML =
      `<b>${stats.fps.toFixed(0)}</b> fps · stereo ${stats.ms.toFixed(1)} ms on ${sirds.threads} thread${sirds.threads > 1 ? 's' : ''} · ${W}×${H}${tour ? ' · <b>TOUR</b>' : ''}<br>` +
      `dots kept <b>${pct(stats.kept)}</b> · links broken <b>${pct(stats.broken)}</b><br>chains renewed ${pct(stats.renewed)} · pixels changed ${pct(stats.changed)}`;
  }

  let wasSmooth = isSmooth();
  function modeChanged() {
    if (isSmooth() !== wasSmooth) { wasSmooth = isSmooth(); setup(); }
    syncPanel();
  }

  function set(key, value) {
    S[key] = value;
    save();
    syncPanel();
    const then = inputs[key] && inputs[key].c.then;
    if (then) then();
  }
  const clamp = (v, c) => Math.min(c.max, Math.max(c.min, Math.round(v / c.step) * c.step));

  addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    keys[e.code] = true;
    const ctl = k => inputs[k].c;
    switch (e.code) {
      case 'Digit1': set('mode', 'world'); break;
      case 'Digit2': set('mode', 'screen'); break;
      case 'Digit3': set('mode', 'random'); break;
      case 'Digit4': set('mode', 'smooth'); break;
      case 'KeyP': set('palette', (S.palette + 1) % PALETTES.length); break;
      case 'KeyT': if (tour) tour = false; else startTour(); break;
      case 'KeyH': set('panel', !S.panel); break;
      case 'KeyV': set('depthView', !S.depthView); break;
      case 'KeyG': set('guides', !S.guides); break;
      case 'KeyR': sirds.reset(); gpu.newDots(); break;
      case 'Minus': set('dot', clamp(S.dot - 1, ctl('dot'))); break;
      case 'Equal': set('dot', clamp(S.dot + 1, ctl('dot'))); break;
      case 'BracketLeft': set('period', clamp(S.period - 4, ctl('period'))); break;
      case 'BracketRight': set('period', clamp(S.period + 4, ctl('period'))); break;
      case 'Comma': set('depth', clamp(S.depth - 0.02, ctl('depth'))); break;
      case 'Period': set('depth', clamp(S.depth + 0.02, ctl('depth'))); break;
      case 'KeyN': set('stability', clamp(S.stability - 0.5, ctl('stability'))); break;
      case 'KeyM': set('stability', clamp(S.stability + 0.5, ctl('stability'))); break;
      default: return;
    }
    e.preventDefault();
  }, true);
  addEventListener('keydown', e => {
    if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
  }, true);
  addEventListener('keyup', e => { keys[e.code] = false; });
  addEventListener('blur', () => { for (const k in keys) keys[k] = false; });
  // A page opened from the Terminal can leave keyboard focus in the browser's address bar.
  const focusHint = document.getElementById('focus');
  const checkFocus = () => { focusHint.hidden = document.hasFocus(); };
  addEventListener('focus', checkFocus);
  addEventListener('blur', checkFocus);
  focusHint.addEventListener('click', () => focus());
  setInterval(checkFocus, 500);
  let resizeTimer = 0;
  addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(setup, 150); });

  buildPanel();
  buildPalette();
  setup();
  requestAnimationFrame(frame);
})();
