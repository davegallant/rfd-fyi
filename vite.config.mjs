// Plugins
import Vue from "@vitejs/plugin-vue";

// Utilities
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";
import { fileURLToPath, URL } from "node:url";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const version = readFileSync("VERSION", "utf-8").trim();

const UMAMI_PLACEHOLDER = "<!-- __UMAMI_SCRIPT__ -->";

function escapeAttribute(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Injects the Umami analytics script only when both VITE_UMAMI_URL (script URL)
 * and VITE_UMAMI_WEBSITE_ID are set at build time, and widens the copied
 * Content-Security-Policy in dist/_headers to that script's origin.
 */
function umamiAnalytics() {
  let umami = null;
  let outDir = "dist";

  return {
    name: "rfd-fyi-umami-analytics",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      const env = { ...loadEnv(config.mode, config.envDir ?? config.root, "VITE_UMAMI_"), ...process.env };
      const url = env.VITE_UMAMI_URL?.trim();
      const websiteId = env.VITE_UMAMI_WEBSITE_ID?.trim();
      if (!url || !websiteId) return;
      try {
        const parsedUrl = new URL(url);
        if (!["http:", "https:"].includes(parsedUrl.protocol)) {
          throw new Error("VITE_UMAMI_URL must use http or https");
        }
        umami = { url, websiteId, origin: parsedUrl.origin };
      } catch {
        throw new Error(`VITE_UMAMI_URL must be an absolute HTTP(S) URL: ${url}`);
      }
    },
    transformIndexHtml(html) {
      const script = umami
        ? `<script async defer src="${escapeAttribute(umami.url)}" data-website-id="${escapeAttribute(umami.websiteId)}"></script>`
        : "";
      return html.replace(UMAMI_PLACEHOLDER, script);
    },
    writeBundle() {
      const headersPath = resolve(outDir, "_headers");
      if (!umami || !existsSync(headersPath)) return;
      const headers = readFileSync(headersPath, "utf-8").replace(
        /^(\s*Content-Security-Policy:.*)$/m,
        (line) => line
          .replace(/(script-src [^;]*)/, `$1 ${umami.origin}`)
          .replace(/(connect-src [^;]*)/, `$1 ${umami.origin}`),
      );
      writeFileSync(headersPath, headers);
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    Vue(),
    umamiAnalytics(),
  ],
  define: { "process.env": {}, __APP_VERSION__: JSON.stringify(version) },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("src", import.meta.url)),
    },
    extensions: [".js", ".json", ".jsx", ".mjs", ".ts", ".tsx", ".vue"],
  },
  server: {
    port: 3000,
    proxy: {
      "/topics.json": process.env.VITE_API_ORIGIN || "https://rfd-fyi.pages.dev",
      "/enrichment.json": process.env.VITE_API_ORIGIN || "https://rfd-fyi.pages.dev",
      "/health.json": process.env.VITE_API_ORIGIN || "https://rfd-fyi.pages.dev",
      "/html": process.env.VITE_API_ORIGIN || "https://rfd-fyi.pages.dev",
    },
  },
  build: {
    target: "esnext",
    minify: "terser",
    terserOptions: {
      compress: {
        drop_console: true,
      },
    },
    rollupOptions: {
      output: {
        manualChunks: (id) => {
          if (["dayjs"].some((pkg) => id.includes(`/node_modules/${pkg}/`))) {
            return "vendor";
          }
        },
        chunkFileNames: "js/[name].[hash].js",
        entryFileNames: "js/[name].[hash].js",
        assetFileNames: (assetInfo) => {
          const name = assetInfo.names?.[0] ?? assetInfo.name ?? "";
          const info = name.split(".");
          const ext = info[info.length - 1];
          if (/png|jpe?g|gif|tiff|bmp|ico/i.test(ext)) {
            return `images/[name].[hash][extname]`;
          } else if (/woff|woff2|eot|ttf|otf/i.test(ext)) {
            return `fonts/[name].[hash][extname]`;
          } else if (ext === "css") {
            return `css/[name].[hash][extname]`;
          }
          return `[name].[hash][extname]`;
        },
      },
    },
    chunkSizeWarningLimit: 1000,
    reportCompressedSize: true,
  },
  test: {
    environment: "jsdom",
    include: [
      "src/**/*.{test,spec}.js",
      "functions/**/*.{test,spec}.ts",
      "worker/src/**/*.{test,spec}.ts",
      "tools/**/*.{test,spec}.mjs",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "text-summary", "html", "json-summary"],
      reportsDirectory: "./coverage",
    },
  },
});
