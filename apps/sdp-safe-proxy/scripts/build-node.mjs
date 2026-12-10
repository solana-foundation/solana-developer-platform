import { build } from "esbuild";

// pino is CommonJS and requires Node builtins at load time; an ESM bundle has no
// `require` of its own, so the banner gives it one.
const banner =
  "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);";

// The image runs the deployed entry only. The local entry and the plaintext file store it
// wires are for a developer's machine, and the build fails if either reaches the bundle.
const LOCAL_ONLY_MODULES = ["src/local.ts", "src/credentials/local-file.ts"];

const result = await build({
  entryPoints: ["src/server.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outdir: "dist",
  banner: { js: banner },
  metafile: true,
});

const bundled = Object.keys(result.metafile.inputs);
const leaked = LOCAL_ONLY_MODULES.filter((module) => bundled.includes(module));
if (leaked.length > 0) {
  throw new Error(`the deployed bundle contains local-only modules: ${leaked.join(", ")}`);
}
if (!bundled.includes("src/credentials/secret-manager.ts")) {
  throw new Error("the deployed bundle does not contain the Secret Manager credential store");
}
