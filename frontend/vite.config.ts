import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

// The Runtime has no CORS: the browser reaches it through this same-origin proxy.
const runtimeUrl = process.env.COCKPIT_RUNTIME_URL ?? "http://127.0.0.1:8765";
const runtimeProxy: ProxyOptions = {
  target: runtimeUrl,
  changeOrigin: false,
  // SSE: keep the stream open and unbuffered.
  configure: (proxy) => {
    proxy.on("proxyRes", (res) => {
      if (res.headers["content-type"]?.includes("text/event-stream")) {
        res.headers["cache-control"] = "no-cache";
        res.headers["x-accel-buffering"] = "no";
      }
    });
  },
};
const port = Number(process.env.COCKPIT_PORT ?? 5174);

export default defineConfig(({ mode }) => {
  // `vite build --mode demo` produces the public GitHub Pages build: hash routing, base `/ai-fund/`
  // and the in-memory demo dataset. Every other mode keeps talking to the real Runtime.
  const demo = mode === "demo";

  return {
    base: demo ? "/ai-fund/" : "/",
    plugins: [react(), tailwindcss()],
    define: { "import.meta.env.VITE_DEMO": JSON.stringify(demo ? "1" : "") },
    resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
    server: {
      host: "127.0.0.1",
      port,
      strictPort: true,
      proxy: { "/v1": runtimeProxy, "/acct": runtimeProxy },
    },
    preview: {
      host: "127.0.0.1",
      port,
      proxy: { "/v1": runtimeProxy, "/acct": runtimeProxy },
    },
  };
});
