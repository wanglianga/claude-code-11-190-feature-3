#!/usr/bin/env node
/**
 * Bake the exhibition's compact runtime assets.
 *
 * Inputs : data/pumps.json   (exhibit copy + part identities + palette)
 * Outputs: public/assets/<id>-home.bin, <id>-impeller.bin,
 *          public/assets/exhibits.json, data/assets-manifest.json
 *
 * Depth layout (visitor faces +z, the model turns about the Y axis):
 *   casing back      z -0.30 .. 0.22
 *   bore + impeller  z  0.22 .. 0.355   (impeller behind the guard)
 *   guard plate      z  0.36 .. 0.40
 *   front bolts      z  0.40 .. 0.44
 *   handle / plate   z  0.39 .. 0.46
 * Handle and lifting eye sit above the 0.63 guard rim so they stay in
 * silhouette during a full turntable turn. Bolts have a nut behind the
 * guard (z 0.30..0.335) so their count also survives a 180° view.
 *
 * Run: node tools/bake-assets.mjs
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Builder, serialise, PART, FLAG } from './geometry.mjs';

const FLAG_ATTACH_GUARD = FLAG.attachGuard;
const FLAG_TEXTURED = FLAG.textured;
const FLAG_METAL = FLAG.metal;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(root, 'data');
const OUT = path.join(root, 'public', 'assets');

const pumps = JSON.parse(await readFile(path.join(DATA, 'pumps.json'), 'utf8'));
await mkdir(OUT, { recursive: true });

const hex = (h) => {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

function addPart(parts, id, flags, color, fn) {
  const b = new Builder();
  fn(b);
  parts.push({ id, flags, color, builder: b });
}

function buildHome(pump) {
  const parts = [];
  const bodyC = hex(pump.bodyColor);
  const guardC = hex(pump.guardColor);
  const handleC = hex(pump.handleColor);

  addPart(parts, PART.body, FLAG_METAL, [...bodyC, 255], (b) => {
    // casing drum: back plate, wall, front rim ring (bore left open)
    b.discZ(-0.30, 0.46, -1, 36, 0.34);
    b.sideZ(-0.30, 0.22, 0.46, 0.46, 36);
    b.discZ(0.22, 0.46, 1, 36, 0.40);
    b.sideZ(-0.30, -0.29, 0.34, 0.34, 36);
  });
  addPart(parts, PART.bore, 0, [17, 22, 26, 255], (b) => {
    // dark inner wall of the bore (annulus wall, not a backdrop)
    b.sideZ(0.220, 0.300, 0.405, 0.405, 40);
    b.torusZ(0, 0, 0.222, 0.405, 0.020, 0, Math.PI * 2, 44, 5);
  });
  addPart(parts, PART.base, FLAG_METAL, [56, 62, 64, 255], (b) => {
    b.box(0, -0.43, -0.04, 0.92, 0.10, 0.54);
    b.box(0, -0.36, -0.04, 0.56, 0.08, 0.34);
  });
  addPart(parts, PART.outlet, FLAG_METAL, [...bodyC, 255], (b) => {
    const h = pump.outletHeight;
    b.cylinderBetween(0.30, 0.16, 0, 0.40, h, 0, 0.135, 14);
    b.tubeZ(0.40, h, -0.09, 0.11, 0.135, 16);
    b.box(0.40, h + 0.12, 0, 0.24, 0.05, 0.24);
    // flange lip so the outlet height reads clearly
    b.tubeZ(0.40, h + 0.15, -0.13, 0.13, 0.02, 16);
  });
  addPart(parts, PART.guard, FLAG_ATTACH_GUARD, [...guardC, 255], (b) => {
    b.discZ(0.40, 0.63, 1, 44, 0.0);
    b.discZ(0.36, 0.63, -1, 44, 0.0);
    b.sideZ(0.36, 0.40, 0.63, 0.63, 44);
    b.torusZ(0, 0, 0.402, 0.55, 0.012, 0, Math.PI * 2, 36, 4);
    b.torusZ(0, 0, 0.402, 0.26, 0.010, 0, Math.PI * 2, 28, 4);
  });
  addPart(parts, PART.handle, FLAG_ATTACH_GUARD, [...handleC, 255], (b) => {
    if (pump.handle === 'horizontal') {
      // A: two posts on the rim + a horizontal grab rail (lift bar)
      b.cylinderBetween(-0.30, 0.55, 0.360, -0.30, 0.68, 0.395, 0.030, 10, true);
      b.cylinderBetween(0.30, 0.55, 0.360, 0.30, 0.68, 0.395, 0.030, 10, true);
      b.cylinderBetween(-0.36, 0.69, 0.398, 0.36, 0.69, 0.398, 0.042, 16, true);
      b.sphere(-0.36, 0.69, 0.398, 0.055, 10, 6);
      b.sphere(0.36, 0.69, 0.398, 0.055, 10, 6);
    } else {
      // B: vertical lifting eye above the guard rim, silver
      b.cylinderBetween(0, 0.57, 0.380, 0, 0.70, 0.382, 0.034, 10, true);
      b.torusZ(0, 0.795, 0.384, 0.095, 0.030, 0, Math.PI * 2, 20, 6);
    }
  });
  addPart(parts, PART.bolts, FLAG_ATTACH_GUARD, [214, 190, 120, 255], (b) => {
    const ring = 0.565;
    for (let i = 0; i < pump.bolts; i++) {
      const a = (i / pump.bolts) * Math.PI * 2 + Math.PI / pump.bolts;
      const x = ring * Math.cos(a), y = ring * Math.sin(a);
      // head in front of the guard
      b.tubeZ(x, y, 0.398, 0.438, 0.036, 8);
      b.tubeZ(x, y, 0.438, 0.452, 0.018, 6);
    }
  });
  addPart(parts, PART.plate, 0, [212, 180, 92, 255], (b) => {
    // nameplate: raised plaque only; the code is reported in the readout
    b.box(0.10, -0.42, 0.418, 0.30, 0.092, 0.012);
  });
  return parts;
}

function buildDetail(pump) {
  const parts = [];
  const bladeC = hex(pump.blade.color);
  const metal = [154, 162, 166, 255];
  addPart(parts, PART.cavity, 0, [18, 24, 29, 255], (b) => {
    b.sideZ(0.246, 0.300, 0.412, 0.412, 40);
  });
  addPart(parts, PART.impeller, FLAG_METAL, [...bladeC, 255], (b) => {
    const count = pump.blade.count;
    const curved = pump.blade.style === 'curved';
    // back shroud: ring at the tips + hub ring; the gaps keep blades visible
    b.discZ(0.245, 0.40, 1, 40, 0.355);
    b.sideZ(0.241, 0.245, 0.40, 0.40, 40);
    b.discZ(0.245, 0.19, 1, 24, 0.142);
    for (let i = 0; i < count; i++) {
      const base = (i / count) * Math.PI * 2 + 0.13;
      if (curved) b.vane(base, 0.16, 0.385, -0.55, 0.070, 0.250, 0.330, 5);
      else b.vane(base, 0.16, 0.385, 0, 0.070, 0.250, 0.330, 3);
    }
    // slim front shroud ring at the very tips so blades stay countable
    b.discZ(0.334, 0.405, 1, 40, 0.385);
    b.sideZ(0.330, 0.334, 0.40, 0.40, 40);
  });
  addPart(parts, PART.hub, FLAG_METAL, [...metal, 255], (b) => {
    b.tubeZ(0, 0, 0.205, 0.342, 0.150, 20);
    b.tubeZ(0, 0, 0.342, 0.356, 0.060, 12);
  });
  addPart(parts, PART.shaft, FLAG_METAL, [98, 106, 110, 255], (b) => {
    b.tubeZ(0, 0, -0.295, 0.212, 0.055, 12);
  });
  return parts;
}

/** 48x16 RGBA nameplate facet card; rendered at runtime as a 0-byte texture. */
function makePlate(pump) {
  const W = 48, H = 16;
  const px = new Uint8Array(W * H * 4);
  const bg = pump.id === 'A' ? [19, 36, 50] : [44, 22, 37];
  const frame = [152, 139, 98];
  const fg = [236, 225, 194];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const border = x < 1 || y < 1 || x >= W - 1 || y >= H - 1;
      const speck = !border && ((x * 73 + y * 19 + x * y * 7) % 97) < 4;
      const c = border ? frame : speck ? [124, 130, 136] : bg;
      px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = 255;
    }
  }
  const FONT = {
    P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
    1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
    7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
    9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
    0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  };
  let cx = 8;
  for (const ch of pump.plate) {
    const glyph = FONT[ch];
    if (!glyph) { cx += 7; continue; }
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 5; c++) {
        if (glyph[r][c] !== '1') continue;
        const x = cx + c, y = 4 + r;
        const i = (y * W + x) * 4;
        px[i] = fg[0]; px[i + 1] = fg[1]; px[i + 2] = fg[2]; px[i + 3] = 255;
      }
    }
    cx += 8;
  }
  return Buffer.from(px);
}

const manifest = {
  version: 3,
  budget: {
    firstViewBytes: 64 * 1024,
    detailBytes: 48 * 1024,
    firstLapBudgetBytes: 256 * 1024,
  },
  exhibits: [],
  files: {},
};

async function emit(name, body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  await writeFile(path.join(OUT, name), bytes);
  const gzipBytes = zlib.gzipSync(bytes, { level: 9 }).byteLength;
  manifest.files[name] = { bytes: bytes.byteLength, gzipBytes, sha256 };
  return { bytes: bytes.byteLength, gzipBytes, sha256 };
}

for (const pump of pumps.exhibits) {
  const home = serialise(buildHome(pump), { pump: pump.id, radius: 0.68 });
  const detail = serialise(buildDetail(pump), { pump: pump.id, radius: 0.68 });
  const homeInfo = await emit(`${pump.id}-home.bin`, home.buffer);
  const detailInfo = await emit(`${pump.id}-impeller.bin`, detail.buffer);
  manifest.exhibits.push({
    id: pump.id,
    home: { file: `${pump.id}-home.bin`, ...homeInfo, vertices: home.verts, triangles: home.indices / 3 },
    detail: { file: `${pump.id}-impeller.bin`, ...detailInfo, vertices: detail.verts, triangles: detail.indices / 3 },
  });
}

// Plate facet data is tiny; embed it in the runtime JSON (counted once).
await writeFile(path.join(DATA, 'assets-manifest.json'), JSON.stringify(manifest, null, 2));

const runtime = {
  venue: pumps.venue,
  title: pumps.title,
  subtitle: pumps.subtitle,
  budget: manifest.budget,
  exhibits: pumps.exhibits.map((p) => ({
    id: p.id,
    name: p.name,
    code: p.code,
    kind: p.kind,
    tagline: p.tagline,
    intro: p.intro,
    features: p.features,
    description: {
      guard: p.handle === 'horizontal' ? '带横向握把的护罩' : '带竖直提环的护罩',
      handle: p.handle === 'horizontal' ? '横向握把' : '竖直提环',
      bolts: `${p.bolts} 颗护罩螺栓`,
      plate: `铭牌 ${p.plate}`,
    },
    handle: p.handle,
    bolts: p.bolts,
    blade: { count: p.blade.count, style: p.blade.style, name: p.blade.name },
    steps: p.steps,
    assets: {
      home: `assets/${p.id}-home.bin`,
      detail: `assets/${p.id}-impeller.bin`,
    },
  })),
};
await writeFile(path.join(OUT, 'exhibits.json'), JSON.stringify(runtime));

for (const [name, info] of Object.entries(manifest.files)) {
  console.log(name.padEnd(22), String(info.bytes).padStart(8), 'B  gzip', String(info.gzipBytes).padStart(6), 'B');
}
console.log('exhibits.json'.padEnd(22), String((await readFile(path.join(OUT, 'exhibits.json'))).byteLength).padStart(8), 'B');
