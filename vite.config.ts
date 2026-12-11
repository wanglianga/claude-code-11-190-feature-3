import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";

/**
 * Inline the exhibit manifest into index.html so boot needs exactly one
 * fetch (the current pump's home fragment). Keeps the runtime manifest
 * data-driven (same JSON the bake wrote), removes an extra RTT.
 */
function inlineManifest(): Plugin {
  return {
    name: "inline-exhibit-manifest",
    enforce: "pre",
    transformIndexHtml() {
      const file = path.resolve(__dirname, "public/assets/exhibits.json");
      if (!fs.existsSync(file)) return [];
      const json = fs.readFileSync(file, "utf8");
      return [{
        tag: "script",
        attrs: { type: "application/json", id: "exhibits-data" },
        children: json,
        injectTo: "head-prepend",
      }];
    },
  };
}

export default defineConfig({
  plugins: [react(), inlineManifest()],
  build: {
    target: "es2022",
    cssCodeSplit: false,
    assetsInlineLimit: 2048,
    reportCompressedSize: true,
  },
});
