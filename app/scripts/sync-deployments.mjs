// Copies contract ABIs, deployments and the Q-Day attack log produced by the other
// workspaces into app/public so the static site can fetch them at runtime.
// Missing files are fine: the app falls back to hand-written ABIs / demo mode.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(app, "..");
const outDep = join(app, "public", "deployments");
// Compiled ABIs are snapshotted into src/abi-compiled (bundled at build time).
const outAbi = join(app, "src", "abi-compiled");
const WANT = ["OraqleAggregator", "ClassicAggregator", "QVault", "QUSD"];
mkdirSync(outDep, { recursive: true });
mkdirSync(outAbi, { recursive: true });

const depDirs = ["contracts/deployments", "node/deployments", "deployments"].map((d) => join(root, d));
let copied = 0;
for (const name of ["diana.json", "attack-log.json"]) {
  const src = depDirs.map((d) => join(d, name)).find(existsSync);
  if (src) { cpSync(src, join(outDep, name)); copied++; console.log(`[sync] ${name} <- ${src}`); }
}
const abiDir = join(root, "contracts", "abi");
if (existsSync(abiDir)) {
  for (const name of WANT) {
    const f = join(abiDir, `${name}.json`);
    if (!existsSync(f)) continue;
    const j = JSON.parse(readFileSync(f, "utf8"));
    writeFileSync(join(outAbi, `${name}.json`), JSON.stringify(Array.isArray(j) ? j : j.abi, null, 1));
    copied++;
  }
  console.log(`[sync] ABIs <- ${abiDir}`);
}
if (!copied) console.log("[sync] nothing to sync yet (demo mode will be used)");
