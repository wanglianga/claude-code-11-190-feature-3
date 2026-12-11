// WebGL2 renderer: Y-axis turntable, per-part draw calls, guard hinge,
// selection tint, projection-based picking, presented-frame counter.

import { type MeshContainer, type PartRecord } from "./mesh";

export type Step = 0 | 1 | 2;

export const FLAG_ATTACH_GUARD = 1;
export const FLAG_METAL = 4;

export interface RenderResources {
  home: MeshContainer;
  detail: MeshContainer;
}

export interface RenderState {
  model: "A" | "B";
  step: Step;
  angle: number;
  guardOpen: number; // 0..1
  presence: number; // 0..1 fade-in
  selectedPart?: number;
  focus: number; // 0..1
}

const VERT = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec2 aUv;
uniform mat4 uMVP;
uniform mat4 uModel;
uniform float uAngle;
uniform vec3 uOffset;
uniform float uScale;
out vec3 vNormal;
out vec3 vWorld;
out vec3 vEye;
void main() {
  vec3 local = aPos * uScale + uOffset;
  vec3 lp = (uModel * vec4(local, 1.0)).xyz;
  vec3 ln = mat3(uModel) * aNormal;
  float c = cos(uAngle), s = sin(uAngle);
  mat3 ry = mat3(vec3(c, 0.0, -s), vec3(0.0, 1.0, 0.0), vec3(s, 0.0, c));
  vec3 p = ry * lp;
  vWorld = p;
  vNormal = ry * ln;
  gl_Position = uMVP * vec4(p, 1.0);
}`;

const FRAG = `#version 300 es
precision mediump float;
uniform vec3 uColor;
uniform float uAlpha;
uniform float uPresence;
uniform float uSelected;
uniform float uMetal;
uniform vec3 uEye;
in vec3 vNormal;
in vec3 vWorld;
out vec4 outColor;
void main() {
  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) n = -n;
  vec3 lightDir = normalize(vec3(-0.45, 0.78, 0.75));
  float diffuse = max(dot(n, lightDir), 0.0);
  vec3 viewDir = normalize(uEye - vWorld);
  float spec = pow(max(dot(reflect(-lightDir, n), viewDir), 0.0), 28.0) * (0.16 + 0.35 * uMetal);
  float rim = pow(1.0 - max(abs(dot(n, viewDir)), 0.0), 3.0) * 0.28;
  vec3 lit = uColor * (0.30 + 0.74 * diffuse) + vec3(spec) + rim * uColor;
  if (uSelected > 0.5) lit = mix(lit, vec3(1.0, 0.40, 0.72), 0.62);
  outColor = vec4(lit, uAlpha * uPresence);
}`;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error("shader compile: " + gl.getShaderInfoLog(sh));
  }
  return sh;
}

function perspective(fovY: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovY / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function lookAt(eye: number[], target: number[]): Float32Array {
  const zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
  const zl = Math.hypot(zx, zy, zz) || 1;
  const z = [zx / zl, zy / zl, zz / zl];
  const up = [0, 1, 0];
  let x = [up[1] * z[2] - up[2] * z[1], up[2] * z[0] - up[0] * z[2], up[0] * z[1] - up[1] * z[0]];
  const xl = Math.hypot(x[0], x[1], x[2]) || 1;
  x = [x[0] / xl, x[1] / xl, x[2] / xl];
  const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  return new Float32Array([
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -(x[0] * eye[0] + x[1] * eye[1] + x[2] * eye[2]),
    -(y[0] * eye[0] + y[1] * eye[1] + y[2] * eye[2]),
    -(z[0] * eye[0] + z[1] * eye[1] + z[2] * eye[2]),
    1,
  ]);
}

function mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      out[i * 4 + j] =
        a[0 + j] * b[i * 4 + 0] + a[4 + j] * b[i * 4 + 1] +
        a[8 + j] * b[i * 4 + 2] + a[12 + j] * b[i * 4 + 3];
    }
  }
  return out;
}

function translation(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}



function pivot(M: Float32Array, px: number, py: number, pz: number): Float32Array {
  return mul(translation(px, py, pz), mul(M, translation(-px, -py, -pz)));
}

function rotationZ(rad: number): Float32Array {
  const c = Math.cos(rad), s = Math.sin(rad);
  return new Float32Array([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function transformPoint(m: Float32Array, x: number, y: number, z: number): [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
    m[3] * x + m[7] * y + m[11] * z + m[15],
  ];
}

function partHidden(state: RenderState, part: PartRecord, detail: MeshGpu | undefined) {
  const open = state.guardOpen;
  if (part.id >= 8) {
    return !(detail && (state.step > 0 || open > 0.55));
  }
  if (part.id === 7 && open > 0.5) return true;
  return false;
}

interface MeshGpu {
  vao: WebGLVertexArrayObject;
  indexBuffer: WebGLBuffer;
  parts: PartRecord[];
  /** GPU-side bytes (vertex + index buffers) for recovery accounting. */
  gpuBytes: number;
}

function makeGpu(gl: WebGL2RenderingContext, mesh: MeshContainer): MeshGpu {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, mesh.vertexBytes, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.SHORT, false, 12, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.BYTE, true, 12, 6);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 2, gl.UNSIGNED_BYTE, true, 12, 9);
  const indexBuffer = gl.createBuffer()!;
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  const parts = [...mesh.parts].sort((a, b) => a.vertexStart - b.vertexStart);
  const gpuBytes = mesh.vertexBytes.byteLength + mesh.indices.byteLength;
  return { vao, indexBuffer, parts, gpuBytes };
}

export interface RendererHooks {
  /** Context was just lost (event already preventDefaulted). */
  onLost?: () => void;
  /** Context restored and GPU buffers rebuilt from the CPU copies. */
  onRestored?: () => void;
}

export class Renderer {
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private u: Record<string, WebGLUniformLocation | null> = {};
  private meshes = new Map<string, MeshGpu>();
  private frames = 0;
  private lost = false;
  private loseExt: WEBGL_lose_context | null = null;
  private resources: { home: MeshContainer; detail?: MeshContainer } | undefined;
  private hooks: RendererHooks;

  constructor(public canvas: HTMLCanvasElement, hooks: RendererHooks = {}) {
    this.hooks = hooks;
    const gl = canvas.getContext("webgl2", {
      antialias: true,
      alpha: false,
      depth: true,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    });
    if (!gl) throw new Error("此设备不支持 WebGL2");
    this.gl = gl;
    this.program = this.buildProgram();
    this.initGlState();
    // Warm the GL pipeline with the same program on a tiny scratch draw so the
    // first visible frame does not pay first-draw stalls (SwiftShader/lavapipe
    // emulation in CI pays ~1s otherwise; real kiosk GPUs are unaffected).
    try {
      gl.useProgram(this.program);
      gl.viewport(0, 0, 1, 1);
      gl.drawArrays(gl.POINTS, 0, 0);
      gl.finish();
      gl.viewport(0, 0, canvas.width || 1, canvas.height || 1);
    } catch { /* ignore */ }
    this.loseExt = gl.getExtension("WEBGL_lose_context");
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.lost = true;
      this.hooks.onLost?.();
    });
    canvas.addEventListener("webglcontextrestored", () => {
      this.lost = false;
      this.program = this.buildProgram();
      // A restored context comes back with DEFAULT state: every enable,
      // depth/cull mode and the clear color must be re-applied, or the next
      // frame draws unculled, unordered and on the wrong background.
      this.initGlState();
      // All GPU objects (VAOs, buffers, textures) were destroyed with the
      // context; drop the cached handles so upload() recreates them from the
      // CPU-resident mesh data.
      this.meshes.clear();
      if (this.resources) this.upload(this.resources);
      this.hooks.onRestored?.();
    });
  }

  /** One-time GL state; also re-applied after every context restore. */
  private initGlState() {
    const gl = this.gl;
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.clearColor(0.043, 0.072, 0.094, 1);
  }

  private buildProgram(): WebGLProgram {
    const gl = this.gl;
    const vs = compile(gl, gl.VERTEX_SHADER, VERT);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error("program link: " + gl.getProgramInfoLog(program));
    }
    for (const name of ["uMVP", "uModel", "uAngle", "uOffset", "uColor", "uAlpha", "uPresence", "uSelected", "uMetal", "uEye", "uScale"]) {
      this.u[name] = gl.getUniformLocation(program, name);
    }
    return program;
  }

  get contextLost(): boolean {
    return this.lost;
  }

  /** Test hook: force a real context loss/restore like the exhibit sample. */
  loseContext() { this.loseExt?.loseContext(); }
  restoreContext() { this.loseExt?.restoreContext(); }

  upload(resources: { home: MeshContainer; detail?: MeshContainer }) {
    const gl = this.gl;
    if (this.lost) { this.resources = resources; return; }
    this.resources = resources;
    const pump = resources.home.pump;
    if (!this.meshes.has(pump + ":home")) this.meshes.set(pump + ":home", makeGpu(gl, resources.home));
    if (resources.detail && !this.meshes.has(pump + ":detail")) {
      this.meshes.set(pump + ":detail", makeGpu(gl, resources.detail));
    }
    for (const key of [...this.meshes.keys()]) {
      if (!key.startsWith(pump + ":")) this.meshes.delete(key);
    }
  }

  ready(model: "A" | "B") {
    return this.meshes.has(model + ":home");
  }

  frameCount() {
    return this.frames;
  }

  /** GPU-side bytes currently held for the uploaded fragments. */
  gpuBytesNow(): number {
    let total = 0;
    for (const mesh of this.meshes.values()) total += mesh.gpuBytes;
    return total;
  }

  /**
   * Draw one frame synchronously and read back the presented pixels. Used by
   * the acceptance harness to prove the frame after a restore matches the
   * frame before the loss (same parts, same orientation). readPixels runs in
   * the same task as the draw, so preserveDrawingBuffer=false stays valid.
   */
  captureFrame(state: RenderState): { width: number; height: number; hash: string; pixels: Uint8Array } | undefined {
    if (!this.draw(state)) return undefined;
    const gl = this.gl;
    const width = this.canvas.width;
    const height = this.canvas.height;
    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    // FNV-1a over the full frame; cheap enough at kiosk resolutions.
    let hash = 0x811c9dc5;
    for (let i = 0; i < pixels.length; i++) {
      hash ^= pixels[i];
      hash = Math.imul(hash, 0x01000193);
    }
    return { width, height, hash: (hash >>> 0).toString(16).padStart(8, "0"), pixels };
  }

  private camera(focus: number) {
    const eye = [0, 0.30 - 0.06 * focus, 3.30 - 0.85 * focus];
    const target = [0, 0.02, 0.10];
    const view = lookAt(eye, target);
    const aspect = Math.max(0.5, this.canvas.clientWidth / Math.max(1, this.canvas.clientHeight));
    const proj = perspective(0.70, aspect, 0.3, 12);
    return { view, mvp: mul(proj, view), eye };
  }

  /** Project the visible part anchors to CSS pixel space for hit testing. */
  projectParts(state: RenderState, focus: number): { part: PartRecord; x: number; y: number; z: number; visible: boolean }[] {
    const home = this.meshes.get(state.model + ":home");
    const detail = this.meshes.get(state.model + ":detail");
    if (!home) return [];
    const { mvp } = this.camera(focus);
    const bounds = this.canvas.getBoundingClientRect();
    const c = Math.cos(state.angle), s = Math.sin(state.angle);
    const out: { part: PartRecord; x: number; y: number; z: number; visible: boolean }[] = [];
    const gm = this.guardMatrix(state.guardOpen);
    const push = (part: PartRecord, guardMoved: boolean) => {
      const localX = part.cx, localY = part.cy, localZ = part.cz;
      // Y rotation first, then guard transform (guard motion is in world)
      const rx = c * localX + s * localZ;
      const rz = -s * localX + c * localZ;
      let x = rx, y = localY, z = rz;
      if (guardMoved) {
        const [tx, ty, tz, tw] = transformPoint(gm, x, y, z);
        x = tx / tw; y = ty / tw; z = tz / tw;
      }
      const clip = transformPoint(mvp, x, y, z);
      if (clip[3] <= 0) return;
      const ndcX = clip[0] / clip[3], ndcY = clip[1] / clip[3], ndcZ = clip[2] / clip[3];
      out.push({
        part,
        x: bounds.left + (ndcX * 0.5 + 0.5) * bounds.width,
        y: bounds.top + (0.5 - ndcY * 0.5) * bounds.height,
        z: ndcZ,
        visible: Math.abs(ndcX) <= 1.05 && Math.abs(ndcY) <= 1.05,
      });
    };
    const guardMoved = state.guardOpen > 0.02;
    for (const part of home.parts) push(part, guardMoved && (part.flags & FLAG_ATTACH_GUARD) !== 0);
    const showImpeller = state.step > 0 || state.guardOpen > 0.55;
    if (showImpeller && detail) for (const part of detail.parts) push(part, false);
    return out;
  }

  private guardMatrix(open: number): Float32Array {
    // "向右移开": the hatch slides right and swings about its right-hand hinge
    // in the plane of the guard, ending outside the impeller silhouette.
    // hinged at the rim; opens ~115° and only lifts a touch, so the door's
    // hinge edge stays attached to the casing at every turntable angle.
    const angle = 2.00 * open;
    return mul(translation(0.0, 0.12 * open, 0.02 * open),
      pivot(rotationZ(-angle), 0.635, 0.0, 0.0));
  }

  /** Projected hit test: nearest visible part whose anchor is inside its
   *  projected anchor radius. Returns the part record or undefined. */
  pick(state: RenderState, clientX: number, clientY: number): PartRecord | undefined {
    const anchors = this.projectParts(state, state.focus);
    let best: { part: PartRecord; d: number } | undefined;
    const detail = this.meshes.get(state.model + ":detail");
    const radiusFor = (part: PartRecord) => {
      if (part.id === 10) return 150;
      if (part.id === 4 || part.id === 5 || part.id === 6) return 120;
      if (part.id === 1 || part.id === 8) return 90;
      return 46;
    };
    for (const anchor of anchors) {
      if (!anchor.visible) continue;
      if ((partHidden(state, anchor.part, detail))) continue;
      const d = Math.hypot(clientX - anchor.x, clientY - anchor.y);
      if (d > radiusFor(anchor.part)) continue;
      if (!best || d < best.d) best = { part: anchor.part, d };
    }
    return best?.part;
  }

  draw(state: RenderState): boolean {
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) return false;
    const home = this.meshes.get(state.model + ":home");
    const detail = this.meshes.get(state.model + ":detail");
    if (!home) return false;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const focus = Math.max(0, Math.min(1, state.focus));
    const { mvp, eye } = this.camera(focus);

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.u.uMVP, false, mvp);
    gl.uniform3f(this.u.uEye, eye[0], eye[1], eye[2]);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const open = Math.max(0, Math.min(1, state.guardOpen));
    const guardM = this.guardMatrix(open);
    const guardMoved = open > 0.02;
    const showInternals = detail !== undefined && (state.step > 0 || open > 0.55);
    const presence = state.presence;

    const drawMesh = (mesh: MeshGpu, isDetail: boolean) => {
      gl.bindVertexArray(mesh.vao);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indexBuffer);
      for (const part of mesh.parts) {
        if (isDetail && !showInternals) continue;
        if (isDetail && state.step === 0 && open < 0.55) continue;
        const attached = (part.flags & FLAG_ATTACH_GUARD) !== 0;
        let model: Float32Array;
        if (isDetail) {
          model = translation(0, 0, 0);
        } else if (attached && guardMoved) {
          model = guardM;
        } else {
          model = translation(0, 0, 0);
        }
        // the nameplate plaque lives on the guard
        if (part.id === 7 && guardMoved) model = guardM;
        // o-ring/bolts on the guard ring move with the guard
        if ((part.flags & FLAG_ATTACH_GUARD) !== 0 && guardMoved) model = guardM;

        gl.uniformMatrix4fv(this.u.uModel, false, model);
        gl.uniform1f(this.u.uAngle, state.angle);
        gl.uniform3f(this.u.uOffset, part.cx, part.cy, part.cz);
        gl.uniform1f(this.u.uScale, part.scale);
        gl.uniform3f(this.u.uColor, part.color[0] / 255, part.color[1] / 255, part.color[2] / 255);
        gl.uniform1f(this.u.uAlpha, part.color[3] / 255);
        gl.uniform1f(this.u.uPresence, presence);
        gl.uniform1f(this.u.uSelected, state.selectedPart === part.id ? 1 : 0);
        gl.uniform1f(this.u.uMetal, (part.flags & FLAG_METAL) !== 0 ? 1 : 0);
        gl.drawElements(gl.TRIANGLES, part.indexCount, gl.UNSIGNED_SHORT, part.indexStart * 2);
      }
      gl.bindVertexArray(null);
    };

    drawMesh(home, false);
    if (detail) drawMesh(detail, true);

    this.frames += 1;
    (window as unknown as { __pumpFrames?: number }).__pumpFrames = this.frames;
    return true;
  }
}
