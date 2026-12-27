// What the browser checks (`web.mjs`, `web-edits.mjs`) share: the real openboard-server on a free port
// of 127.0.0.1, and a headless browser.

import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

const program = join(resolve(import.meta.dirname, "../.."), "target/debug", process.platform === "win32" ? "openboard-server.exe" : "openboard-server");

/** A port that nothing uses now. */
export async function freePort() {
  const probe = createServer();
  await new Promise((done, failed) => probe.once("error", failed).listen(0, "127.0.0.1", done));
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}
/** The next app's debugging port: a free one, so that runs at the same time don't meet, or those from OPENBOARD_E2E_PORT on. */
let given = Number(process.env.OPENBOARD_E2E_PORT) || 0;
export const debugPort = async () => (given ? given++ : freePort());

/** A server that keeps its data in the folder `data` and is set up with `code`; `start` runs it. */
export async function teamServer(data, code) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    running: null,
    log: "",
    async start() {
      const env = {
        ...process.env,
        OPENBOARD_DATA: data,
        OPENBOARD_LISTEN: `127.0.0.1:${port}`,
        OPENBOARD_PUBLIC_URL: origin,
        OPENBOARD_SETUP_CODE: code,
        OPENBOARD_TRUST_PROXY: "",
      };
      const child = spawn(program, [], { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
      this.running = child;
      child.stderr.on("data", (text) => (this.log += text));
      let failure = null;
      child.once("error", (error) => (failure = error.message)).once("exit", (code) => (failure ??= `it ended with ${code}`));
      const healthy = () => fetch(`${origin}/api/v1/health`).then((answer) => answer.ok, () => false);
      for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) {
        if (failure) break;
        if (await healthy()) return;
      }
      throw new Error(`The server didn't start (${failure ?? "no answer"}). Build it with: cargo build -p openboard-server\n${this.log}`);
    },
    async stop() {
      const child = this.running;
      this.running = null;
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const ended = new Promise((done) => child.once("exit", done));
      child.kill();
      // One that doesn't stop when asked.
      const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await ended;
      clearTimeout(force);
    },
  };
}

/** The Chromiums in Playwright's folder (`<folder>/chromium-1234/…`), the newest first. */
function otherChromiums() {
  const [, folder, inside] = /^(.*)[\\/]chromium-\d+[\\/](.*)$/.exec(chromium.executablePath()) ?? [];
  if (!folder || !existsSync(folder)) return [];
  const versions = readdirSync(folder).filter((name) => /^chromium-\d+$/.test(name));
  versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  return versions.map((name) => join(folder, name, inside)).filter(existsSync);
}

/** The first browser that starts, or the one OPENBOARD_E2E_BROWSER names. */
export async function startBrowser() {
  const wanted = process.env.OPENBOARD_E2E_BROWSER;
  if (wanted && isAbsolute(wanted)) return chromium.launch({ executablePath: wanted, headless: true });
  const reasons = [];
  for (const name of wanted ? [wanted] : ["chromium", "msedge", "chrome"]) {
    // Playwright's own is what `launch` starts without a channel; one that another version of
    // Playwright installed does too.
    const ways = name === "chromium" ? [{}, ...otherChromiums().map((executablePath) => ({ executablePath }))] : [{ channel: name }];
    for (const way of ways) {
      try {
        return await chromium.launch({ ...way, headless: true });
      } catch (error) {
        reasons.push(`${name}: ${error.message.split("\n")[0]}`);
      }
    }
  }
  throw new Error(`No browser started. Install Edge or Chrome, or set OPENBOARD_E2E_BROWSER.\n${reasons.join("\n")}`);
}
