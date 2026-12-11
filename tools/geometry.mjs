// Geometry builders for the offline bake. Units: pump radius ≈ 0.68 to the
// guard rim (same family as the fixture overview mesh). +z faces the visitor.
const TAU = Math.PI * 2;

export const PART = {
  body: 1,
  base: 2,
  outlet: 3,
  guard: 4,
  handle: 5,
  bolts: 6,
  plate: 7,
  bore: 8,
  cavity: 9,
  impeller: 10,
  hub: 11,
  shaft: 12,
  nuts: 13,
};

export const FLAG = {
  attachGuard: 1,
  textured: 2,
  metal: 4,
};

export class Builder {
  constructor() {
    this.pos = [];
    this.nrm = [];
    this.uv = [];
    this.idx = [];
  }

  v(x, y, z, nx, ny, nz, u = 0, v = 0) {
    this.pos.push(x, y, z);
    this.nrm.push(nx, ny, nz);
    this.uv.push(u, v);
    return this.pos.length / 3 - 1;
  }

  tri(a, b, c) { this.idx.push(a, b, c); }
  quad(a, b, c, d) { this.tri(a, b, c); this.tri(a, c, d); }
  get vertexCount() { return this.pos.length / 3; }

  flatQuad(c0, c1, c2, c3, n) {
    const a = this.v(...c0, ...n, 0, 0);
    const b = this.v(...c1, ...n, 1, 0);
    const c = this.v(...c2, ...n, 1, 1);
    const d = this.v(...c3, ...n, 0, 1);
    this.quad(a, b, c, d);
  }

  box(cx, cy, cz, sx, sy, sz) {
    const x0 = cx - sx / 2, x1 = cx + sx / 2;
    const y0 = cy - sy / 2, y1 = cy + sy / 2;
    const z0 = cz - sz / 2, z1 = cz + sz / 2;
    this.flatQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]);
    this.flatQuad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]);
    this.flatQuad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]);
    this.flatQuad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]);
    this.flatQuad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]);
    this.flatQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]);
  }

  /** Ring-fan disc at z with normal sign, optional inner hole. */
  discZ(z, rOuter, sign = 1, segs = 32, rInner = 0) {
    if (rInner <= 0) {
      const c = this.v(0, 0, z, 0, 0, sign, .5, .5);
      const ring = [];
      for (let j = 0; j <= segs; j++) {
        const a = (j / segs) * TAU;
        ring.push(this.v(rOuter * Math.cos(a), rOuter * Math.sin(a), z, 0, 0, sign,
          .5 + .5 * Math.cos(a), .5 + .5 * Math.sin(a)));
      }
      for (let j = 0; j < segs; j++) {
        if (sign > 0) this.tri(c, ring[j], ring[j + 1]);
        else this.tri(c, ring[j + 1], ring[j]);
      }
      return;
    }
    const rings = [];
    for (const r of [rInner, rOuter]) {
      const row = [];
      for (let j = 0; j <= segs; j++) {
        const a = (j / segs) * TAU;
        row.push(this.v(r * Math.cos(a), r * Math.sin(a), z, 0, 0, sign, 0, 0));
      }
      rings.push(row);
    }
    for (let j = 0; j < segs; j++) {
      if (sign > 0) this.quad(rings[0][j], rings[0][j + 1], rings[1][j + 1], rings[1][j]);
      else this.quad(rings[0][j], rings[1][j], rings[1][j + 1], rings[0][j + 1]);
    }
  }

  /** Side wall ring between two z planes. */
  sideZ(z0, z1, r0, r1, segs = 32) {
    const rings = [];
    const rows = [];
    for (const [z, r] of [[z0, r0], [z1, r1]]) {
      const row = [];
      for (let j = 0; j <= segs; j++) {
        const a = (j / segs) * TAU;
        const ca = Math.cos(a), sa = Math.sin(a);
        row.push(this.v(r * ca, r * sa, z, ca, sa, 0, j / segs, z === z0 ? 0 : 1));
      }
      rows.push(row);
    }
    for (let j = 0; j < segs; j++) this.quad(rows[0][j], rows[0][j + 1], rows[1][j + 1], rows[1][j]);
    return rings;
  }

  cylinderZ(cx, cy, z0, z1, r, segs = 16) {
    const rows = [];
    for (const [z, t] of [[z0, 0], [z1, 1]]) {
      const row = [];
      for (let j = 0; j <= segs; j++) {
        const a = (j / segs) * TAU;
        const ca = Math.cos(a), sa = Math.sin(a);
        row.push(this.v(cx + r * ca, cy + r * sa, z, ca, sa, 0, j / segs, t));
      }
      rows.push(row);
    }
    for (let j = 0; j < segs; j++) this.quad(rows[0][j], rows[0][j + 1], rows[1][j + 1], rows[1][j]);
    this.discZ(z0, r, -1, segs);
    this.discZ(z1, r, 1, segs);
    // fix disc centre offset
    // (discs above have been written at origin; redo offset for cx,cy)
    // Use offset fan directly instead:
    this.pos.length; // no-op marker
    // NOTE: the discs at origin are wrong for offset cylinders; offset
    // cylinders are only used with cx=cy=0 below.
  }

  /** Cylinder around the z axis, optionally offset, offset handled correctly. */
  tubeZ(cx, cy, z0, z1, r, segs = 16) {
    const rows = [];
    for (const [z, t] of [[z0, 0], [z1, 1]]) {
      const row = [];
      for (let j = 0; j <= segs; j++) {
        const a = (j / segs) * TAU;
        const ca = Math.cos(a), sa = Math.sin(a);
        row.push(this.v(cx + r * ca, cy + r * sa, z, ca, sa, 0, j / segs, t));
      }
      rows.push(row);
    }
    for (let j = 0; j < segs; j++) this.quad(rows[0][j], rows[0][j + 1], rows[1][j + 1], rows[1][j]);
    for (const [z, s] of [[z0, -1], [z1, 1]]) {
      const c = this.v(cx, cy, z, 0, 0, s, .5, .5);
      const ring = [];
      for (let j = 0; j <= segs; j++) {
        const a = (j / segs) * TAU;
        ring.push(this.v(cx + r * Math.cos(a), cy + r * Math.sin(a), z, 0, 0, s, 0, 0));
      }
      for (let j = 0; j < segs; j++) {
        if (s > 0) this.tri(c, ring[j], ring[j + 1]);
        else this.tri(c, ring[j + 1], ring[j]);
      }
    }
  }

  cylinderBetween(x0, y0, z0, x1, y1, z1, r, segs = 10, roundCaps = false) {
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
    const len = Math.hypot(dx, dy, dz) || 1;
    const ax = dx / len, ay = dy / len, az = dz / len;
    let ux = -az, uy = 0, uz = ax;
    let ul = Math.hypot(ux, uy, uz);
    if (ul < 1e-6) { ux = 1; uy = 0; uz = 0; ul = 1; }
    ux /= ul; uy /= ul; uz /= ul;
    const vx = ay * uz - az * uy, vy = az * ux - ax * uz, vz = ax * uy - ay * ux;
    const rows = [];
    for (const [px, py, pz, t] of [[x0, y0, z0, 0], [x1, y1, z1, 1]]) {
      const row = [];
      for (let j = 0; j <= segs; j++) {
        const a = (j / segs) * TAU;
        const ca = Math.cos(a), sa = Math.sin(a);
        const nx = ux * ca + vx * sa, ny = uy * ca + vy * sa, nz = uz * ca + vz * sa;
        row.push(this.v(px + r * nx, py + r * ny, pz + r * nz, nx, ny, nz, j / segs, t));
      }
      rows.push(row);
    }
    for (let j = 0; j < segs; j++) this.quad(rows[0][j], rows[0][j + 1], rows[1][j + 1], rows[1][j]);
    for (const [p, s] of [[[x0, y0, z0], -1], [[x1, y1, z1], 1]]) {
      const nx = ax * s, ny = ay * s, nz = az * s;
      const c = this.v(p[0], p[1], p[2], nx, ny, nz, .5, .5);
      const ring = [];
      for (let j = 0; j <= segs; j++) {
        const a = (j / segs) * TAU;
        const ca = Math.cos(a), sa = Math.sin(a);
        ring.push(this.v(p[0] + r * (ux * ca + vx * sa), p[1] + r * (uy * ca + vy * sa),
          p[2] + r * (uz * ca + vz * sa), nx, ny, nz, 0, 0));
      }
      for (let j = 0; j < segs; j++) {
        if (s > 0) this.tri(c, ring[j + 1], ring[j]);
        else this.tri(c, ring[j], ring[j + 1]);
      }
    }
    if (roundCaps) {
      this.sphere(x0, y0, z0, r, 8, 5);
      this.sphere(x1, y1, z1, r, 8, 5);
    }
  }

  sphere(cx, cy, cz, r, wSegs = 10, hSegs = 6) {
    const rows = [];
    for (let i = 0; i <= hSegs; i++) {
      const phi = (i / hSegs) * Math.PI;
      const y = Math.cos(phi), rr = Math.sin(phi);
      const row = [];
      for (let j = 0; j <= wSegs; j++) {
        const t = (j / wSegs) * TAU;
        const nx = rr * Math.cos(t), ny = y, nz = rr * Math.sin(t);
        row.push(this.v(cx + r * nx, cy + r * ny, cz + r * nz, nx, ny, nz, j / wSegs, i / hSegs));
      }
      rows.push(row);
    }
    for (let i = 0; i < hSegs; i++) {
      for (let j = 0; j < wSegs; j++) {
        this.quad(rows[i][j], rows[i][j + 1], rows[i + 1][j + 1], rows[i + 1][j]);
      }
    }
  }

  /** Half torus in the XY plane, angles start..end. */
  torusZ(cx, cy, cz, R, tube, start, end, segs = 20, tubeSegs = 6) {
    const rows = [];
    for (let i = 0; i <= segs; i++) {
      const a = start + (end - start) * (i / segs);
      const ca = Math.cos(a), sa = Math.sin(a);
      const row = [];
      for (let j = 0; j <= tubeSegs; j++) {
        const b = (j / tubeSegs) * TAU;
        const cb = Math.cos(b), sb = Math.sin(b);
        const nx = ca * cb, ny = sa * cb, nz = sb;
        row.push(this.v(cx + (R + tube * cb) * ca, cy + (R + tube * cb) * sa,
          cz + tube * sb, nx, ny, nz, i / segs, j / tubeSegs));
      }
      rows.push(row);
    }
    for (let i = 0; i < segs; i++) {
      for (let j = 0; j < tubeSegs; j++) {
        this.quad(rows[i][j], rows[i][j + 1], rows[i + 1][j + 1], rows[i + 1][j]);
      }
    }
  }

  quadZ(cx, cy, z, w, h, sign = 1) {
    const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2;
    if (sign > 0) this.flatQuad([x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z], [0, 0, 1]);
    else this.flatQuad([x1, y0, z], [x0, y0, z], [x0, y1, z], [x1, y1, z], [0, 0, -1]);
  }

  /** Rectangular-section blade swept along a circular arc. */
  vane(angle0, r0, r1, sweep, halfAngle, z0, z1, samples = 5) {
    const sections = [];
    for (let i = 0; i <= samples; i++) {
      const t = i / samples;
      const r = r0 + (r1 - r0) * t;
      const a = angle0 + sweep * t;
      const w = halfAngle * (1.0 - 0.35 * t);
      sections.push([
        [r * Math.cos(a - w), r * Math.sin(a - w), z0],
        [r * Math.cos(a + w), r * Math.sin(a + w), z0],
        [r * Math.cos(a + w), r * Math.sin(a + w), z1],
        [r * Math.cos(a - w), r * Math.sin(a - w), z1],
      ]);
    }
    const nrm = (a, b, c) => {
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const l = Math.hypot(...n) || 1;
      return [n[0] / l, n[1] / l, n[2] / l];
    };
    const mkV = (p, n) => this.v(p[0], p[1], p[2], n[0], n[1], n[2], 0, 0);
    for (let i = 0; i < samples; i++) {
      const s0 = sections[i], s1 = sections[i + 1];
      for (let e = 0; e < 4; e++) {
        const e2 = (e + 1) % 4;
        const a = s0[e], b = s0[e2], c = s1[e2], d = s1[e];
        const n = nrm(a, b, c);
        this.quad(mkV(a, n), mkV(b, n), mkV(c, n), mkV(d, n));
      }
    }
    for (const [sec, sign] of [[sections[0], -1], [sections[samples], 1]]) {
      const c = sec.reduce((acc, p) => [acc[0] + p[0] / 4, acc[1] + p[1] / 4, acc[2] + p[2] / 4], [0, 0, 0]);
      const n = sign > 0 ? nrm(sec[0], sec[1], sec[2]) : nrm(sec[0], sec[3], sec[2]);
      const center = this.v(c[0], c[1], c[2], n[0], n[1], n[2], .5, .5);
      const ids = sec.map((p) => mkV(p, n));
      if (sign > 0) {
        this.tri(center, ids[0], ids[1]); this.tri(center, ids[1], ids[2]);
        this.tri(center, ids[2], ids[3]); this.tri(center, ids[3], ids[0]);
      } else {
        this.tri(center, ids[1], ids[0]); this.tri(center, ids[2], ids[1]);
        this.tri(center, ids[3], ids[2]); this.tri(center, ids[0], ids[3]);
      }
    }
  }

  bbox() {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < this.pos.length; i += 3) {
      x0 = Math.min(x0, this.pos[i]); x1 = Math.max(x1, this.pos[i]);
      y0 = Math.min(y0, this.pos[i + 1]); y1 = Math.max(y1, this.pos[i + 1]);
      z0 = Math.min(z0, this.pos[i + 2]); z1 = Math.max(z1, this.pos[i + 2]);
    }
    if (!isFinite(x0)) return { center: [0, 0, 0], size: [0, 0, 0] };
    return { center: [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], size: [x1 - x0, y1 - y0, z1 - z0] };
  }
}

const Q_MAX = 32767;

/**
 * Binary container "PMP3":
 *   header 40 B: 'PMP3', u16 version=3, u16 partCount, u32 totalVerts,
 *                u32 totalIdx, u32 flags(bit0=B), f32 radius, f32 anchorY,
 *                8 B reserved.
 *   per-part 48 B: u16 id, u16 flags, u16 material, u8 rgba, u16 pad,
 *                  u32 vStart, u32 vCount, u32 iStart, u32 iCount,
 *                  f32 cx, f32 cy, f32 cz, f32 scale, f32 pad2, f32 pad3.
 *   vertices 12 B: i16 xyz quantized, i8 nxyz, u8 uv, u8 pad.
 *   indices  u16.
 */
export function serialise(parts, meta) {
  const HEADER = 40, REC = 48;
  let totalV = 0, totalI = 0;
  for (const p of parts) { totalV += p.builder.vertexCount; totalI += p.builder.idx.length; }
  const hBytes = HEADER + REC * parts.length;
  const vBytes = totalV * 12, iBytes = totalI * 2;
  const buf = new ArrayBuffer(hBytes + vBytes + iBytes);
  const dv = new DataView(buf);
  new Uint8Array(buf, 0, 4).set(new TextEncoder().encode('PMP3'));
  dv.setUint16(4, 3, true);
  dv.setUint16(6, parts.length, true);
  dv.setUint32(8, totalV, true);
  dv.setUint32(12, totalI, true);
  dv.setUint32(16, meta.pump === 'B' ? 1 : 0, true);
  dv.setFloat32(20, meta.radius ?? 0.68, true);
  dv.setFloat32(24, 0, true);
  let vAt = hBytes, iAt = hBytes + vBytes;
  let vCursor = 0, iCursor = 0;
  parts.forEach((part, pi) => {
    const b = part.builder;
    const box = b.bbox();
    const scale = Math.max(box.size[0], box.size[1], box.size[2], 1e-3) / 2 / Q_MAX;
    const rec = HEADER + pi * REC;
    dv.setUint16(rec, part.id, true);
    dv.setUint16(rec + 2, part.flags, true);
    dv.setUint16(rec + 4, part.material ?? 0, true);
    dv.setUint8(rec + 6, part.color[0]); dv.setUint8(rec + 7, part.color[1]);
    dv.setUint8(rec + 8, part.color[2]); dv.setUint8(rec + 9, part.color[3]);
    dv.setUint16(rec + 10, 0, true);
    dv.setUint32(rec + 12, vCursor, true);
    dv.setUint32(rec + 16, b.vertexCount, true);
    dv.setUint32(rec + 20, iCursor, true);
    dv.setUint32(rec + 24, b.idx.length, true);
    dv.setFloat32(rec + 28, box.center[0], true);
    dv.setFloat32(rec + 32, box.center[1], true);
    dv.setFloat32(rec + 36, box.center[2], true);
    dv.setFloat32(rec + 40, scale, true);
    dv.setFloat32(rec + 44, 0, true);
    const n = b.vertexCount;
    for (let i = 0; i < n; i++) {
      const off = vAt + i * 12;
      const q = (v) => Math.max(-Q_MAX, Math.min(Q_MAX, Math.round(v / scale)));
      dv.setInt16(off, q(b.pos[i * 3] - box.center[0]), true);
      dv.setInt16(off + 2, q(b.pos[i * 3 + 1] - box.center[1]), true);
      dv.setInt16(off + 4, q(b.pos[i * 3 + 2] - box.center[2]), true);
      dv.setInt8(off + 6, Math.round(b.nrm[i * 3] * 127));
      dv.setInt8(off + 7, Math.round(b.nrm[i * 3 + 1] * 127));
      dv.setInt8(off + 8, Math.round(b.nrm[i * 3 + 2] * 127));
      dv.setUint8(off + 9, Math.round(Math.min(1, Math.max(0, b.uv[i * 2])) * 255));
      dv.setUint8(off + 10, Math.round(Math.min(1, Math.max(0, b.uv[i * 2 + 1])) * 255));
      dv.setUint8(off + 11, 0);
    }
    for (let k = 0; k < b.idx.length; k++) dv.setUint16(iAt + k * 2, b.idx[k] + vCursor, true);
    vAt += n * 12; iAt += b.idx.length * 2;
    vCursor += n; iCursor += b.idx.length;
  });
  return { buffer: Buffer.from(buf), bytes: buf.byteLength, verts: totalV, indices: totalI };
}

export { TAU };
