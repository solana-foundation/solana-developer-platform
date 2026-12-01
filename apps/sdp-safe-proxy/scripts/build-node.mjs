import { build } from "esbuild";

// pino is CommonJS and requires Node builtins at load time; an ESM bundle has no
// `require` of its own, so the banner gives it one.
const banner =
  "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);";

await build({
  entryPoints: ["src/server.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outdir: "dist",
  banner: { js: banner },
});
