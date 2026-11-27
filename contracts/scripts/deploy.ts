/**
 * Deploy the whole Oraqle stack and write contracts/deployments/<network>.json.
 *
 *   npx hardhat run scripts/deploy.ts --network diana      # qorechain-diana (chainId 9800)
 *   npx hardhat run scripts/deploy.ts --network localhost  # local dry run (mocks, see below)
 *   npx hardhat run scripts/deploy.ts                      # in-process hardhat dry run
 *
 * Deploys: OraqleAggregator (ML-DSA-87, PQ council), ClassicAggregator (ECDSA twin), two QVaults on
 * the ETH/USD feed (one per twin, each with its own QUSD), and OraqleNativeMirror (CrossVM bridge).
 *
 * Environment (all optional except where noted):
 *   DEPLOYER_PRIVATE_KEY   diana deployer key (hardhat.config.ts)
 *   ORAQLE_MNEMONIC        demo mnemonic: reporters = HD idx 2..6, council = idx 7..9 (m/44'/60'/0'/0/i)
 *   REPORTERS, COUNCIL     comma-separated 0x addresses (override the mnemonic)
 *   THRESHOLD=3 SUPER_THRESHOLD=4 COUNCIL_THRESHOLD=2
 *   MAX_OBSERVATION_AGE=300 HEARTBEAT=600 MAX_JUMP_BPS=1000 MAX_STALE=3600
 *   COLLATERAL             ETH/USD vault collateral (diana default: fETH 0x0229…1c28, 18 dec)
 *   COLLATERAL_DECIMALS=18
 *   RECEIPTS_CONTRACT      Native qday-receipts contract for the mirror (default: allowlisted one)
 *   DRY_RUN=1              only print the plan + PQ key preflight, send nothing
 *
 * LOCAL networks (chainId 31337) additionally: deploy MockERC20 "fETH" (faucet), install mock
 * precompiles at 0x…0a01 / 0x…0a02 / 0x…0901, register placeholder 2592-byte keys for every
 * reporter/council address and set MockPqcVerify.acceptAll = true. That makes local dry runs of
 * node/ and app/ possible but is INSECURE BY DESIGN (any signature passes) — local only. The script
 * refuses to install mocks on any other chain id.
 */
import hre, { ethers, network } from "hardhat";
import { mkdirSync, writeFileSync } from "fs";
import path from "path";

const DIANA_CHAIN_ID = 9800n;
const LOCAL_CHAIN_ID = 31337n;
const FETH_DIANA = "0x02292293c13880a26242690eb70a0e42B8E91c28";
const DEFAULT_RECEIPTS = "qor1xjayq5ev55tkzpml9klxwyshr7gdrha0nurha9jhm0f0gdckksgs3gltw8";
const HARDHAT_MNEMONIC = "test test test test test test test test test test test junk";
const PQC_VERIFY = "0x0000000000000000000000000000000000000a01";
const PQC_KEY_STATUS = "0x0000000000000000000000000000000000000a02";
const CROSS_VM_BRIDGE = "0x0000000000000000000000000000000000000901";

const env = (k: string, d?: string) => process.env[k] ?? d;
const envInt = (k: string, d: number) => Number(env(k, String(d)));
const list = (v?: string) => (v ? v.split(",").map((s) => ethers.getAddress(s.trim())) : undefined);
const hd = (mnemonic: string, i: number) => ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, `m/44'/60'/0'/0/${i}`).address;

async function pqStatus(addr: string) {
  const iface = new ethers.Interface(["function pqcKeyStatus(address) view returns (bool,uint8,bytes,bool)"]);
  const ret = await ethers.provider.call({ to: PQC_KEY_STATUS, data: iface.encodeFunctionData("pqcKeyStatus", [addr]) });
  if (ret === "0x") return "precompile INACTIVE (empty return)";
  const [reg, alg, pk, proven] = iface.decodeFunctionResult("pqcKeyStatus", ret);
  const len = ethers.getBytes(pk).length;
  const ok = reg && Number(alg) === 1 && proven && len === 2592;
  return `${ok ? "OK " : "BAD"} registered=${reg} alg=${alg} proven=${proven} keyLen=${len}`;
}

async function installLocalMocks(addrs: string[]) {
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== LOCAL_CHAIN_ID) throw new Error(`refusing to install precompile mocks on chainId ${chainId}`);
  for (const [name, at] of [
    ["MockPqcVerify", PQC_VERIFY],
    ["MockPqcKeyStatus", PQC_KEY_STATUS],
    ["MockCrossVmBridge", CROSS_VM_BRIDGE],
  ] as const) {
    const c = await ethers.deployContract(name);
    await c.waitForDeployment();
    await network.provider.send("hardhat_setCode", [at, await ethers.provider.getCode(await c.getAddress())]);
  }
  const verify = await ethers.getContractAt("MockPqcVerify", PQC_VERIFY);
  await (await verify.setAcceptAll(true)).wait();
  const reg = await ethers.getContractAt("MockPqcKeyStatus", PQC_KEY_STATUS);
  for (const a of addrs) {
    const placeholder = ethers.concat(Array(81).fill(ethers.keccak256(ethers.toUtf8Bytes("local-placeholder:" + a))));
    await (await reg.setKey(a, placeholder, true)).wait();
  }
  console.log("  local mocks installed at 0x…0a01 / 0x…0a02 / 0x…0901 (acceptAll = true, INSECURE, local only)");
}

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  const isLocal = chainId === LOCAL_CHAIN_ID;
  if (!isLocal && chainId !== DIANA_CHAIN_ID) console.warn(`! unexpected chainId ${chainId}`);
  const [signer] = await ethers.getSigners();
  if (!signer && !env("DRY_RUN")) throw new Error("no deployer account: set DEPLOYER_PRIVATE_KEY");
  const deployer = signer ?? { address: ethers.ZeroAddress };

  const mnemonic = env("ORAQLE_MNEMONIC", isLocal ? HARDHAT_MNEMONIC : undefined);
  const reporters = list(env("REPORTERS")) ?? (mnemonic ? [2, 3, 4, 5, 6].map((i) => hd(mnemonic, i)) : undefined);
  const council = list(env("COUNCIL")) ?? (mnemonic ? [7, 8, 9].map((i) => hd(mnemonic, i)) : undefined);
  if (!reporters || !council) throw new Error("set REPORTERS and COUNCIL (comma-separated) or ORAQLE_MNEMONIC");

  const threshold = envInt("THRESHOLD", 3);
  const superThreshold = envInt("SUPER_THRESHOLD", 4);
  const councilThreshold = envInt("COUNCIL_THRESHOLD", 2);
  const feedCfg = {
    enabled: true,
    maxObservationAge: envInt("MAX_OBSERVATION_AGE", 300),
    heartbeat: envInt("HEARTBEAT", 600),
    maxJumpBps: envInt("MAX_JUMP_BPS", 1000),
  };
  const feeds = { "ETH/USD": ethers.id("ETH/USD"), "BTC/USD": ethers.id("BTC/USD") };
  const feedIds = Object.values(feeds);
  const maxStale = envInt("MAX_STALE", 3600);
  const collateralDecimals = envInt("COLLATERAL_DECIMALS", 18);
  const receipts = env("RECEIPTS_CONTRACT", DEFAULT_RECEIPTS)!;

  console.log(`Network ${network.name} (chainId ${chainId}), deployer ${deployer.address}`);
  console.log(`  balance ${ethers.formatEther(await ethers.provider.getBalance(deployer.address))} QOR`);
  console.log(`  reporters (${threshold}/${reporters.length}, super ${superThreshold}):`, reporters);
  console.log(`  council (${councilThreshold}/${council.length}):`, council);

  if (!isLocal) {
    console.log("PQ key preflight (pqcKeyStatus @ 0x…0a02):");
    for (const a of [...reporters, ...council]) console.log(`  ${a}  ${await pqStatus(a)}`);
  }
  if (env("DRY_RUN")) {
    console.log("DRY_RUN set: nothing sent.");
    return;
  }

  const record: Record<string, { address: string; txHash: string; block: number | null }> = {};
  async function deploy(label: string, name: string, args: unknown[]) {
    const c = await ethers.deployContract(name, args);
    const tx = c.deploymentTransaction()!;
    const rc = await tx.wait();
    const address = await c.getAddress();
    record[label] = { address, txHash: tx.hash, block: rc?.blockNumber ?? null };
    console.log(`  ${label.padEnd(18)} ${address}  tx ${tx.hash}`);
    return c;
  }

  let collateral = env("COLLATERAL", isLocal ? undefined : FETH_DIANA);
  if (isLocal) {
    await installLocalMocks([...reporters, ...council]);
    if (!collateral) {
      const m = await deploy("collateral", "MockERC20", ["Fake ETH (local)", "fETH", collateralDecimals]);
      collateral = await m.getAddress();
    }
  }
  collateral = ethers.getAddress(collateral!);

  const oraqle = await deploy("oraqleAggregator", "OraqleAggregator", [
    reporters,
    threshold,
    superThreshold,
    council,
    councilThreshold,
    feedIds,
    [feedCfg, feedCfg],
  ]);
  const classic = await deploy("classicAggregator", "ClassicAggregator", [reporters, threshold, superThreshold, feedIds, [feedCfg, feedCfg]]);
  const vault = await deploy("vault", "QVault", [await oraqle.getAddress(), feeds["ETH/USD"], collateral, collateralDecimals, maxStale, "Oraqle USD", "qUSD"]);
  const classicVault = await deploy("classicVault", "QVault", [
    await classic.getAddress(),
    feeds["ETH/USD"],
    collateral,
    collateralDecimals,
    maxStale,
    "Classic USD (Q-Day demo)",
    "qUSD-classic",
  ]);
  await deploy("nativeMirror", "OraqleNativeMirror", [await oraqle.getAddress(), receipts, feedIds, Object.keys(feeds)]);

  const qusd = await (vault as any).qusd();
  const classicQusd = await (classicVault as any).qusd();

  const out = {
    network: network.name,
    chainId: Number(chainId),
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    contracts: {
      ...record,
      qusd: { address: qusd, deployedBy: "vault" },
      classicQusd: { address: classicQusd, deployedBy: "classicVault" },
      collateral: record.collateral ?? { address: collateral, symbol: "fETH", decimals: collateralDecimals },
    },
    feeds,
    feedConfig: feedCfg,
    params: { threshold, superThreshold, councilThreshold, maxStale, collateralDecimals, priceDecimals: 8, receipts },
    reporters,
    council,
    precompiles: { pqcVerify: PQC_VERIFY, pqcKeyStatus: PQC_KEY_STATUS, crossVmBridge: CROSS_VM_BRIDGE },
    localInsecureMocks: isLocal,
  };
  const dir = path.join(__dirname, "..", "deployments");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${network.name === "diana" ? "diana" : network.name}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.log(`wrote ${path.relative(process.cwd(), file)}`);
  void hre;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
