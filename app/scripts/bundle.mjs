// Builds the installers with the `openboard` command (and its MCP server) inside, beside the app.
//
//   pnpm bundle [tauri build options, like --bundles nsis or --target aarch64-pc-windows-msvc]
//
// Tauri takes a bundled program from `binaries/<name>-<target triple>`, so the command is built and
// put there first. `tauri.bundle.conf.json` names it, and only this script uses that file: a plain
// `cargo build` of the workspace would otherwise fail without the prepared binary.
//
// OPENBOARD_VERSION=1.2.0 stamps that version on the app and its installers (releases pass the tag's).

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const app = resolve(import.meta.dirname, "..");
const root = resolve(app, "..");
const args = process.argv.slice(2);
const run = (program, list, cwd) => execFileSync(program, list, { cwd, stdio: "inherit" });

const at = args.findIndex((arg) => arg === "--target" || arg === "-t");
const target = at >= 0 ? args[at + 1] : args.find((arg) => arg.startsWith("--target="))?.slice("--target=".length);
if (target === "universal-apple-darwin") throw new Error("Build each Mac architecture on its own.");
const debug = args.includes("--debug") || args.includes("-d");
const triple = target ?? /^host: (.+)$/m.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))[1].trim();

run("cargo", ["build", "--locked", "-p", "openboard-core", "--bin", "openboard", ...(debug ? [] : ["--release"]), ...(target ? ["--target", target] : [])], root);
const file = triple.includes("windows") ? ".exe" : "";
const built = join(root, "target", ...(target ? [target] : []), debug ? "debug" : "release", `openboard${file}`);
const binaries = join(app, "src-tauri", "binaries");
mkdirSync(binaries, { recursive: true });
copyFileSync(built, join(binaries, `openboard-${triple}${file}`));

const version = process.env.OPENBOARD_VERSION;
if (version && !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`OPENBOARD_VERSION is ${version}; it needs three numbers, like 1.2.0.`);
const stamp = version ? ["--config", JSON.stringify({ version })] : [];
const tauri = join(app, "node_modules", "@tauri-apps", "cli", "tauri.js");
run(process.execPath, [tauri, "build", "--config", "src-tauri/tauri.bundle.conf.json", ...stamp, ...args], app);
