/**
 * Export contract ABIs to contracts/abi/<Contract>.json (plain ABI arrays) for node/ and app/.
 * Usage: npm run export-abi
 */
import { artifacts } from "hardhat";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";

const CONTRACTS = [
  "OraqleAggregator",
  "ClassicAggregator",
  "QVault",
  "QUSD",
  "OraqleNativeMirror",
  "IQorePQC",
  "IPriceFeed",
  "MockERC20",
];

async function main() {
  const out = path.join(__dirname, "..", "abi");
  mkdirSync(out, { recursive: true });
  for (const name of CONTRACTS) {
    const a = await artifacts.readArtifact(name);
    writeFileSync(path.join(out, `${name}.json`), JSON.stringify(a.abi, null, 2) + "\n");
    console.log(`abi/${name}.json  (${a.abi.length} entries)`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
