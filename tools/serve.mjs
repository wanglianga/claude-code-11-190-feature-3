#!/usr/bin/env node
/**
 * Host the release directory. Mirrors the fixture's sample_host.py latency
 * semantics so the "disappearing material" cases are realistic: requests for
 * the sibling pump's fragments (B-*) are delayed. Nothing else is special-cased.
 *
 * Usage: node tools/serve.mjs [--port 8765] [--dir release]
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function arg(name, fallback) {
  const args = process.argv.slice(2);
  const eq = args.find((a) => a === `--${name}` ? false : a.startsWith(`--${name}=`));
  if (eq) return eq.split("=").slice(1).join("=");
  const idx = args.indexOf(`--${name}`);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) return args[idx + 1];
  return fallback;
}
const port = Number(arg("port", "8765")) || 8765;
const dir = path.resolve(root, arg("dir", "release"));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".bin": "application/octet-stream",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function delayFor(name) {
  // fixture semantics: B material has extra transfer time; also its rear plate
  if (name.startsWith("B-") && name.endsWith(".bin")) return 320;
  if (name === "B-impeller.bin") return 380;
  return 0;
}

// Compressible types; production static hosts do the same. The exhibit's
// budget counts decoded body bytes, so this only helps transfer latency.
// Cache entries are keyed by content identity (mtime + size) so a rebuild
// never serves a stale bundle from a long-lived server process.
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".bin", ".svg"]);
const gzipCache = new Map();

function gz(file, stat) {
  const key = `${stat.mtimeMs}:${stat.size}`;
  const hit = gzipCache.get(file);
  if (hit && hit.key === key) return hit.packed;
  const raw = fs.readFileSync(file);
  const packed = zlib.gzipSync(raw, { level: 9 });
  gzipCache.set(file, { key, packed });
  return packed;
}

const server = http.createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" });
    res.end();
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === "/") pathname = "/index.html";
  const file = path.join(dir, pathname);
  if (!file.startsWith(dir)) { res.writeHead(403); res.end("forbidden"); return; }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404); res.end("not found"); return; }
    const name = path.basename(file);
    const ext = path.extname(file);
    const go = () => {
      const acceptsGzip = String(req.headers["accept-encoding"] ?? "").includes("gzip");
      const compress = acceptsGzip && COMPRESSIBLE.has(ext);
      const body = compress ? gz(file, stat) : null;
      const headers = {
        "Content-Type": MIME[ext] ?? "application/octet-stream",
        "Content-Length": body ? body.byteLength : stat.size,
        "Cache-Control": "no-cache",
        Vary: "Accept-Encoding",
        // we are the exhibit kiosk's own host; it is meant to be portable
      };
      if (body) headers["Content-Encoding"] = "gzip";
      res.writeHead(200, headers);
      if (req.method === "HEAD") { res.end(); return; }
      if (body) { res.end(body); return; }
      const stream = fs.createReadStream(file);
      stream.on("error", () => { try { res.destroy(); } catch { /* ignore */ } });
      stream.pipe(res);
    };
    const wait = delayFor(name);
    if (wait) setTimeout(go, wait); else go();
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`serving ${dir} at http://127.0.0.1:${port}/`);
});
