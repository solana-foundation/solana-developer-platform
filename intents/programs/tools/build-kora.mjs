import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";

// biome-ignore lint/security/noSecrets: The value pins the public Kora commit.
const REVISION = "938b9b26be9a991b0ca591d9b20a8a945843915f";
const ROOT = new URL("../..", import.meta.url).pathname;
const SOURCE = `${ROOT}/target/kora`;
const PATCH = `${ROOT}/programs/tools/kora-prefund.patch`;
const run = (binary, args) => execFileSync(binary, args, { cwd: ROOT, stdio: "inherit" });

mkdirSync(`${ROOT}/target`, { recursive: true });
if (!existsSync(`${SOURCE}/.git`)) {
  run("git", [
    "clone",
    "--no-checkout",
    "--depth",
    "1",
    "https://github.com/solana-foundation/kora.git",
    SOURCE,
  ]);
  run("git", ["-C", SOURCE, "fetch", "--depth", "1", "origin", REVISION]);
  run("git", ["-C", SOURCE, "checkout", "--detach", REVISION]);
}

const revision = execFileSync("git", ["-C", SOURCE, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
if (revision !== REVISION) throw new Error(`The local Kora source must be at ${REVISION}`);

try {
  execFileSync("git", ["-C", SOURCE, "apply", "--reverse", "--check", PATCH], { stdio: "ignore" });
} catch {
  run("git", ["-C", SOURCE, "apply", "--check", PATCH]);
  run("git", ["-C", SOURCE, "apply", PATCH]);
}

const cargo = (args) =>
  run("cargo", ["+stable", ...args, "--manifest-path", `${SOURCE}/Cargo.toml`]);
cargo(["test", "--locked", "-p", "kora-lib", "--lib", "reconstruct_create_account_allow_prefund"]);
cargo(["build", "--locked", "-p", "kora-cli"]);
console.log(`Local Kora: ${SOURCE}/target/debug/kora`);
