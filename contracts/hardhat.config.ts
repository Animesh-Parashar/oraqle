import "dotenv/config";
import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";

const pk = process.env.DEPLOYER_PRIVATE_KEY;

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.28",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true, // transmit() loop needs the IR pipeline for stack depth
      evmVersion: "cancun",
    },
  },
  paths: {
    sources: "./src",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts",
  },
  networks: {
    hardhat: {
      hardfork: "prague", // QoreChain EVM: Shanghai, Cancun and Prague active (EIP-7623 calldata floor applies)
      // ML-DSA-87 observations are ~4.7 KB of calldata each
      blockGasLimit: 30_000_000,
    },
    localhost: { url: "http://127.0.0.1:8545" },
    diana: {
      url: process.env.DIANA_RPC_URL ?? "https://evm-testnet.qore.host",
      chainId: 9800,
      accounts: pk ? [pk] : [],
      // 0.15 uqor/gas = 150 gwei (min 0.1 uqor/gas); override with GAS_PRICE_GWEI
      gasPrice: Number(process.env.GAS_PRICE_GWEI ?? "150") * 1e9,
    },
  },
  gasReporter: {
    enabled: !!process.env.REPORT_GAS,
    currency: "USD",
    outputFile: process.env.REPORT_GAS_FILE,
    noColors: !!process.env.REPORT_GAS_FILE,
  },
  mocha: { timeout: 120_000 },
};

export default config;
