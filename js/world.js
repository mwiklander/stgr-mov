'use strict';
// Procedural world: rolling terrain ringed by mountains, a lake with a pier, a forest, a village, an avenue of
// posts leading through an arch into a stone circle with a floating crystal, a windmill and a watch tower.
// Only geometry matters - the stereogram shows nothing but depth - so meshes are bare triangle lists.

const WATER_LEVEL = -1.4;
const SITE = {
  circle: { x: 0, z: -50 },
  village: { x: 58, z: 14 },
  lake: { x: 32, z: -92 },
  windmill: { x: 84, z: -34 },
  tower: { x: -66, z: -72 },
  forest: { x: -58, z: 4 },
};

function mulberry32(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function smoothstep(e0, e1, x) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function terrainHeight(x, z) {
  let h = 1.8 * Math.sin(x * 0.043 + 0.5) * Math.cos(z * 0.039 - 0.3)
        + 1.1 * Math.sin(x * 0.093 + z * 0.051 + 1.7)
        + 0.6 * Math.sin(x * 0.21 - 0.8) * Math.sin(z * 0.17 + 2.1)
        + 0.25 * Math.sin(x * 0.53 + z * 0.41);
  // hill with a flat top for the stone circle
  h += 3.5 * (1 - smoothstep(8, 30, Math.hypot(x - SITE.circle.x, z - SITE.circle.z)));
  // level ground for the village
  const fv = 1 - smoothstep(18, 30, Math.hypot(x - SITE.village.x, z - SITE.village.z));
  h = h * (1 - fv) + 0.4 * fv;
  // lake basin, filled to a flat water surface
  h -= 6 * (1 - smoothstep(12, 34, Math.hypot(x - SITE.lake.x, z - SITE.lake.z)));
  h = Math.max(h, WATER_LEVEL);
  // mountain ring closing the world in
  const r = Math.hypot(x, z), a = Math.atan2(z, x);
  h += smoothstep(115, 175, r) * (30 + 12 * Math.sin(a * 5 + 1) + 7 * Math.sin(a * 11 + 2) + 4 * Math.sin(a * 23));
  return h;
}

// ---- primitive meshes: flat [x,y,z, x,y,z, ...] triangle lists in local space ----

function quadsToTris(p, faces) {
  const o = [];
  for (const f of faces) {
    const [a, b, c, d] = f.map(i => p[i]);
    o.push(...a, ...b, ...c, ...a, ...c, ...d);
  }
  return o;
}

// unit cube centred on the origin
const BOX = quadsToTris(
  [[-.5, -.5, -.5], [.5, -.5, -.5], [.5, .5, -.5], [-.5, .5, -.5], [-.5, -.5, .5], [.5, -.5, .5], [.5, .5, .5], [-.5, .5, .5]],
  [[0, 1, 2, 3], [5, 4, 7, 6], [4, 0, 3, 7], [1, 5, 6, 2], [3, 2, 6, 7], [4, 5, 1, 0]]);

// gable roof: base is the unit square at y=0, ridge along z at y=1
const ROOF = [
  ...quadsToTris([[-.5, 0, -.5], [-.5, 0, .5], [0, 1, .5], [0, 1, -.5]], [[0, 1, 2, 3]]),
  ...quadsToTris([[.5, 0, -.5], [0, 1, -.5], [0, 1, .5], [.5, 0, .5]], [[0, 1, 2, 3]]),
  -.5, 0, -.5, 0, 1, -.5, .5, 0, -.5,
  -.5, 0, .5, .5, 0, .5, 0, 1, .5,
];

// cylinder / cone / truncated cone standing on y=0
function frustum(r0, r1, h, n) {
  const o = [];
  for (let i = 0; i < n; i++) {
    const a0 = i / n * Math.PI * 2, a1 = (i + 1) / n * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    o.push(r0 * c0, 0, r0 * s0, r0 * c1, 0, r0 * s1, r1 * c1, h, r1 * s1);
    if (r1 > 0) {
      o.push(r0 * c0, 0, r0 * s0, r1 * c1, h, r1 * s1, r1 * c0, h, r1 * s0);
      o.push(0, h, 0, r1 * c0, h, r1 * s0, r1 * c1, h, r1 * s1);
    }
  }
  return o;
}

function octahedronFaces() {
  const px = [1, 0, 0], nx = [-1, 0, 0], py = [0, 1, 0], ny = [0, -1, 0], pz = [0, 0, 1], nz = [0, 0, -1];
  return [[px, py, pz], [pz, py, nx], [nx, py, nz], [nz, py, px], [px, pz, ny], [pz, nx, ny], [nx, nz, ny], [nz, px, ny]];
}

const OCTA = octahedronFaces().flat(2);

// lumpy sphere (rocks, tree crowns): subdivided octahedron with smooth radial noise
function blob(rnd, rough) {
  let faces = octahedronFaces();
  const norm = v => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
  const mid = (a, b) => norm([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]);
  for (let level = 0; level < 2; level++) {
    const next = [];
    for (const [a, b, c] of faces) {
      const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      next.push([a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]);
    }
    faces = next;
  }
  const ph = [0, 1, 2, 3].map(() => rnd() * Math.PI * 2);
  const f = 1.5 + rnd() * 1.5;
  const radius = (x, y, z) => 1 + rough * (0.5 * Math.sin(x * f * 2 + ph[0]) * Math.cos(y * f * 2 + ph[1])
    + 0.35 * Math.sin(z * f * 3 + x * 2 + ph[2]) + 0.25 * Math.sin((x + y + z) * f * 4 + ph[3]));
  const o = [];
  for (const face of faces) for (const v of face) { const r = radius(v[0], v[1], v[2]); o.push(v[0] * r, v[1] * r, v[2] * r); }
  return o;
}

function sphere(r, nu, nv) {
  const pt = (i, j) => {
    const u = i / nu * Math.PI * 2, v = j / nv * Math.PI;
    return [r * Math.sin(v) * Math.cos(u), r * Math.cos(v), r * Math.sin(v) * Math.sin(u)];
  };
  const o = [];
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const a = pt(i, j), b = pt(i + 1, j), c = pt(i + 1, j + 1), d = pt(i, j + 1);
    o.push(...a, ...b, ...c, ...a, ...c, ...d);
  }
  return new Float32Array(o);
}

// ---- the world ----

function buildWorld() {
  const rnd = mulberry32(1977);
  const verts = [];
  const colliders = []; // { c: true, x, z, r } circles or { x, z, hw, hd, a } oriented boxes
  const dynamic = [];
  const { translate: T, scale: Sc, rotateY: RY, rotateZ: RZ, chain } = M4;
  const ground = (x, z) => terrainHeight(x, z);

  const transform = (tris, m, out) => {
    for (let i = 0; i < tris.length; i += 3) {
      const x = tris[i], y = tris[i + 1], z = tris[i + 2];
      out.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
    }
  };
  const emit = (tris, ...ms) => transform(tris, chain(M4.identity(), ...ms), verts);
  const circle = (x, z, r) => colliders.push({ c: true, x, z, r });
  const obb = (x, z, hw, hd, a) => colliders.push({ c: false, x, z, hw, hd, a });

  // Guided tour route (closed loop). Scenery is kept off it so the walk is never blocked.
  const tour = [[0, -5], [0, -30], [0, -40], [-3.5, -50], [0, -61], [2, -70], [18, -68], [48, -62], [70, -48], [74, -22],
    [62, -2], [54, 14], [40, 30], [14, 40], [-24, 24], [-48, 10], [-64, -12], [-58, -52], [-40, -74], [-22, -60],
    [-26, -30], [-16, 4], [-10, 30], [0, 36]];
  const distToTour = (x, z) => {
    let best = Infinity;
    for (let i = 0; i < tour.length; i++) {
      const [ax, az] = tour[i], [bx, bz] = tour[(i + 1) % tour.length];
      const dx = bx - ax, dz = bz - az;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz)));
      best = Math.min(best, Math.hypot(x - ax - t * dx, z - az - t * dz));
    }
    return best;
  };

  // terrain
  const SIZE = 190, STEP = 2.5, n = Math.round(2 * SIZE / STEP);
  const hg = new Float32Array((n + 1) * (n + 1));
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) hg[j * (n + 1) + i] = ground(-SIZE + i * STEP, -SIZE + j * STEP);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x0 = -SIZE + i * STEP, z0 = -SIZE + j * STEP, x1 = x0 + STEP, z1 = z0 + STEP;
    const h00 = hg[j * (n + 1) + i], h10 = hg[j * (n + 1) + i + 1], h01 = hg[(j + 1) * (n + 1) + i], h11 = hg[(j + 1) * (n + 1) + i + 1];
    verts.push(x0, h00, z0, x1, h10, z0, x1, h11, z1, x0, h00, z0, x1, h11, z1, x0, h01, z1);
  }

  // avenue of posts from the start towards the hill
  for (let z = 22; z >= -18; z -= 5) {
    for (const x of [-4, 4]) {
      const g = ground(x, z) - 0.3;
      emit(BOX, T(x, g + 1.25, z), Sc(0.35, 2.5, 0.35));
      circle(x, z, 0.3);
    }
  }

  // arch over the path
  {
    const z = -26, g = Math.max(ground(-3.6, z), ground(3.6, z)) - 0.3;
    for (const x of [-3.6, 3.6]) { emit(BOX, T(x, g + 2.6, z), Sc(1.1, 5.2, 1.1)); circle(x, z, 0.7); }
    emit(BOX, T(0, g + 5.65, z), Sc(8.8, 0.9, 1.4));
  }

  // stone circle with lintels, an altar and a floating crystal
  {
    const { x: cx, z: cz } = SITE.circle, top = ground(cx, cz) + 3.4, R = 10;
    for (let i = 0; i < 12; i++) {
      const th = (15 + 30 * i) * Math.PI / 180, x = cx + R * Math.cos(th), z = cz + R * Math.sin(th);
      const a = Math.PI / 2 - th, base = ground(x, z) - 0.5;
      emit(BOX, T(x, (base + top) / 2, z), RY(a), Sc(1.5, top - base, 0.8));
      obb(x, z, 0.75, 0.4, a);
      if (i % 2 === 0) {
        const tm = (30 + 30 * i) * Math.PI / 180, rm = R * Math.cos(15 * Math.PI / 180);
        emit(BOX, T(cx + rm * Math.cos(tm), top + 0.35, cz + rm * Math.sin(tm)), RY(Math.PI / 2 - tm), Sc(6.6, 0.7, 0.9));
      }
    }
    emit(BOX, T(cx, ground(cx, cz) + 0.3, cz), Sc(2.4, 1.2, 1.2));
    obb(cx, cz, 1.2, 0.6, 0);

    const crystal = [];
    transform(OCTA, Sc(1.2, 2.2, 1.2), crystal);
    const moons = [];
    for (let k = 0; k < 3; k++) transform(OCTA, chain(RY(k * Math.PI * 2 / 3), T(3.8, 0, 0), Sc(0.45, 0.7, 0.45)), moons);
    const cy = ground(cx, cz) + 6.5;
    dynamic.push({ verts: new Float32Array(crystal), model: t => chain(T(cx, cy + 0.5 * Math.sin(t * 0.9), cz), RY(t * 0.7)) });
    dynamic.push({ verts: new Float32Array(moons), model: t => chain(T(cx, cy + 0.5 * Math.sin(t * 0.9 + 1), cz), RY(-t * 0.45)) });
  }

  // village: houses in a ring around a well, leaving gaps where the tour passes
  {
    const { x: vx, z: vz } = SITE.village;
    for (let i = 0; i < 9; i++) {
      const th = i * 40 * Math.PI / 180 + (rnd() - 0.5) * 0.25, rr = 15 + rnd() * 3;
      const x = vx + rr * Math.cos(th), z = vz + rr * Math.sin(th);
      const w = 5 + rnd() * 2.5, d = 4 + rnd() * 2, wallH = 2.8 + rnd() * 0.8, roofH = 2 + rnd();
      if (distToTour(x, z) < Math.hypot(w, d) / 2 + 3) continue;
      const a = Math.PI / 2 - th, base = ground(x, z) - 0.3, H = wallH + 0.3;
      emit(BOX, T(x, base + H / 2, z), RY(a), Sc(w, H, d));
      emit(ROOF, T(x, base + H, z), RY(a), Sc(w + 0.7, roofH, d + 0.6));
      emit(BOX, T(x, base + H, z), RY(a), T(w * 0.25, roofH * 0.6, d * 0.15), Sc(0.6, 1.6, 0.6));
      obb(x, z, w / 2, d / 2, a);
    }
    const g = ground(vx, vz) - 0.1;
    emit(frustum(1.3, 1.3, 1.0, 14), T(vx, g, vz));
    for (const dx of [-1.1, 1.1]) emit(BOX, T(vx + dx, g + 1.2, vz), Sc(0.2, 2.4, 0.2));
    emit(ROOF, T(vx, g + 2.4, vz), RY(Math.PI / 2), Sc(1.8, 0.9, 3.0));
    circle(vx, vz, 1.5);
  }

  // windmill; the sails are animated
  {
    const { x, z } = SITE.windmill, g = ground(x, z) - 0.3;
    emit(frustum(3.4, 2.3, 12, 14), T(x, g, z));
    emit(frustum(2.7, 0, 2.6, 14), T(x, g + 12, z));
    circle(x, z, 3.6);
    const face = Math.atan2(-x, -z);
    const sails = [];
    transform(BOX, Sc(1, 1, 1.4), sails);
    for (let k = 0; k < 4; k++) {
      transform(BOX, chain(RZ(k * Math.PI / 2), T(0, 4.6, 0), Sc(1.5, 8, 0.15)), sails);
      transform(BOX, chain(RZ(k * Math.PI / 2), T(-0.9, 4.6, 0), Sc(0.2, 9, 0.25)), sails);
    }
    dynamic.push({ verts: new Float32Array(sails), model: t => chain(T(x, g + 10.5, z), RY(face), T(0, 0, 2.7), RZ(t * 0.5)) });
  }

  // watch tower with battlements
  {
    const { x, z } = SITE.tower, g = ground(x, z) - 0.3;
    emit(frustum(3.8, 3.4, 17, 16), T(x, g, z));
    emit(frustum(4.2, 4.2, 0.6, 16), T(x, g + 17, z));
    for (let k = 0; k < 10; k++) {
      const a = k / 10 * Math.PI * 2;
      emit(BOX, T(x + 3.9 * Math.cos(a), g + 18.1, z + 3.9 * Math.sin(a)), RY(Math.PI / 2 - a), Sc(1.1, 1.0, 0.5));
    }
    emit(frustum(3.2, 0, 6, 16), T(x, g + 17.6, z));
    circle(x, z, 4.2);
  }

  // pier reaching into the lake
  {
    const sx = 22, sz = -71, dx = SITE.lake.x - sx, dz = SITE.lake.z - sz, l = Math.hypot(dx, dz);
    const ux = dx / l, uz = dz / l, a = Math.atan2(ux, uz), len = 14, deck = WATER_LEVEL + 0.7;
    emit(BOX, T(sx + ux * len / 2, deck, sz + uz * len / 2), RY(a), Sc(2.2, 0.25, len));
    for (let s = 0.5; s <= len; s += 3.4) {
      for (const side of [-1.2, 1.2]) {
        const px = sx + ux * s + uz * side, pz = sz + uz * s - ux * side;
        emit(BOX, T(px, deck - 0.4, pz), Sc(0.25, 2.2, 0.25));
      }
    }
  }

  // scattered scenery: forest, lone trees and rocks
  const keepOut = [
    { x: SITE.circle.x, z: SITE.circle.z, r: 16 }, { x: SITE.village.x, z: SITE.village.z, r: 25 },
    { x: SITE.windmill.x, z: SITE.windmill.z, r: 10 }, { x: SITE.tower.x, z: SITE.tower.z, r: 9 }, { x: 0, z: 36, r: 6 },
  ];
  const free = (x, z, r) => {
    if (Math.hypot(x, z) > 118) return false;
    if (terrainHeight(x, z) < WATER_LEVEL + 0.3) return false;
    if (Math.abs(x) < 7 && z > -30 && z < 42) return false;
    for (const k of keepOut) if (Math.hypot(x - k.x, z - k.z) < k.r + r) return false;
    if (distToTour(x, z) < 3.5 + r) return false;
    for (const c of colliders) if (c.c && Math.hypot(x - c.x, z - c.z) < c.r + r + 0.6) return false;
    return true;
  };
  const pine = (x, z, s) => {
    const g = ground(x, z) - 0.2;
    emit(frustum(0.28 * s, 0.18 * s, 2.6 * s, 7), T(x, g, z));
    for (let k = 0; k < 3; k++) emit(frustum((2.4 - k * 0.6) * s, 0, (3.2 - k * 0.5) * s, 9), T(x, g + (2.1 + k * 1.9) * s, z));
    circle(x, z, 0.45);
  };
  const broadleaf = (x, z, s) => {
    const g = ground(x, z) - 0.2;
    emit(frustum(0.32 * s, 0.22 * s, 3.2 * s, 7), T(x, g, z));
    emit(blob(rnd, 0.25), T(x, g + 4.8 * s, z), RY(rnd() * 6), Sc(2.6 * s, 2.2 * s, 2.6 * s));
    circle(x, z, 0.5);
  };
  const tree = (x, z) => { const s = 0.8 + rnd() * 0.6; if (free(x, z, 1)) (rnd() < 0.6 ? pine : broadleaf)(x, z, s); };
  for (let i = 0; i < 260; i++) {
    const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * 42;
    tree(SITE.forest.x + r * Math.cos(a), SITE.forest.z + r * Math.sin(a));
  }
  for (let i = 0; i < 140; i++) tree((rnd() * 2 - 1) * 115, (rnd() * 2 - 1) * 115);
  for (let i = 0; i < 90; i++) {
    const x = (rnd() * 2 - 1) * 115, z = (rnd() * 2 - 1) * 115, s = 0.4 + rnd() * rnd() * 2.2;
    if (!free(x, z, s)) continue;
    emit(blob(rnd, 0.35), T(x, ground(x, z) - s * 0.25, z), RY(rnd() * 6),
      Sc(s * (1 + rnd() * 0.6), s * (0.5 + rnd() * 0.4), s * (1 + rnd() * 0.6)));
    if (s > 0.5) circle(x, z, s * 1.1);
  }

  return { staticVerts: new Float32Array(verts), dynamic, colliders, tour, start: { x: 0, z: 36, yaw: 0 } };
}

// Push a walker of radius r out of every collider and keep them inside the valley.
function collide(world, x, z, r) {
  for (const c of world.colliders) {
    const dx = x - c.x, dz = z - c.z;
    if (Math.abs(dx) > 12 || Math.abs(dz) > 12) continue;
    if (c.c) {
      const d = Math.hypot(dx, dz), min = c.r + r;
      if (d < min && d > 1e-6) { x = c.x + dx / d * min; z = c.z + dz / d * min; }
    } else {
      const cs = Math.cos(c.a), sn = Math.sin(c.a);
      let lx = cs * dx - sn * dz, lz = sn * dx + cs * dz;
      const hw = c.hw + r, hd = c.hd + r;
      if (Math.abs(lx) < hw && Math.abs(lz) < hd) {
        if (hw - Math.abs(lx) < hd - Math.abs(lz)) lx = Math.sign(lx || 1) * hw; else lz = Math.sign(lz || 1) * hd;
        x = c.x + cs * lx + sn * lz;
        z = c.z - sn * lx + cs * lz;
      }
    }
  }
  const d = Math.hypot(x, z);
  if (d > 125) { x *= 125 / d; z *= 125 / d; }
  return [x, z];
}
