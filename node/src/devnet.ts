/**
 * `oraqle up`: spawns 5 reporters + the transmitter as child processes with pretty, colored,
 * prefixed logs. Ctrl-C stops all. Flags passed through: --dry-run, --no-transmitter, --no-classic.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { NODE_DIR, reporterPort } from "./config.js";

const COLORS = [36, 32, 33, 35, 34, 91];
const paint = (c: number, s: string) => (process.stdout.isTTY ? `\x1b[${c}m${s}\x1b[0m` : s);

export async function up(args: string[]) {
  const tsx = resolve(NODE_DIR, "node_modules/.bin/tsx");
  const cli = resolve(NODE_DIR, "src/cli.ts");
  const kids: ChildProcess[] = [];
  const pass: string[] = args.filter((a) => a === "--dry-run" || a === "--no-classic" || a === "--once" || a === "--force");
  const ri = args.indexOf("--rounds");
  if (ri >= 0) pass.push("--rounds", args[ri + 1]);

  const launch = (name: string, color: number, argv: string[]) => {
    const p = spawn(tsx, [cli, ...argv], { cwd: NODE_DIR, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    const tag = paint(color, name.padEnd(4));
    const pipe = (s: NodeJS.ReadableStream) => {
      let buf = "";
      s.on("data", (d: Buffer) => {
        buf += d.toString();
        const lines = buf.split("\n"); buf = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) console.log(`${new Date().toISOString().slice(11, 19)} ${tag} ${l.replace(/^\[(R\d|TX)\] /, "")}`);
      });
    };
    pipe(p.stdout!); pipe(p.stderr!);
    p.on("exit", (code) => {
      console.log(`${tag} exited (${code})`);
      if (name === "TX") { console.log("transmitter finished — stopping reporters"); for (const k of kids) k.kill("SIGTERM"); }
    });
    kids.push(p);
  };

  for (let i = 0; i < 5; i++) launch(`R${i}`, COLORS[i], ["reporter", "--index", String(i), "--port", String(reporterPort(i))]);
  if (!args.includes("--no-transmitter")) {
    await new Promise((r) => setTimeout(r, 4000)); // let reporters bind
    launch("TX", COLORS[5], ["transmitter", ...pass]);
  }
  const stop = () => { for (const k of kids) k.kill("SIGTERM"); process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}
