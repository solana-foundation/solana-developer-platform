// Builds the bunker circuits' prover for the browser into `public/prover`: xark-wasm compiled for
// wasm32 (`intents/crates/prover-wasm`), bound by `wasm-bindgen`, and the worker pool that xark-wasm
// ships beside its sources. Cargo runs in `intents/`, so it uses the toolchain that
// `intents/rust-toolchain.toml` pins. `WASM_BINDGEN` names the CLI when it is not on the `PATH`.

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const INTENTS = new URL("../../intents/", import.meta.url).pathname;
const TARGET = "wasm32-unknown-unknown";
const BUILT = `${INTENTS}target/${TARGET}/release/sdp_intents_prover_wasm.wasm`;
const OUT = new URL("./public/prover/", import.meta.url).pathname;
const POOL_FILES = ["pool.mjs", "pool-worker.mjs"];

execFileSync("cargo", ["build", "--release", "-p", "sdp-intents-prover-wasm", "--target", TARGET], {
  cwd: INTENTS,
  stdio: "inherit",
});

mkdirSync(OUT, { recursive: true });
execFileSync(
  process.env.WASM_BINDGEN ?? "wasm-bindgen",
  ["--target", "web", "--out-dir", OUT, "--out-name", "xark_wasm", BUILT],
  { stdio: "inherit" }
);

const metadata = JSON.parse(
  execFileSync("cargo", ["metadata", "--format-version", "1"], {
    cwd: INTENTS,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  })
);
const xark = metadata.packages.find((entry) => entry.name === "xark-wasm");

if (xark === undefined) throw new Error("the workspace does not depend on xark-wasm");

for (const file of POOL_FILES) {
  copyFileSync(`${dirname(xark.manifest_path)}/js/${file}`, `${OUT}${file}`);
}

console.log(`the prover is in ${OUT}`);
