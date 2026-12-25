import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const engineDir = path.join(root, "engine");
const binDir = path.join(engineDir, "bin");
fs.mkdirSync(binDir, { recursive: true });

function hasBlood() {
  const r = spawnSync("blood", ["--version"], { encoding: "utf8" });
  return r.status === 0;
}

const native = path.join(binDir, "flatline-engine");
const wasm = path.join(binDir, "flatline-engine.wasm");

if (hasBlood()) {
  const test = spawnSync("blood", ["test"], { cwd: engineDir, stdio: "inherit" });
  if (test.status !== 0) process.exit(test.status || 1);
  const build = spawnSync("blood", ["build", "-o", native], { cwd: engineDir, stdio: "inherit" });
  if (build.status !== 0) process.exit(build.status || 1);
  const wasmBuild = spawnSync(
    "blood",
    ["build", "flatline.main", "--target", "wasm32-wasip1", "-o", wasm],
    { cwd: engineDir, stdio: "inherit" },
  );
  if (wasmBuild.status !== 0) {
    console.warn("Wasm build skipped or failed; native engine is ready.");
  }
} else if (!fs.existsSync(native) && !fs.existsSync(wasm)) {
  console.error("Blood toolchain not found and no prebuilt FLATLINE engine is present.");
  process.exit(1);
} else {
  console.log("Using prebuilt FLATLINE Blood engine artifacts.");
}

if (fs.existsSync(wasm)) {
  fs.copyFileSync(wasm, path.join(root, "public", "flatline-engine.wasm"));
}
