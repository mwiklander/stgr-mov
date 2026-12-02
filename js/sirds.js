'use strict';
/*
 * Single-image random dot stereogram (SIRDS) generator with temporally coherent dots.
 *
 * Each scanline is solved independently:
 *
 *  1. Constraints (Thimbleby, Inglis & Witten 1994). Every 3D point visible to both eyes links a left-eye pixel
 *     and a right-eye pixel that must have the same colour. The links form trees along the row; a fully correct
 *     stereogram gives every tree a single colour. There is only one free colour choice per tree, which is why
 *     the dots can never simply be "painted onto" the world.
 *
 *  2. Votes (world mode). The depth pass also tells us where each pixel's 3D point was on screen last frame and
 *     at what depth. A link looks up the dots that sat at its point's old left-eye and right-eye positions and
 *     votes for their colours on both of its pixels. Points that were hidden last frame do not vote.
 *
 *  3. Colouring. A tree DP (a Potts model) picks the colour of every pixel: ignoring a vote costs its weight,
 *     giving the two ends of a link different colours ("breaking" it) costs B. B = infinity is a perfect
 *     stereogram where whole chains flip colour when history disagrees; a finite B lets a chain split at a
 *     single point instead, which the eye reads as a little noise.
 *
 *  4. Renewal. Whenever a surface gets nearer or further the eyes' pairings shift and chains gather
 *     conflicting history. Majority voting alone then coarsens the pattern into blobs, so chains that lost
 *     dots are re-randomised in proportion to what they lost.
 *
 * Every dot carries a sub-pixel position, so slow motion accumulates instead of being rounded away. A dot
 * carries over into exactly one pixel cell; cells it does not reach start with a fresh dot.
 */
class Sirds {
  constructor() {
    this.W = 0;
    this.H = 0;
  }

  resize(W, H) {
    this.W = W;
    this.H = H;
    const N = W * H, KMAX = 16;
    this.lab = new Uint8Array(N); this.labOld = new Uint8Array(N);
    this.ox = new Float32Array(N); this.oxOld = new Float32Array(N);
    this.oy = new Float32Array(N); this.oyOld = new Float32Array(N);
    this.z = new Float32Array(N); this.zOld = new Float32Array(N);
    this.same = new Int32Array(W);
    this.linkL = new Int32Array(W); this.linkR = new Int32Array(W);
    this.zr = new Float32Array(W); this.sf = new Float32Array(W);
    this.hasChild = new Uint8Array(W);
    this.root = new Int32Array(W);
    this.rOwn = new Float32Array(W); this.rAgree = new Float32Array(W); this.rOy = new Float32Array(W); this.rOyN = new Float32Array(W);
    this.base = new Float32Array(W); this.cost = new Float32Array(W * KMAX);
    this.mins = new Float32Array(W); this.argm = new Uint8Array(W); this.rowLab = new Uint8Array(W);
    this.aC = new Int16Array(W); this.aOx = new Float32Array(W); this.aOy = new Float32Array(W);
    this.bC = new Int16Array(W); this.bOx = new Float32Array(W); this.bOy = new Float32Array(W);
    this.reset();
  }

  reset() {
    this.hasOld = false;
  }

  // make the frame just produced the "old" frame for the next one
  commit() {
    this.hasOld = true;
    [this.lab, this.labOld] = [this.labOld, this.lab];
    [this.ox, this.oxOld] = [this.oxOld, this.ox];
    [this.oy, this.oyOld] = [this.oyOld, this.oy];
    [this.z, this.zOld] = [this.zOld, this.z];
  }

  /*
   * Produce rows y0..y1-1 into lab/ox/oy/z, reading last frame from labOld/oxOld/oyOld/zOld.
   * F: Float32Array RGBA from the depth pass holding just those rows, bottom-up:
   *    r = depth in [0,1] (1 = nearest), g/b = last frame's pixel position, a = last frame's depth.
   * p: { mode: 'world'|'screen'|'random', K, table, E, mu, B, renew, refresh, hsr }
   */
  process(F, p, y0 = 0, y1 = this.H) {
    const W = this.W, H = this.H, K = p.K, E = p.E, mu = p.mu, hsr = p.hsr, table = p.table;
    const mode = p.mode, track = mode === 'world' && this.hasOld;
    const B = mode === 'world' ? p.B : 1e9;
    const refresh = track ? p.refresh : 0;
    const TOL = 0.035, VOTE = 0.5, EPS = 0.05, TIE = 0.01;
    const { same, linkL, linkR, zr, sf, hasChild, root, rOwn, rAgree, rOy, rOyN, base, cost, mins, argm, rowLab, aC, aOx, aOy, bC, bOx, bOy } = this;
    const lab = this.lab, ox = this.ox, oy = this.oy, zCur = this.z;
    const labOld = this.labOld, oxOld = this.oxOld, oyOld = this.oyOld, zOld = this.zOld;
    let nOwn = 0, nKept = 0, nLinks = 0, nBroken = 0, nChanged = 0, nChains = 0, nRenewed = 0;
    const renewGain = p.renew ?? 1;

    // The old dot that has moved into the pixel cell whose centre was at (fx, fy) last frame, or -1. Each dot
    // carries over into just one cell: when a surface is magnified the other cells get fresh dots instead of
    // copies. Sets dotDx/dotDy to the dot's offset from the cell centre.
    let dotDx = 0, dotDy = 0;
    const lookup = (fx, fy) => {
      // dots stay within half a pixel of their own pixel, so the four pixels around (fx, fy) are enough
      const i0 = Math.floor(fx), j0 = Math.floor(fy);
      let best = -1, bd = 0.5;
      for (let j = j0 < 0 ? 0 : j0, j1 = j0 + 1 < H ? j0 + 1 : H - 1; j <= j1; j++) {
        const row = j * W;
        for (let i = i0 < 0 ? 0 : i0, i1 = i0 + 1 < W ? i0 + 1 : W - 1; i <= i1; i++) {
          const k = row + i, dx = i + oxOld[k] - fx, dy = j + oyOld[k] - fy;
          const ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy, d = ax > ay ? ax : ay;
          if (d <= bd) { bd = d; best = k; dotDx = dx; dotDy = dy; }
        }
      }
      return best;
    };
    // was the point at old position (gx, gy) with old depth zp actually visible there?
    const seenBefore = (gx, gy, zp) => {
      if (!(gx > -0.5 && gy > -0.5 && gx < W - 0.5 && gy < H - 0.5)) return false;
      return Math.abs(zOld[Math.round(gy) * W + Math.round(gx)] - zp) < TOL;
    };
    const vote = (x, c, w) => { base[x] += w; cost[x * K + c] -= w; };
    // xorshift32: Math.random is a noticeable cost at one or two calls per pixel
    let seed = (Math.random() * 4294967296) | 1;
    const rand = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
    const randColor = () => table[rand() * 256 | 0];

    for (let y = y0; y < y1; y++) {
      const g = (y1 - 1 - y) * W * 4, ro = y * W;

      // 1. constraints
      for (let x = 0; x < W; x++) {
        const z = F[g + 4 * x];
        zr[x] = z; zCur[ro + x] = z;
        same[x] = x; linkL[x] = -1; hasChild[x] = 0;
      }
      for (let x = 0; x < W; x++) {
        const z = zr[x], s_f = (1 - mu * z) * E / (2 - mu * z);
        sf[x] = s_f;
        // rounding both ends (not the separation) keeps each pixel within half a pixel of its exact eye position
        let left = Math.round(x - s_f * 0.5), right = Math.round(x + s_f * 0.5);
        if (left < 0 || right >= W) continue;
        if (hsr) {
          // is the point hidden from one eye by something nearer?
          const step = 2 * (2 - mu * z) / (mu * E);
          let vis = true, t = 1, zt;
          do {
            if (x - t < 0 || x + t >= W) break;
            zt = z + step * t;
            vis = zr[x - t] < zt && zr[x + t] < zt;
            t++;
          } while (vis && zt < 1);
          if (!vis) continue;
        }
        linkL[x] = left; linkR[x] = right;
        let l = same[left];
        while (l !== left && l !== right) {
          if (l < right) left = l;
          else { same[left] = right; left = right; right = l; }
          l = same[left];
        }
        same[left] = right;
      }
      for (let x = 0; x < W; x++) if (same[x] !== x) hasChild[same[x]] = 1;

      for (let x = W - 1; x >= 0; x--) root[x] = same[x] === x ? x : root[same[x]];

      // 2. votes: cost[x*K+c] collects minus the weight of votes for colour c, base[x] the total weight
      base.fill(0, 0, W);
      cost.fill(0, 0, W * K);
      aC.fill(-1, 0, W);
      bC.fill(-1, 0, W);
      if (track) {
        for (let x = 0; x < W; x++) {
          const L = linkL[x];
          if (L < 0) continue;
          const R = linkR[x], gx = F[g + 4 * x + 1], gy = F[g + 4 * x + 2], zp = F[g + 4 * x + 3];
          if (!seenBefore(gx, gy, zp)) continue;
          if (refresh > 0 && rand() < refresh) continue;
          const sp = (1 - mu * zp) * E / (2 - mu * zp), Lp = gx - sp * 0.5, Rp = gx + sp * 0.5;
          // where the centres of pixels L and R were last frame (they sit a fraction off the exact eye positions)
          let k = lookup(Lp - (x - sf[x] * 0.5 - L), gy);
          if (k >= 0) {
            const c = labOld[k];
            vote(L, c, VOTE); vote(R, c, VOTE);
            aC[L] = c; aOx[L] = dotDx; aOy[L] = dotDy;
          }
          k = lookup(Rp - (x + sf[x] * 0.5 - R), gy);
          if (k >= 0) {
            const c = labOld[k];
            vote(L, c, VOTE); vote(R, c, VOTE);
            bC[R] = c; bOx[R] = dotDx; bOy[R] = dotDy;
          }
        }
        // pixels seen by one eye only just keep following their own point
        for (let x = 0; x < W; x++) {
          if (base[x] > 0 || same[x] !== x || hasChild[x]) continue;
          const gx = F[g + 4 * x + 1], gy = F[g + 4 * x + 2];
          if (!seenBefore(gx, gy, F[g + 4 * x + 3])) continue;
          const k = lookup(gx, gy);
          if (k >= 0) { const c = labOld[k]; vote(x, c, 1); aC[x] = c; aOx[x] = dotDx; aOy[x] = dotDy; }
        }
      }
      for (let x = 0; x < W; x++) {
        // a whisper of noise so ties between colours are broken randomly rather than always towards colour 0
        cost[x * K + randColor()] -= TIE * rand();
        if (base[x] > 0) continue;
        if (mode === 'world') vote(x, randColor(), EPS);
        else if (!hasChild[x]) {
          // leftmost dot of each chain seeds it: a fixed screen pattern, or fresh noise every frame
          let c;
          if (mode === 'screen') {
            let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
            h = Math.imul(h ^ (h >>> 13), 1274126177);
            c = table[(h ^ (h >>> 16)) & 255];
          } else c = randColor();
          vote(x, c, 1);
        }
      }

      // 3. tree DP: children have smaller x than their parent. base[x] is a constant per pixel, so it is left
      //    out of cost[] and only added to the messages a pixel sends to its parent.
      for (let x = 0; x < W; x++) {
        const o = x * K;
        let m = cost[o], a = 0;
        for (let k = 1; k < K; k++) if (cost[o + k] < m) { m = cost[o + k]; a = k; }
        mins[x] = m; argm[x] = a;
        const par = same[x];
        if (par !== x) {
          const po = par * K, b = base[x], mb = m + B;
          for (let k = 0; k < K; k++) { const v = cost[o + k]; cost[po + k] += (v < mb ? v : mb) + b; }
        }
      }
      for (let x = W - 1; x >= 0; x--) {
        const par = same[x];
        let c;
        if (par === x) c = argm[x];
        else {
          const lp = rowLab[par];
          c = cost[x * K + lp] <= mins[x] + B ? lp : argm[x];
          nLinks++;
          if (c !== lp) nBroken++;
        }
        rowLab[x] = c;
      }

      // 4. Renewal. When the eyes' pairings shift (any surface getting nearer or further) a chain gathers votes
      //    from several old chains and the majority wins. Left alone that is a voter model: neighbouring colours
      //    copy each other until the pattern coarsens into blobs with no depth in them. So a chain is
      //    re-randomised with a probability equal to the share of its dots that just lost - fresh randomness
      //    exactly where and as fast as history is being destroyed.
      if (track) {
        rOwn.fill(0, 0, W); rAgree.fill(0, 0, W);
        for (let x = 0; x < W; x++) {
          const a = aC[x], b = bC[x];
          if (a < 0 && b < 0) continue;
          const r = root[x];
          rOwn[r]++;
          if (rowLab[x] === a || rowLab[x] === b) rAgree[r]++;
        }
        for (let x = 0; x < W; x++) {
          if (same[x] !== x) continue;
          if (rOwn[x] > 0) nChains++;
          // rAgree doubles as the new colour of a renewed chain (stored as -1 - colour)
          if (rOwn[x] > 0 && rand() * rOwn[x] < renewGain * (rOwn[x] - rAgree[x])) {
            rAgree[x] = -1 - randColor();
            nRenewed++;
          } else rAgree[x] = 0;
        }
        for (let x = 0; x < W; x++) { const r = rAgree[root[x]]; if (r < 0) rowLab[x] = -1 - r; }
      }

      // output: colours plus each dot's sub-pixel position. All dots of a chain share one vertical offset so the
      // two ends of every link always cross into the next row together.
      rOy.fill(0, 0, W); rOyN.fill(0, 0, W);
      for (let x = 0; x < W; x++) {
        const c = rowLab[x], i = ro + x;
        if (this.hasOld && labOld[i] !== c) nChanged++;
        lab[i] = c;
        if (aC[x] >= 0 || bC[x] >= 0) nOwn++;
        // a dot keeps being tracked even when it changes colour; only pixels that inherited none start centred
        const useA = c === aC[x] || (aC[x] >= 0 && c !== bC[x]);
        if (c === aC[x] || c === bC[x]) nKept++;
        if (useA || bC[x] >= 0) {
          ox[i] = useA ? aOx[x] : bOx[x];
          rOy[root[x]] += useA ? aOy[x] : bOy[x];
          rOyN[root[x]]++;
        } else ox[i] = 0;
      }
      for (let x = 0; x < W; x++) { const r = root[x]; oy[ro + x] = rOyN[r] > 0 ? rOy[r] / rOyN[r] : 0; }
    }

    return { nOwn, nKept, nLinks, nBroken, nChanged, nChains, nRenewed, nPixels: (y1 - y0) * W };
  }
}

/*
 * Runs Sirds over horizontal bands in parallel Web Workers - every row is solved independently. Workers are
 * stateless: each frame one gets its band of the depth pass plus last frame's dots for the band and a margin
 * around it (points rarely move more than a few rows per frame). Without workers everything runs inline.
 */
class SirdsPool {
  constructor(threads) {
    this.workers = [];
    try {
      const src = `'use strict';\n${Sirds}\n(${sirdsWorkerMain})();`;
      const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      for (let i = 0; i < threads; i++) this.workers.push(new Worker(url));
    } catch (e) {
      console.warn('Web Workers unavailable, running single-threaded', e);
      this.workers = [];
    }
    this.inline = this.workers.length ? null : new Sirds();
  }

  get threads() { return Math.max(1, this.workers.length); }

  resize(W, H) {
    this.W = W;
    this.H = H;
    if (this.inline) {
      this.inline.resize(W, H);
      this.lab = this.inline.lab;
      this.z = this.inline.z;
    } else {
      this.lab = new Uint8Array(W * H);
      this.ox = new Float32Array(W * H);
      this.oy = new Float32Array(W * H);
      this.z = new Float32Array(W * H);
    }
    this.hasOld = false;
  }

  reset() {
    this.hasOld = false;
    if (this.inline) this.inline.reset();
  }

  // F: the whole depth pass (rows bottom-up). Resolves with summed counters once this.lab / this.z hold the frame.
  run(F, p) {
    const W = this.W, H = this.H;
    if (this.inline) {
      const s = this.inline, st = s.process(F, p);
      s.commit();
      this.lab = s.labOld;
      this.z = s.zOld;
      return Promise.resolve(st);
    }
    const n = this.workers.length, MARGIN = 24, hasOld = this.hasOld;
    const jobs = this.workers.map((w, i) => new Promise((resolve, reject) => {
      const y0 = Math.floor(H * i / n), y1 = Math.floor(H * (i + 1) / n);
      const oy0 = Math.max(0, y0 - MARGIN), oy1 = Math.min(H, y1 + MARGIN);
      const msg = { W, H, y0, y1, oy0, hasOld, p, F: F.slice((H - y1) * W * 4, (H - y0) * W * 4) };
      const transfer = [msg.F.buffer];
      if (hasOld) {
        for (const k of ['lab', 'ox', 'oy', 'z']) { msg[k] = this[k].slice(oy0 * W, oy1 * W); transfer.push(msg[k].buffer); }
      }
      w.onmessage = e => resolve(e.data);
      w.onerror = e => { e.preventDefault(); reject(e); };
      w.postMessage(msg, transfer);
    }));
    return Promise.all(jobs).then(results => {
      const st = { nOwn: 0, nKept: 0, nLinks: 0, nBroken: 0, nChanged: 0, nChains: 0, nRenewed: 0, nPixels: 1 };
      if (this.W !== W || this.H !== H) return st; // resized while the workers ran
      st.nPixels = 0;
      for (const r of results) {
        for (const k of ['lab', 'ox', 'oy', 'z']) this[k].set(r[k], r.y0 * W);
        for (const k in st) st[k] += r.st[k];
      }
      this.hasOld = true;
      return st;
    }, e => {
      console.warn('Stereogram worker failed, continuing single-threaded', e);
      for (const w of this.workers) w.terminate();
      this.workers = [];
      this.inline = new Sirds();
      this.resize(W, H);
      return this.run(F, p);
    });
  }
}

function sirdsWorkerMain() {
  let s = null;
  self.onmessage = e => {
    const m = e.data, W = m.W;
    if (!s || s.W !== W || s.H !== m.H) { s = new Sirds(); s.resize(W, m.H); }
    s.zOld.fill(-1); // rows outside the margin: nothing was seen there
    if (m.hasOld) {
      const o = m.oy0 * W;
      s.labOld.set(m.lab, o); s.oxOld.set(m.ox, o); s.oyOld.set(m.oy, o); s.zOld.set(m.z, o);
    }
    s.hasOld = m.hasOld;
    const st = s.process(m.F, m.p, m.y0, m.y1);
    const a = m.y0 * W, b = m.y1 * W;
    const out = { y0: m.y0, st, lab: s.lab.slice(a, b), ox: s.ox.slice(a, b), oy: s.oy.slice(a, b), z: s.z.slice(a, b) };
    self.postMessage(out, [out.lab.buffer, out.ox.buffer, out.oy.buffer, out.z.buffer]);
  };
}
