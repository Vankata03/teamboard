// Starts the installed desktop app and checks that its front end drew what the store holds: a
// project and an item that only the store knows must show in the page (see
// `src-tauri/src/ready.rs`). A window that stays blank, or can't reach the store, fails.
//
//   node tests/smoke.mjs <path to openboard-desktop> <path to openboard>
//
// The store and the app's data are in a temporary folder. On Linux run it under `xvfb-run`. Set
// OPENBOARD_TEST_WINDOW=secondary to keep the window off the primary screen.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [app, command] = process.argv.slice(2).map((path) => resolve(path));
const folder = mkdtempSync(join(tmpdir(), "openboard-smoke-"));
const store = join(folder, "test.sqlite");
const ready = join(folder, "ready.json");
const wanted = ["Smoke test project", "Drawn from the store"];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const run = (...args) => execFileSync(command, ["--store", store, ...args], { windowsHide: true });

writeFileSync(store, ""); // An empty file is a new store.
run("project-add", wanted[0], "--key", "SMK");
run("add", "SMK", wanted[1], "--status", "todo");

// Where each system keeps an app's data, all inside the temporary folder.
const place = (name) => {
  const path = join(folder, name);
  mkdirSync(path, { recursive: true });
  return path;
};
const places =
  process.platform === "win32"
    ? { APPDATA: place("appdata"), WEBVIEW2_USER_DATA_FOLDER: place("webview") }
    : { HOME: place("home"), XDG_DATA_HOME: place("data"), XDG_CONFIG_HOME: place("config"), XDG_CACHE_HOME: place("cache") };

let output = "";
let ended = null;
const child = spawn(app, [], {
  env: { ...process.env, ...places, OPENBOARD_STORE: store, OPENBOARD_SECRETS: "file", OPENBOARD_TEST_READY: ready },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
child.stdout.on("data", (text) => (output += text));
child.stderr.on("data", (text) => (output += text));
child.on("error", (error) => (ended = error.message));
child.on("exit", (code, signal) => (ended ??= `it ended with ${signal ?? code}`));

let shown = "";
const drawn = () => wanted.every((text) => shown.includes(text));
const deadline = Date.now() + 90_000;
while (!drawn() && !ended && Date.now() < deadline) {
  await sleep(250);
  if (existsSync(ready)) shown = readFileSync(ready, "utf8");
}
// Still running a moment later: a crash right after the first drawing is a failure too.
if (drawn()) await sleep(2000);
const passed = drawn() && !ended;

if (passed) {
  console.log("PASS the installed app starts, reads the store and draws it");
} else {
  const why = ended ?? (shown ? "the page doesn't show the store's items" : "the page never answered after a store call");
  console.log(`FAIL the installed app starts, reads the store and draws it: ${why}`);
  console.log(`The page shows: ${shown || "(nothing)"}\nThe app wrote:\n${output}`);
}

if (!ended) {
  const gone = new Promise((done) => child.once("exit", done));
  child.kill();
  await Promise.race([gone, sleep(5000)]);
}
try {
  // The web view's own processes let go of their files a moment after the app ends.
  rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
} catch (error) {
  console.log(`note: ${folder} stays: ${error.message}`);
}
process.exit(passed ? 0 : 1);
