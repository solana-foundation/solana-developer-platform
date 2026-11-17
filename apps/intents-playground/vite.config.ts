import { defineConfig } from "vite";

// The service, the local wallet, and the surfnet run on their own ports. The dev server forwards
// `/api` to the service, `/wallet` to the wallet, and `/rpc` to the surfnet, so the page needs no
// CORS. The browser's verifier reads only `/rpc`.
// Vite's esbuild compiles the JSX, so the app needs no React plugin.
//
// The page is cross-origin isolated, so the bunker's prover runs its worker pool on shared memory.
// `credentialless` still loads the font's stylesheet from its own origin.
export default defineConfig({
  resolve: { alias: { "@": new URL("./src", import.meta.url).pathname } },
  esbuild: { jsx: "automatic" },
  server: {
    port: 5178,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "credentialless",
    },
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
      "/wallet": {
        target: "http://127.0.0.1:8794",
        rewrite: (path) => path.replace(/^\/wallet/, ""),
      },
      "/rpc": {
        target: "http://127.0.0.1:8899",
        rewrite: (path) => path.replace(/^\/rpc/, ""),
      },
      "/adapter": {
        target: "http://127.0.0.1:8791",
        rewrite: (path) => path.replace(/^\/adapter/, ""),
      },
    },
  },
});
