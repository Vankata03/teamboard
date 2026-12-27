// End-to-end checks of a team at work, on Windows: real desktop apps, a real server, and a browser.
//
//   part "server"  a real openboard-server, app 1 (Bo) through an invite link, app 2 (Cy) by address and
//                  through a proxy that can cut the connection, and Ana in a headless browser
//   part "host"    app 1 (Ana) hosts from the setup screen, app 2 (Bo) joins with the link it shows
//
// The parts run side by side. They print PASS and FAIL lines, measure how long a change takes to show for
// the others, compare whole stores with their History at the end, save screenshots and text summaries
// like `e2e.mjs`, and exit 1 on any failure.
//
//   pnpm tauri build --debug --no-bundle && cargo build -p openboard-cli && cargo build -p openboard-server
//   pnpm e2e:team [output folder]
//
// Nothing of the user's is touched: each app has a data folder of its own in the output folder
// (OPENBOARD_TEST_FOLDER, which also keeps sign-ins in files), its own web view profile, and listens on
// 127.0.0.1 only. OPENBOARD_E2E_ONLY runs one part. The debugging ports are free ones, or those from OPENBOARD_E2E_PORT on.

import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { screens } from "./screens.mjs";
import { debugPort, freePort, startBrowser, teamServer } from "./team-server.mjs";

const root = resolve(import.meta.dirname, "../..");
// OPENBOARD_E2E_BUILD=release measures what a user gets.
const built = join(root, "target", process.env.OPENBOARD_E2E_BUILD ?? "debug");
const release = process.env.OPENBOARD_E2E_BUILD === "release";
const exe = join(built, "openboard-desktop.exe");
const cli = join(built, "openboard.exe");
const sample = readFileSync(join(root, "samples/sample-data.json"), "utf8");
const out = resolve(process.argv[2] ?? join(tmpdir(), "openboard-e2e-team"));
rmSync(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
mkdirSync(out, { recursive: true });
const only = process.env.OPENBOARD_E2E_ONLY ? new RegExp(process.env.OPENBOARD_E2E_ONLY, "i") : null;

const PASSWORD = "a long password";
const PROJECT = "OpenBoard App";
/** A change shows for everybody else within this time. */
const LIVE_MS = 1000;

const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};
async function until(read, test, what, wait = 10_000) {
  let seen;
  for (const end = Date.now() + wait; Date.now() < end; await sleep(25)) {
    seen = await read();
    if (test(seen)) return seen;
  }
  throw new Error(`${what}: ${JSON.stringify(seen)?.slice(0, 300)}`);
}

// MARK: Apps

const running = new Set();
process.on("exit", () => running.forEach((child) => child.kill()));

/** One computer: a data folder, and the app on it. */
class Computer {
  constructor(part, name) {
    this.endedAt = 0;
    this.name = `${part}-${name}`;
    this.folder = join(out, this.name);
    this.data = join(this.folder, "data");
    mkdirSync(this.data, { recursive: true });
    this.problems = [];
    this.everything = [];
    this.env = {
      ...process.env,
      OPENBOARD_TEST_FOLDER: this.data,
      OPENBOARD_TEST_INSTANCE: `${this.name}-${process.pid}`,
      OPENBOARD_TEST_WINDOW: "secondary",
      OPENBOARD_TEST_PATH_KEY: `Software\\OpenBoardE2E-team-${process.pid}`,
      OPENBOARD_TEST_OPEN: join(this.folder, "opened.txt"),
      OPENBOARD_SECRETS: "file",
      OPENBOARD_STORE: "",
      APPDATA: join(this.folder, "appdata"),
      WEBVIEW2_USER_DATA_FOLDER: join(this.folder, "webview"),
    };
    ({ shoot: this.shootPage, shootFailure: this.shootFailure } = screens(out, () => this.problems.splice(0)));
  }

  /** Starts the app, with an invite link as its argument when there is one. */
  async start(link) {
    const port = await debugPort();
    const env = { ...this.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` };
    this.child = spawn(exe, link ? [link] : [], { env, stdio: "ignore", windowsHide: true });
    running.add(this.child);
    this.ended = new Promise((done) => this.child.once("exit", done));
    this.ended.then(() => ((this.endedAt = Date.now()), running.delete(this.child)));
    this.browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null), Boolean, `${this.name}: no debugging port`, 40_000);
    this.page = await until(() => this.browser.contexts()[0]?.pages().find((page) => /^(https?|tauri):/.test(page.url())), Boolean, `${this.name}: no page`);
    const complain = (text) => {
      this.problems.push(text);
      this.everything.push(`${this.name}: ${text}`);
    };
    this.page.on("console", (message) => ["error", "warning"].includes(message.type()) && complain(`${message.type()}: ${message.text().slice(0, 300)}`));
    this.page.on("pageerror", (error) => complain(`pageerror: ${error.message.slice(0, 300)}`));
    this.page.setDefaultTimeout(10_000);
  }

  /** What the system does with a clicked link while the app runs: a second start, which ends by itself. */
  async open(link) {
    const second = spawn(exe, [link], { env: this.env, stdio: "ignore", windowsHide: true });
    running.add(second);
    const code = await Promise.race([new Promise((done) => second.once("exit", done)), sleep(10_000, "it still runs")]);
    running.delete(second);
    expect(code === 0, `the second start ended with ${code}`);
  }

  /** Leaves the app, by its menu or as the window's own button does; answers how long it took to end. */
  async quit(way) {
    let start = Date.now();
    // Asks the app's window to close, as its button does, by its title: the app has two more windows that
    // Windows takes for visible (tao's and the single-instance plugin's). `taskkill` and .NET's main window
    // take whichever is in front, and those two hear nothing. The menu can be clicked in debug builds.
    if (way === "window" || release) {
      const close = `
        Add-Type -Namespace E2E -Name Native -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string kind, string title); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out int process); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);'
        $window = [IntPtr]::Zero
        do {
          $window = [E2E.Native]::FindWindowEx([IntPtr]::Zero, $window, [NullString]::Value, 'OpenBoard')
          $owner = 0
          [void][E2E.Native]::GetWindowThreadProcessId($window, [ref]$owner)
        } while ($window -ne [IntPtr]::Zero -and $owner -ne ${this.child.pid})
        [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $window -ne [IntPtr]::Zero -and [E2E.Native]::PostMessage($window, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)`;
      const { stdout } = await promisify(execFile)("powershell", ["-NoProfile", "-NonInteractive", "-Command", close], { encoding: "utf8", windowsHide: true });
      const [at, asked] = stdout.trim().split(/\s+/);
      expect(asked === "True", "the window can't be asked to close");
      start = Number(at);
    }
    else await this.page.evaluate(() => void window.__TAURI_INTERNALS__.invoke("menu_click", { id: "app-quit" })).catch(() => undefined);
    expect((await Promise.race([this.ended.then(() => "ended"), sleep(10_000, "it still runs")])) === "ended", "the app doesn't end");
    return this.endedAt - start;
  }

  async stop() {
    await this.browser?.close().catch(() => undefined);
    this.child?.kill();
    await this.ended;
  }

  registry() {
    return JSON.parse(readFileSync(join(this.data, "workspaces.json"), "utf8"));
  }
  /** The open workspace, by the list on disk. */
  workspace() {
    const { workspaces, current } = this.registry();
    return workspaces.find((each) => each.id === current);
  }

  /** The `openboard` command on the open workspace's store, as an agent uses it. */
  async ob(...args) {
    return JSON.parse(await this.command("--store", this.workspace().path, ...args));
  }
  async command(...args) {
    return (await promisify(execFile)(cli, args, { encoding: "utf8", windowsHide: true, env: { ...this.env, OPENBOARD_ACTOR: "" } })).stdout;
  }
  /** One of the shell's commands, in the page. */
  invoke(name, args = {}) {
    return this.page.evaluate(([name, args]) => window.__TAURI_INTERNALS__.invoke(name, args), [name, args]);
  }

  async shoot(screen) {
    await this.shootPage(this.page, screen);
  }
  status(text) {
    return this.page.locator(".sync-status", { hasText: text });
  }
  async openProject(name) {
    await this.page.locator(".sidebar-row", { hasText: name }).click();
    await this.page.locator(".lane").first().waitFor();
  }
  async fillPerson(name) {
    await this.page.getByLabel("Your name").fill(name);
    await this.page.getByLabel("Email").fill(`${name.toLowerCase()}@example.com`);
    await this.page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  }
  /** Everything of its own is sent, and it has heard the server since. */
  async settled(wait = 20_000) {
    const { last_sync: before } = await this.invoke("team_state");
    await this.invoke("team_call", { method: "sync_now", args: {} });
    await until(() => this.invoke("team_state"), (state) => state.phase === "synced" && state.pending === 0 && state.last_sync > (before ?? 0), `${this.name} isn't in sync`, wait);
  }
}

/** A connection that can break, in front of a server on `port`. */
async function network(port) {
  const open = new Set();
  let up = true;
  const listener = createServer((client) => {
    if (!up) return client.destroy();
    const server = connect(port, "127.0.0.1");
    for (const [from, to] of [[client, server], [server, client]]) {
      open.add(from);
      from.on("error", () => to.destroy()).on("close", () => (open.delete(from), to.destroy()));
      from.pipe(to);
    }
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  return {
    port: listener.address().port,
    down() {
      up = false;
      open.forEach((socket) => socket.destroy());
    },
    up: () => void (up = true),
    close() {
      this.down();
      listener.close();
    },
  };
}

// MARK: Comparing stores

/**
 * Everything in a store that a team shares, as lines of text read straight from its tables: rows, orders
 * and History. `number` is the column with an entry's number on the server. As `view` in
 * `sync/tests/support/mod.rs`.
 */
function view(file, number) {
  const database = new DatabaseSync(file, { readOnly: true });
  database.exec("PRAGMA busy_timeout = 5000");
  const lines = [];
  const rows = (what, sql) => database.prepare(sql).all().forEach((row) => lines.push(`${what} ${JSON.stringify(Object.values(row))}`));
  rows("project", "SELECT id, name, notes, archived, created_at, key, icon, color FROM project");
  rows("lane", "SELECT project_id, id, name, status FROM lane");
  rows("label", "SELECT project_id, id, name, color FROM label");
  rows("cycle", "SELECT project_id, id, name, start_date, end_date FROM cycle");
  rows("module", "SELECT project_id, id, name, description FROM module");
  rows("task", "SELECT project_id, id, lane_id, number, title, notes, status, priority, due_date, created_at, completed_at, kind, cycle_id, module_id, archived_at, commit_id, commit_date FROM task");
  rows("task label", "SELECT task_id, label_id FROM task_label");
  rows("claim", "SELECT id, agent, agent_session FROM task WHERE agent_session IN ('working', 'blocked')");
  rows("pin", "SELECT project_id, id, task_id, cycle_id, module_id FROM pin");
  rows("link", "SELECT * FROM item_link");
  for (const [what, sql] of [
    ["projects", "SELECT '' AS place, id FROM project ORDER BY sort_order, created_at"],
    ["lanes", "SELECT project_id AS place, id FROM lane ORDER BY project_id, sort_order"],
    ["tasks", "SELECT lane_id AS place, id FROM task ORDER BY lane_id, sort_order, rowid"],
    ["pins", "SELECT project_id AS place, id FROM pin ORDER BY project_id, sort_order, id"],
  ]) {
    const orders = Object.groupBy(database.prepare(sql).all(), (row) => row.place);
    for (const [place, ids] of Object.entries(orders)) lines.push(`order of ${what} in ${place}: ${ids.map((row) => row.id).join()}`);
  }
  const columns = "at, field, old_value, new_value, actor, device, clock, origin, outcome, old_raw, new_raw, reason";
  rows("history", `SELECT target_project, ${number}, task_id, ${columns} FROM task_change`);
  rows("item history", `SELECT target_project, ${number}, entity, entity_id, ${columns} FROM entity_change`);
  database.close();
  return new Set(lines);
}

/** The apps have what the server has, History included. */
function same(serverFile, ...computers) {
  const theirs = view(serverFile, "seq");
  for (const computer of computers) {
    const ours = view(computer.workspace().path, "number");
    const missing = [...theirs].filter((line) => !ours.has(line));
    const extra = [...ours].filter((line) => !theirs.has(line));
    expect(missing.length + extra.length === 0, `${computer.name} has ${extra.length} lines the server hasn't and misses ${missing.length}: ${[...extra, ...missing].slice(0, 3).join(" ").slice(0, 600)}`);
  }
  return [...theirs].filter((line) => /^(item )?history/.test(line)).length;
}

// MARK: Parts

let failures = 0;
const measured = [];
/** Runs a part. Its checks build on each other, so it ends at the first that fails. */
async function part(name, work) {
  if (only && !only.test(name)) return;
  const [one, two] = [new Computer(name, "app1"), new Computer(name, "app2")];
  const ends = [];
  const check = async (what, run) => {
    const start = Date.now();
    try {
      await run();
      console.log(`PASS ${name}: ${what} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
    } catch (error) {
      failures++;
      console.log(`FAIL ${name}: ${what}: ${error.message.split("\n").slice(0, 3).join(" | ")}`);
      for (const each of [one, two]) if (each.page) await each.shootFailure(each.page, `${each.name} ${what}`);
      throw new Error("stop");
    }
  };
  try {
    await work({ one, two, check, atEnd: (end) => ends.push(end) });
    await check("no console shows an error", async () => {
      const said = [...one.everything, ...two.everything];
      expect(said.length === 0, [...new Set(said)].join(" | "));
    });
  } catch (error) {
    if (error.message !== "stop") {
      failures++;
      console.log(`FAIL ${name}: the part stopped: ${error.stack.split("\n").slice(0, 3).join(" | ")}`);
    }
  }
  await Promise.all([one.stop(), two.stop()]).catch(() => undefined);
  for (const end of ends.reverse()) await Promise.resolve(end()).catch(() => undefined);
}

const card = (page, text) => page.locator(".card", { hasText: text });
/** Renames a card in place, and answers when the store was asked to. */
async function rename(page, id, title) {
  // The first click selects the card, one on a selected card renames it.
  const selected = card(page, id).and(page.locator(".selected"));
  if (!(await selected.count())) {
    await card(page, id).locator(".card-title").click();
    await selected.waitFor();
    await sleep(500); // two clicks at once would open the item
  }
  await card(page, id).locator(".card-title").click();
  await card(page, id).getByLabel("Rename").fill(title);
  await page.keyboard.press("Enter");
  return Date.now();
}
/**
 * When a card with this text shows in the page. `waitFor` looks too seldom to measure with, and a page's
 * timers run once a second while another window covers it, so this listens for the change.
 */
const shows = (page, text) =>
  page.evaluate(
    ([text, wait]) =>
      new Promise((done, fail) => {
        const look = () => {
          if (![...document.querySelectorAll(".card-title")].some((title) => title.textContent.includes(text))) return;
          watcher.disconnect();
          done(Date.now());
        };
        const watcher = new MutationObserver(look);
        watcher.observe(document.body, { subtree: true, childList: true, characterData: true });
        setTimeout(() => (watcher.disconnect(), fail(new Error(`"${text}" doesn't show`))), wait);
        look();
      }),
    [text, 10_000],
  );
/** Renames a card on each page in turn; the longest until each other page shows it. */
async function live(name, pages, id) {
  for (const [who, page] of Object.entries(pages)) {
    const others = Object.entries(pages).filter(([other]) => other !== who);
    const took = Object.fromEntries(others.map(([other]) => [other, []]));
    const late = {};
    for (let round = 1; round <= 5; round++) {
      const title = `${who} changed this, ${round}`;
      const seen = others.map(async ([other, each]) => [other, await shows(each, title)]);
      const start = await rename(page, id, title);
      for (const [other, at] of await Promise.all(seen)) {
        took[other].push(at - start);
        // One delivery in hundreds is slow, and nobody knows why yet. This tells the sync from the screen.
        const synced = at - start < LIVE_MS ? null : await pages[other].evaluate(() => window.__TAURI_INTERNALS__?.invoke("team_state"));
        if (synced) late[other] = `Its last sync ended ${synced.last_sync - start} ms after the change, in the phase ${synced.phase}.`;
      }
      await card(page, title).waitFor();
    }
    for (const [other, times] of Object.entries(took)) {
      const sorted = times.toSorted((a, b) => a - b);
      measured.push(`${name}: from ${who} to ${other}: ${sorted[2]} ms in the middle, ${sorted[4]} ms at most, of 5`);
      expect(sorted[4] < LIVE_MS, `a change by ${who} took ${sorted[4]} ms to ${other} (${times.join(", ")}). ${late[other] ?? ""}`);
    }
  }
}

// A real server, two apps and a browser.
const onServer = part("server", async ({ one, two, check, atEnd }) => {
  const server = await teamServer(join(out, "server-data"), "e2e-setup-code");
  atEnd(() => server.stop());
  await server.start();
  const proxy = await network(new URL(server.origin).port);
  atEnd(() => proxy.close());
  const browser = await startBrowser();
  atEnd(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  /** Ana's requests, with her session. */
  const api = async (method, path, data) => {
    const answer = await context.request.fetch(`${server.origin}/api/v1${path}`, { method, data, headers: { Origin: server.origin, "Content-Type": "application/json" } });
    expect(answer.ok(), `${method} ${path}: ${answer.status()} ${await answer.text()}`);
    return (await answer.json()).ok;
  };
  const ana = await api("POST", "/setup", { code: "e2e-setup-code", email: "ana@example.com", name: "Ana", handle: "ana", password: PASSWORD, workspace: "Studio" });
  const workspace = `/workspaces/${ana.workspaces[0].id}`;
  const store = join(out, "server-data", "workspaces", ana.workspaces[0].id, "OpenBoard.sqlite");
  const call = (method, args) => api("POST", `${workspace}/call/${method}`, args);
  await api("POST", `${workspace}/import?mode=merge`, sample);
  const invite = async () => (await api("POST", `${workspace}/invites`, { role: "member" })).token;
  // Cy has an account already, from a browser.
  const elsewhere = await browser.newContext();
  const joined = await elsewhere.request.post(`${server.origin}/api/v1/invites/join`, { data: { token: await invite(), email: "cy@example.com", name: "Cy", handle: "cy", password: PASSWORD }, headers: { Origin: server.origin } });
  expect(joined.ok(), `Cy can't join: ${await joined.text()}`);
  const token = await invite();

  await Promise.all([one.start(), two.start(), page.goto(server.origin)]);
  await check("a second start hands its invite link to the running app, which only fills in the form", async () => {
    await one.page.getByText("Welcome to OpenBoard").waitFor();
    await one.open(`teamboard://join?server=${encodeURIComponent(server.origin)}&invite=${token}`);
    await one.page.getByRole("heading", { name: "Join a team server" }).waitFor();
    await one.page.getByText(server.origin, { exact: true }).waitFor();
    await one.shoot("server-join-link");
    expect(!(await one.page.getByRole("heading", { name: "Join Studio" }).isVisible()), "the form went on by itself");
  });
  await check("two apps join, one by the link and one by address, and load everything", async () => {
    const byLink = async () => {
      await one.page.getByRole("button", { name: "Continue" }).click();
      await one.page.getByRole("heading", { name: "Join Studio" }).waitFor();
      await one.fillPerson("Bo");
      await one.page.getByRole("button", { name: "Create account and join" }).click();
    };
    const byAddress = async () => {
      await two.page.getByRole("button", { name: "Join a server…" }).click();
      await two.page.getByLabel("Server address or invite link").fill(`http://127.0.0.1:${proxy.port}`);
      await two.page.keyboard.press("Enter");
      await two.page.getByLabel("Email").fill("cy@example.com");
      await two.page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await two.page.keyboard.press("Enter");
    };
    await Promise.all([byLink(), byAddress()]);
    await Promise.all([one, two].map((each) => each.status("Synced").waitFor({ timeout: 30_000 })));
    await Promise.all([one.openProject(PROJECT), two.openProject(PROJECT)]);
    await page.locator(".sidebar-row", { hasText: PROJECT }).click();
    await one.shoot("server-joined");
    for (const each of [one, two]) {
      const { kind, role, user } = each.workspace();
      expect(kind === "joined" && role === "member" && user.email.endsWith("@example.com"), JSON.stringify(each.workspace()));
      expect(!readFileSync(join(each.data, "workspaces.json"), "utf8").includes("token"), "a token is in workspaces.json");
    }
    same(store, one, two);
  });
  await check("a change shows for everybody within a second", async () => {
    // The sockets connect with the first sync; people take longer than this too.
    await sleep(500);
    await live("server", { "Browser": page, "App 1": one.page, "App 2": two.page }, "OB-7");
  });

  const tasks = await call("tasks", { project_id: JSON.parse(sample).projects.find((each) => each.name === PROJECT).id });
  const task = (number) => tasks.find((each) => each.number === number);
  const inBrowser = async (number, field, value) => {
    const base = await call("task", { id: task(number).id });
    return call("update_task_from", { base, task: { ...base, [field]: value } });
  };
  const made = {};
  await check("one app is cut off, and all three edit the same project", async () => {
    proxy.down();
    await two.status("Offline").waitFor();
    // The same field everywhere: the last edit wins, wherever it was made.
    await inBrowser(7, "title", "Title by the browser");
    await one.ob("edit", "OB-7", "--title", "Title by app 1");
    await rename(two.page, "OB-7", "Title by app 2, offline");
    await card(two.page, "Title by app 2, offline").waitFor();
    await two.ob("edit", "OB-8", "--priority", "low");
    await one.ob("edit", "OB-8", "--priority", "urgent");
    // Different fields of one item.
    await Promise.all([inBrowser(9, "due_date", "2027-01-02"), one.ob("edit", "OB-9", "--append-notes", "From app 1."), two.ob("edit", "OB-9", "--type", "bug")]);
    // The same new number.
    [made.one, made.two] = await Promise.all([one.ob("add", "OB", "New in app 1"), two.ob("add", "OB", "New in app 2")]);
    expect(made.one.id === made.two.id, `different numbers: ${made.one.id}, ${made.two.id}`);
    // Deleted by one, changed later by another.
    await call("delete_task", { id: task(10).id });
    await two.ob("edit", "OB-10", "--title", "Changed after it was deleted");
    // A card and a lane that move.
    await two.ob("move", "OB-11", "Done");
    await one.ob("lane-edit", "OB", "Done", "--index", "0");
    const state = await two.invoke("team_state");
    expect(state.phase === "offline" && state.pending > 0, JSON.stringify(state));
    await two.status(/Offline, \d+ edits to send/).waitFor();
    await two.shoot("server-offline");
  });
  await check("claiming without a connection is refused", async () => {
    const said = await two.ob("claim", "OB-12", "--agent", "codex").then(() => "it worked", (error) => error.stderr);
    expect(said.includes("Claiming needs a connection to the team server."), said);
  });
  await check("back online, all three have the same data and History", async () => {
    proxy.up();
    await two.page.locator(".sync-status").click();
    // It may be back by itself by now.
    await two.page.getByRole("dialog").getByRole("button", { name: /Try again|Sync now/ }).click();
    await two.page.getByRole("dialog").getByRole("button", { name: "Done", exact: true }).click();
    await two.settled();
    await one.settled();
    await Promise.all([page, one.page, two.page].map((each) => card(each, "Title by app 2, offline").waitFor()));
    const entries = same(store, one, two);
    measured.push(`server: ${entries} History entries are the same in the server's store and both apps'`);
    expect((await one.ob("show", "OB-8")).priority === "urgent", "the older edit won");
    const nine = await two.ob("show", "OB-9");
    expect(nine.due === "2027-01-02" && nine.type === "bug" && nine.notes.includes("From app 1."), JSON.stringify(nine));
    const all = await call("tasks", { project_id: task(7).project_id });
    const numbers = ["New in app 1", "New in app 2"].map((title) => all.find((each) => each.title === title).number);
    expect(numbers[1] === numbers[0] + 1, `the numbers are ${numbers}`);
    expect(!all.some((each) => each.id === task(10).id), "the deleted item is back");
  });
  await check("the refused edit is in the list, with what was typed", async () => {
    await two.status(/refused/).click();
    await two.page.getByRole("dialog").getByRole("button", { name: /^Show/ }).click();
    const list = two.page.getByRole("list", { name: "Refused changes" });
    await list.getByText("Changed after it was deleted").first().waitFor();
    await two.shoot("server-refused");
    await two.page.getByRole("button", { name: /^Clear all$|^Clear / }).last().click();
    await until(async () => (await two.invoke("team_state")).refused, (count) => count === 0, "still refused");
    await two.page.getByRole("dialog").getByRole("button", { name: "Done", exact: true }).click();
  });
  await check("an agent claims through the server, is seen everywhere, and is released in the app", async () => {
    const claimed = await one.ob("claim", "OB-12", "--agent", "claude");
    expect(claimed.agent === "claude" && claimed.claim, JSON.stringify(claimed));
    await until(async () => (await two.ob("show", "OB-12")).agent_session, (session) => session === "working", "the claim isn't in app 2", LIVE_MS);
    const said = await two.ob("claim", "OB-12", "--agent", "codex").then(() => "it worked", (error) => error.stderr);
    expect(/claude/.test(said), said);
    await card(two.page, "OB-12").click();
    await two.page.locator(".panel").getByRole("button", { name: "Release", exact: true }).click();
    await until(async () => (await one.ob("show", "OB-12")).agent_session, (session) => session !== "working", "still held in app 1");
    await two.page.locator(".panel").getByRole("button", { name: "Close", exact: true }).click();
    await Promise.all([one.settled(), two.settled()]);
    same(store, one, two);
  });
  await check("leaving with the copy makes it a workspace of one's own", async () => {
    await two.page.keyboard.press("Control+,");
    const settings = two.page.getByRole("dialog", { name: "Settings", exact: true });
    await settings.getByRole("navigation").getByRole("button", { name: "Workspace", exact: true }).click();
    await two.shoot("server-settings-workspace");
    await settings.getByRole("button", { name: /^Leave server/ }).click();
    await two.page.getByRole("dialog", { name: "Stop syncing Studio?" }).getByRole("button", { name: "Keep and stop syncing" }).click();
    await until(() => two.workspace().kind, (kind) => kind === "local", "the list still has it on the server");
    await two.page.locator(".sync-status").waitFor({ state: "detached" });
    expect(!two.workspace().server && (await two.invoke("team_state")) === null, "the team is still there");
    await two.ob("edit", "OB-7", "--title", "Mine alone");
    await card(two.page, "Mine alone").waitFor();
    await two.shoot("server-left");
    await sleep(500);
    expect((await call("task", { id: task(7).id })).title === "Title by app 2, offline", "the edit went to the server");
    // An ordinary workspace, claims included.
    expect((await two.ob("claim", "OB-12", "--agent", "codex")).agent === "codex", "claiming doesn't work");
  });
  await check("what was typed last is saved and sent when the app is left", async () => {
    await card(one.page, "OB-9").click();
    await one.page.locator(".panel").getByLabel("Title", { exact: true }).fill("Typed right before leaving");
    const took = await one.quit("window");
    measured.push(`server: leaving the app took ${took} ms`);
    expect((await one.ob("show", "OB-9")).title === "Typed right before leaving", "the title is lost");
    expect((await call("task", { id: task(9).id })).title === "Typed right before leaving", "the title wasn't sent");
  });
});

// The server is app 1.
const onHost = part("host", async ({ one, two, check, atEnd }) => {
  const port = await freePort();
  await one.start();
  let link = "";
  await check("hosting from the setup screen opens the workspace with an invite link", async () => {
    await one.page.getByRole("button", { name: "Host a server…" }).click();
    await one.fillPerson("Ana");
    await one.page.getByLabel("Workspace name").fill("Studio");
    await one.page.getByText("Advanced").click();
    await one.page.getByLabel("Port").fill(String(port));
    await one.page.getByRole("button", { name: "Create account and start hosting" }).click();
    const running = one.page.getByRole("dialog", { name: "Your server is running" });
    link = await running.getByLabel("Invite link").inputValue({ timeout: 20_000 });
    expect(/^teamboard:\/\/join\?server=https.*&cert=sha256:[0-9a-f]{64}$/.test(link), link);
    await one.shoot("host-running");
    await running.getByRole("button", { name: "Done", exact: true }).click();
    expect(one.workspace().kind === "hosted" && one.workspace().role === "owner", JSON.stringify(one.workspace()));
  });
  const store = join(one.data, "Server", "workspaces", one.workspace().workspace_id, "OpenBoard.sqlite");
  const proxy = await network(port);
  atEnd(() => proxy.close());
  await check("an app started by the link joins, with the host's certificate pinned", async () => {
    await one.command("--store", one.workspace().path, "import", join(root, "samples/sample-data.json"));
    await one.settled();
    // The other computer reaches the host over a network that can fail.
    const address = new URL(link);
    address.searchParams.set("server", `https://127.0.0.1:${proxy.port}`);
    await two.start(address.href);
    await two.page.getByText(`https://127.0.0.1:${proxy.port}`, { exact: true }).waitFor();
    await two.page.getByText("No other is accepted.").waitFor();
    await two.page.getByRole("button", { name: "Continue" }).click();
    await two.fillPerson("Bo");
    await two.shoot("host-join");
    await two.page.getByRole("button", { name: "Create account and join" }).click();
    await two.status("Synced").waitFor({ timeout: 30_000 });
    await Promise.all([one.openProject(PROJECT), two.openProject(PROJECT)]);
    same(store, one, two);
  });
  await check("another certificate at the same address is refused", async () => {
    const other = `teamboard://join?server=https://127.0.0.1:${proxy.port}&invite=${"x".repeat(32)}&cert=sha256:${"0".repeat(64)}`;
    const { error } = await two.invoke("team_call", { method: "look", args: { link: other } });
    expect(error?.kind === "untrusted", JSON.stringify(error));
  });
  await check("a change shows for the other within a second", async () => {
    await sleep(500);
    await live("host", { "The host": one.page, "The teammate": two.page }, "OB-7");
  });
  await check("cut off and back again, both and the server have the same data and History", async () => {
    proxy.down();
    await two.status("Offline").waitFor();
    await one.ob("edit", "OB-7", "--title", "Title by the host");
    await rename(two.page, "OB-7", "Title by the teammate");
    await card(two.page, "Title by the teammate").waitFor();
    const made = await Promise.all([one.ob("add", "OB", "New at the host"), two.ob("add", "OB", "New at the teammate")]);
    expect(made[0].id === made[1].id, "different numbers");
    await one.ob("delete", "OB-10", "--yes");
    await two.ob("edit", "OB-10", "--title", "Changed after it was deleted");
    await two.ob("move", "OB-11", "Done");
    await one.ob("lane-edit", "OB", "Done", "--index", "0");
    await one.settled();
    proxy.up();
    await two.settled();
    await one.settled();
    await Promise.all([one, two].map((each) => card(each.page, "Title by the teammate").waitFor()));
    const entries = same(store, one, two);
    measured.push(`host: ${entries} History entries are the same in the server's store and both apps'`);
    expect((await two.invoke("team_state")).refused > 0, "nothing was refused");
  });
  await check("the server is turned off and on in Settings, and both catch up", async () => {
    await one.page.keyboard.press("Control+,");
    const settings = one.page.getByRole("dialog", { name: "Settings", exact: true });
    await settings.getByRole("navigation").getByRole("button", { name: "Hosting", exact: true }).click();
    await settings.getByText(`https://127.0.0.1:${port}`).waitFor();
    const toggle = settings.getByLabel("Run the team server while OpenBoard is open");
    await toggle.click();
    await settings.getByText("It is off.").waitFor();
    await settings.getByLabel("Keep this computer awake while the server runs").click();
    await two.status("Offline").waitFor();
    await Promise.all([one.ob("edit", "OB-8", "--title", "Made while the server was off"), two.ob("edit", "OB-9", "--title", "Made there meanwhile")]);
    await toggle.click();
    await settings.getByText("It is running.").waitFor();
    await one.shoot("host-settings");
    await settings.getByRole("button", { name: "Done", exact: true }).click();
    await Promise.all([one.settled(), two.settled()]);
    await one.settled();
    same(store, one, two);
  });
  await check("the server comes back with the app, and what was typed last is there", async () => {
    await card(one.page, "OB-12").click();
    await one.page.locator(".panel").getByLabel("Title", { exact: true }).fill("Typed right before leaving");
    const took = await one.quit("menu");
    measured.push(`host: leaving the app took ${took} ms`);
    await two.status("Offline").waitFor();
    await one.start();
    await one.status("Synced").waitFor({ timeout: 20_000 });
    await two.settled();
    await card(two.page, "Typed right before leaving").waitFor();
    const { ok: host } = await one.invoke("team_call", { method: "host_status", args: {} });
    expect(host.running && host.keep_awake && !host.error, JSON.stringify(host));
    await one.settled();
    same(store, one, two);
  });
});

const start = Date.now();
await Promise.all([onServer, onHost]);
for (const line of measured) console.log(line);
console.log(`${failures ? `${failures} check(s) failed` : "all checks passed"} after ${Math.round((Date.now() - start) / 1000)} s; screenshots in ${out}`);
process.exit(failures ? 1 : 0);
