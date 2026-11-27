#!/usr/bin/env -S npx tsx
/**
 * oraqle <command>
 *   accounts [--new]                         role table (role, HD index, qor1, 0x); --new prints a fresh mnemonic
 *   prices [--reporter i]                    fetch ETH/USD + BTC/USD from all 7 sources (or reporter i's subset)
 *   reporter --index i [--port 70i0] [--aggregator 0x..] [--classic 0x..]
 *   transmitter [--once] [--rounds N] [--force] [--dry-run] [--no-classic]
 *       --once: one pass over all feeds (transmit only if heartbeat/deviation due), then exit
 *       --rounds N: keep polling until N rounds have been transmitted, then exit (demo bursts)
 *       --force: one pass that transmits a round for every feed regardless of heartbeat
 *   up [--dry-run] [--no-transmitter] [--no-classic]
 */
import { generateMnemonic } from "@qorechain/sdk";
import type { Address } from "viem";
import { FEEDS, reporterPort } from "./config.js";
import { ROLES, allRoles } from "./accounts.js";
import { SOURCE_NAMES, fetchQuote, formatPrice, reporterPrice, subsetFor } from "./sources.js";

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };

async function main() {
  switch (cmd) {
    case "accounts": {
      if (flag("new")) {
        console.log("# throwaway TESTNET demo mnemonic — put it in node/.env as ORAQLE_MNEMONIC; never commit it");
        console.log(`ORAQLE_MNEMONIC="${generateMnemonic(256)}"`);
        return;
      }
      const rs = await allRoles();
      console.log(`${"role".padEnd(12)}${"idx".padEnd(5)}${"qor1 (native)".padEnd(46)}${"0x (EVM)".padEnd(44)}needs`);
      for (const r of rs) console.log(`${r.role.padEnd(12)}${String(r.index).padEnd(5)}${r.acc.cosmos.padEnd(46)}${r.acc.evm.padEnd(44)}${ROLES.find((x) => x.role === r.role)!.needs}`);
      return;
    }
    case "prices": {
      const ri = opt("reporter");
      for (const feed of FEEDS) {
        if (ri !== undefined) {
          const a = await reporterPrice(Number(ri), feed);
          console.log(`${feed} reporter ${ri} subset [${a.subset.join(",")}] -> ${formatPrice(a.price)}${a.fallback ? " (FALLBACK)" : ""}`);
          for (const q of a.quotes) console.log(`   ${q.source.padEnd(9)} ${formatPrice(q.price).padStart(14)}  ${q.ms}ms`);
          for (const e of a.errors) console.log(`   ${e.source.padEnd(9)} ERROR ${e.error}`);
          continue;
        }
        console.log(feed);
        const rs = await Promise.allSettled(SOURCE_NAMES.map((s) => fetchQuote(s, feed)));
        rs.forEach((r, k) => console.log(`   ${SOURCE_NAMES[k].padEnd(9)} ${r.status === "fulfilled" ? `${formatPrice(r.value.price).padStart(14)}  ${r.value.ms}ms  ${r.value.url}` : `ERROR ${(r.reason as Error).message}`}`));
      }
      console.log("\nreporter subsets:", [0, 1, 2, 3, 4].map((i) => `R${i}=[${subsetFor(i).join(",")}]`).join("  "));
      return;
    }
    case "reporter": {
      const { startReporter } = await import("./reporter.js");
      const index = Number(opt("index") ?? NaN);
      if (!(index >= 0 && index <= 4)) throw new Error("--index 0..4 required");
      await startReporter(index, {
        port: Number(opt("port") ?? reporterPort(index)),
        ...(opt("aggregator") ? { aggregator: opt("aggregator") as Address } : {}),
        ...(opt("classic") ? { classic: opt("classic") as Address } : {}),
      });
      return;
    }
    case "transmitter": {
      const { Transmitter } = await import("./transmitter.js");
      const t = await new Transmitter({ dryRun: flag("dry-run"), once: flag("once") || flag("force"), rounds: opt("rounds") ? Number(opt("rounds")) : undefined, noClassic: flag("no-classic") }).init();
      if (flag("force")) return t.tick(true);
      return t.run();
    }
    case "up": {
      const { up } = await import("./devnet.js");
      return up(argv.slice(1));
    }
    default:
      console.log("usage: oraqle accounts|prices|reporter|transmitter|up  (see src/cli.ts header)");
      process.exitCode = cmd ? 1 : 0;
  }
}

main().catch((e) => { console.error(`error: ${e instanceof Error ? e.message : e}`); process.exitCode = 1; });
