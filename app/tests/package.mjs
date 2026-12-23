// Checks the `openboard` command from a built or installed package: the guide, a refusal, a write
// and a read, and an MCP conversation. Uses a store in a temporary folder.
//
//   node tests/package.mjs <path to openboard>

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const exe = resolve(process.argv[2]);
const folder = mkdtempSync(join(tmpdir(), "openboard-package-"));
const store = join(folder, "test.sqlite");
const run = (...args) => execFileSync(exe, args, { encoding: "utf8", windowsHide: true });
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
  console.log(`PASS ${message}`);
};

try {
  expect(run("help").includes("Working with OpenBoard tasks"), "help prints the guide");
  const missing = spawnSync(exe, ["--store", store, "projects"], { encoding: "utf8", windowsHide: true });
  expect(missing.status === 1 && missing.stderr.includes("No OpenBoard data"), "a missing store is refused");

  writeFileSync(store, ""); // An empty file is a new store.
  run("--store", store, "project-add", "Packaged", "--key", "PKG");
  run("--store", store, "add", "PKG", "From the command");
  expect(run("--store", store, "show", "PKG-1").includes("From the command"), "the command writes and reads");

  const messages = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "package-check", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: { name: "get_task", arguments: { id: "PKG-1" } } },
  ];
  const input = messages.map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join("");
  const mcp = spawnSync(exe, ["--store", store, "mcp"], { input, encoding: "utf8", windowsHide: true, timeout: 20000 });
  const answers = mcp.stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(answers.find((answer) => answer.id === 1)?.result?.serverInfo, "the MCP server starts");
  expect(JSON.stringify(answers.find((answer) => answer.id === 2)?.result ?? "").includes("From the command"), "an MCP tool reads the item");
} finally {
  rmSync(folder, { recursive: true, force: true });
}
