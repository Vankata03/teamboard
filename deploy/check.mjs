// Checks a built team server from the outside: it answers, serves the web app, can be set up, keeps
// its data when it is replaced, and stops when it's asked to. CI runs it on the Docker image.
//
//   node deploy/check.mjs image openboard-server:check [version]
//   node deploy/check.mjs binary target/release/openboard-server [version]
//
// With a version, the server must say it is that one. The second form needs no Docker, and leaves out
// what only a container has (its user, its volume, its health status). Both use a free port of
// 127.0.0.1 and remove what they made.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [kind, subject, version] = process.argv.slice(2);
if (!["image", "binary"].includes(kind) || !subject) {
  console.error("Usage: node deploy/check.mjs image|binary <image or path> [version]");
  process.exit(2);
}

const CODE = "check-setup-code";
const EMAIL = "check@example.com";
const PASSWORD = "first password";
const NEW_PASSWORD = "second password";
/** Less than the 10 seconds the server gives requests under way: with none, it stops at once. */
const STOP_WITHIN = 5_000;

const port = await new Promise((done, failed) => {
  const probe = createServer().once("error", failed);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
const origin = `http://127.0.0.1:${port}`;

const check = (name, passed, detail = "") => {
  console.log(`${passed ? "PASS" : "FAIL"} ${name}${passed || !detail ? "" : `: ${detail}`}`);
  if (!passed) throw new Error(name);
};

/** Waits for `test` to answer something true, for 30 seconds at most. */
const until = async (test) => {
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(200)) {
    const answer = await test();
    if (answer) return answer;
  }
  return null;
};

function container() {
  const name = `openboard-check-${process.pid}`;
  const volume = `${name}-data`;
  const docker = (args, input) =>
    execFileSync("docker", args, { encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "inherit"] }).trim();
  const inspect = (format) => docker(["inspect", "--format", format, name]);
  return {
    start() {
      const settings = { OPENBOARD_PUBLIC_URL: origin, OPENBOARD_SETUP_CODE: CODE };
      const env = Object.entries(settings).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
      docker(["run", "--detach", "--name", name, "--publish", `127.0.0.1:${port}:7440`, "--volume", `${volume}:/data`, ...env, subject]);
    },
    command: (args, input) => docker(["exec", ...(input === undefined ? [] : ["--interactive"]), name, "/usr/local/bin/openboard-server", ...args], input),
    backupFolder: "/data/backups/check",
    async checkRunning() {
      const status = await until(() => inspect("{{.State.Health.Status}}") === "healthy");
      check("Docker calls the container healthy", status);
      // From the machine's side: the image has no `id` to ask.
      const users = docker(["top", name, "-eo", "pid,uid"]).split("\n").slice(1).map((line) => line.trim().split(/\s+/)[1]);
      check("It doesn't run as root", users.length > 0 && users.every((uid) => uid !== "0"), `user ids ${users}`);
    },
    /** Answers the exit code: 137 when Docker had to kill it. */
    async stop() {
      docker(["stop", "--time", "20", name]);
      return Number(inspect("{{.State.ExitCode}}"));
    },
    remove: () => docker(["rm", name]),
    log: () => execFileSync("docker", ["logs", name], { stdio: "inherit" }),
    cleanUp() {
      for (const args of [["rm", "--force", name], ["volume", "rm", "--force", volume]]) {
        try {
          docker(args);
        } catch (error) {
          console.error(error.message);
        }
      }
    },
  };
}

function binary() {
  const folder = mkdtempSync(join(tmpdir(), "openboard-check-"));
  const program = resolve(subject);
  const env = {
    ...process.env,
    OPENBOARD_DATA: join(folder, "data"),
    OPENBOARD_LISTEN: `127.0.0.1:${port}`,
    OPENBOARD_PUBLIC_URL: origin,
    OPENBOARD_SETUP_CODE: CODE,
    OPENBOARD_TRUST_PROXY: "",
  };
  let running = null;
  let ended = null;
  let log = "";
  return {
    start() {
      running = spawn(program, [], { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
      running.stderr.on("data", (text) => (log += text));
      ended = new Promise((done) => running.once("error", (error) => done(error.message)).once("exit", (code) => done(code)));
    },
    command: (args, input) => execFileSync(program, args, { env, input: input ?? "", encoding: "utf8", windowsHide: true }),
    backupFolder: join(folder, "backup"),
    async checkRunning() {},
    async stop() {
      running.kill("SIGTERM");
      const code = await ended;
      // Windows has no SIGTERM; Node ends the process there, so how it ended says nothing.
      return process.platform === "win32" ? 0 : code;
    },
    remove() {},
    log: () => console.log(log),
    async cleanUp() {
      if (running && running.exitCode === null && running.signalCode === null) {
        running.kill("SIGKILL");
        await ended;
      }
      rmSync(folder, { recursive: true, force: true, maxRetries: 10 });
    },
  };
}

let cookie = "";

/** One API request with the session, as the web app sends it. */
async function api(method, path, body) {
  const headers = { Origin: origin, ...(cookie && { Cookie: cookie }), ...(body && { "Content-Type": "application/json" }) };
  const response = await fetch(`${origin}/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) });
  const set = response.headers.getSetCookie().find((value) => value.startsWith("openboard_session="));
  if (set) cookie = set.split(";")[0];
  const answer = await response.json();
  if (!("ok" in answer)) throw new Error(`${method} ${path} answered ${response.status}: ${JSON.stringify(answer)}`);
  return answer.ok;
}

const server = kind === "image" ? container() : binary();
const answers = () => api("GET", "/health").then(({ status }) => status === "ok", () => false);
let started = false;
try {
  server.start();
  started = true;
  check("The server answers", await until(answers));
  server.command(["health"]);
  check("`openboard-server health` finds it well", true);
  await server.checkRunning();

  const page = await (await fetch(`${origin}/`)).text();
  const script = /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(page)?.[1];
  check("The page is the web app", script && page.includes('id="root"'), page.slice(0, 300));
  const code = await fetch(origin + script);
  check("The web app's script is there", code.ok && code.headers.get("content-type").startsWith("text/javascript") && (await code.text()).length > 10_000);

  const fresh = await api("GET", "/server");
  check("A new server asks to be set up", fresh.setup_needed === true);
  if (version) check(`It is version ${version}`, fresh.version === version, fresh.version);

  const me = await api("POST", "/setup", { code: CODE, email: EMAIL, name: "Check", password: PASSWORD, workspace: "Team" });
  const workspace = me.workspaces[0].id;
  const project = await api("POST", `/workspaces/${workspace}/call/create_project`, { name: "Kept" });
  check("Setup makes an account, and it can make a project", me.user.server_admin && project.name === "Kept");

  server.command(["backup", server.backupFolder]);
  check("A backup is made while the server runs", true);
  server.command(["reset-password", EMAIL], `${NEW_PASSWORD}\n`);
  check("A password can be reset while the server runs", true);

  const asked = Date.now();
  const exitCode = await server.stop();
  const took = Date.now() - asked;
  check("It stops promptly when asked", exitCode === 0 && took < STOP_WITHIN, `exit code ${exitCode} after ${took} ms`);

  server.remove();
  server.start();
  check("A new one starts on the same data", await until(answers));
  check("It's still set up", (await api("GET", "/server")).setup_needed === false);
  cookie = "";
  await api("POST", "/session", { email: EMAIL, password: NEW_PASSWORD });
  const projects = await api("POST", `/workspaces/${workspace}/call/projects`, { include_archived: false });
  check("The project is still there", projects.some(({ id }) => id === project.id));
} catch (error) {
  console.error(error);
  if (started) server.log();
  process.exitCode = 1;
} finally {
  await server.cleanUp();
}
