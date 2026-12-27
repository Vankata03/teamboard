// End-to-end checks of the desktop app on Windows: starts the real debug build against stores in a
// temporary folder, drives its WebView2 over the Chrome DevTools Protocol (Playwright), and checks
// the store with the `openboard` command. Input goes to the web view only, never to the system's
// mouse or keyboard. Prints PASS and FAIL lines, saves screenshots of every screen in light and
// dark with a text summary of each (`screens.txt`), and exits 1 on any failure.
//
//   pnpm tauri build --debug --no-bundle && cargo build -p openboard-cli
//   node tests/e2e.mjs [output folder]
//
// Never touches the real store: APPDATA and OPENBOARD_STORE point into the output folder.

import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright-core";
import { image, screens } from "./screens.mjs";
import { debugPort } from "./team-server.mjs";

const root = resolve(import.meta.dirname, "../..");
const exe = join(root, "target/debug/openboard-desktop.exe");
const cli = join(root, "target/debug/openboard.exe");
const out = resolve(process.argv[2] ?? join(tmpdir(), "openboard-e2e"));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

let failures = 0;
const pass = (name) => console.log(`PASS ${name}`);
const fail = (name, why) => {
  failures++;
  console.log(`FAIL ${name}: ${why}`);
};
/** The page under test, for a screenshot of what a failed check saw. */
let current = null;
/** OPENBOARD_E2E_ONLY runs only the checks whose names match it, for a quick look at one feature. */
const only = process.env.OPENBOARD_E2E_ONLY ? new RegExp(process.env.OPENBOARD_E2E_ONLY, "i") : null;
async function check(name, work) {
  if (only && !only.test(name)) return;
  try {
    await work();
    pass(name);
  } catch (error) {
    fail(name, error.message.split("\n")[0]);
    if (current) await shootFailure(current, name);
  }
}
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// `windowsHide`: debug builds are console programs, and their console would open on the main screen.
// `stdio: "pipe"` keeps an expected refusal's message out of the report; it is in the thrown error.
// Connector secrets go to a file of the run's own, never the system's password store.
process.env.OPENBOARD_SECRETS = "file";
const run = (args) => execFileSync(cli, args, { encoding: "utf8", windowsHide: true, stdio: "pipe" });
const ob = (store, ...args) => JSON.parse(run(["--store", store, ...args]));
/** An empty store; the app and the command fill in the rest when they open it. */
const makeStore = (path) => writeFileSync(path, "");
/** Makes the store refuse edits of a work item's title and notes, as a full disk would, until the answer is called. */
function refuseEdits(store) {
  const change = (sql) => {
    const database = new DatabaseSync(store);
    try {
      database.exec(`PRAGMA busy_timeout = 5000; ${sql}`);
    } finally {
      database.close();
    }
  };
  change("CREATE TRIGGER e2e_refuse BEFORE UPDATE OF title, notes ON task WHEN new.title <> old.title OR new.notes <> old.notes BEGIN SELECT RAISE(ABORT, 'refused by the test'); END");
  return () => change("DROP TRIGGER e2e_refuse");
}

/** The registry key (under HKCU) that stands in for the user's environment. */
const pathKey = `Software\\OpenBoardE2E-${process.pid}`;
const reg = (...args) => execFileSync("reg", args, { encoding: "utf8", windowsHide: true, stdio: "pipe" });
/** Starts the app with `env` and returns the page and a way to stop it. */
async function launch(name, env) {
  const debug = await debugPort();
  const data = join(out, name);
  mkdirSync(data, { recursive: true });
  const child = spawn(exe, [], {
    env: {
      ...process.env,
      APPDATA: join(data, "appdata"),
      OPENBOARD_STORE: "",
      // Opens on a second monitor when there is one, without taking focus.
      OPENBOARD_TEST_WINDOW: "secondary",
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debug}`,
      // A web view profile of the run's own: one shared with another running copy of the app
      // (another worktree's run) refuses to start with other browser arguments.
      WEBVIEW2_USER_DATA_FOLDER: join(data, "webview"),
      // Settings edits this registry key in place of the user's PATH.
      OPENBOARD_TEST_PATH_KEY: pathKey,
      ...env,
    },
    stdio: "ignore",
    windowsHide: true,
  });
  let browser;
  for (let attempt = 0; attempt < 60 && !browser; attempt++) {
    await sleep(500);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${debug}`).catch(() => undefined);
  }
  if (!browser) throw new Error("the app's web view never opened its debugging port");
  let page;
  for (let attempt = 0; attempt < 40 && !page; attempt++) {
    page = browser.contexts()[0]?.pages().find((p) => /^(https?|tauri):/.test(p.url())); // not DevTools, nor the blank page before the app's
    if (!page) await sleep(250);
  }
  await page.waitForLoadState("domcontentloaded");
  // Listens before the reload below, so it hears a whole start of the page. Tauri's fallback counts
  // only from the reloaded page on: the reload cuts off requests the first one still had open.
  let reloaded = false;
  page.on("console", (message) => {
    const text = message.text();
    if (/content security policy/i.test(text) || (reloaded && /IPC custom protocol failed/i.test(text))) blocked.push(`${name}: ${message.text().slice(0, 300)}`);
  });
  // The web view keeps its storage in the user's profile: start each run from the defaults.
  await page.evaluate(() => localStorage.clear());
  page.once("framenavigated", () => (reloaded = true));
  await page.reload();
  await page.waitForLoadState("domcontentloaded");
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") problems.push(`${message.type()}: ${message.text().slice(0, 200)}`);
  });
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message.slice(0, 200)}`));
  // A check that waits longer says so: one failure that leaves a dialog open must not cost minutes.
  page.setDefaultTimeout(8000);
  current = page;
  return {
    page,
    pid: child.pid,
    stop: async () => {
      await browser.close().catch(() => {});
      child.kill();
      await sleep(500);
    },
  };
}

/** Console errors and warnings of the page under test since the last summary. */
const problems = [];
/** What the content security policy refused, over the whole run. */
const blocked = [];

const { shoot, shootFailure } = screens(out, () => problems.splice(0));

// 1. A fresh machine: setup, then the first workspace takes the default store.
{
  const { page, stop } = await launch("setup", {});
  const appdata = join(out, "setup", "appdata", "OpenBoard");
  await check("setup shows on a fresh machine", async () => {
    await page.getByText("Welcome to OpenBoard").waitFor({ timeout: 10000 });
    expect(await page.locator(".app-mark").evaluate((image) => image.decode().then(() => image.naturalWidth > 0)), "the app's mark didn't load");
    await shoot(page, "setup");
  });
  await check("Just me creates a local workspace on the default store", async () => {
    await page.getByLabel("Workspace name").fill("E2E Personal");
    await page.getByRole("button", { name: "Create workspace" }).click();
    await page.locator(".workspace-menu button").first().waitFor({ timeout: 10000 });
    expect(existsSync(join(appdata, "OpenBoard.sqlite")), "no OpenBoard.sqlite in the data folder");
    const registry = JSON.parse(readFileSync(join(appdata, "workspaces.json"), "utf8"));
    expect(registry.workspaces[0]?.name === "E2E Personal", `registry: ${JSON.stringify(registry)}`);
    await shoot(page, "empty-workspace");
  });
  await stop();
}

// 1b. The workspace used last doesn't open: the app says so instead of offering a first run.
{
  const appdata = join(out, "failure", "appdata", "OpenBoard");
  mkdirSync(join(appdata, "Other"), { recursive: true });
  const broken = join(appdata, "OpenBoard.sqlite");
  const junk = "this is no database ".repeat(200);
  writeFileSync(broken, junk);
  const good = join(appdata, "Other", "OpenBoard.sqlite");
  makeStore(good);
  const registry = join(appdata, "workspaces.json");
  const workspace = (id, name, path) => ({ id, name, kind: "local", path });
  const list = JSON.stringify({ workspaces: [workspace("w1", "Broken one", broken), workspace("w2", "Good one", good)], current: "w1" });
  writeFileSync(registry, list);
  const opened = join(out, "failure", "opened.txt");
  const { page, stop } = await launch("failure", { OPENBOARD_TEST_OPEN: opened });
  const title = page.getByRole("heading", { name: "Can't open your data" });
  await check("a store that doesn't open is named on start, and Show in folder shows it", async () => {
    await title.waitFor({ timeout: 10000 });
    await page.getByText("The workspace “Broken one” didn't open.").waitFor();
    await page.getByText(broken).waitFor();
    await shoot(page, "launch-failure");
    await page.getByRole("button", { name: "Show in folder" }).click();
    for (let tries = 0; !existsSync(opened) && tries < 50; tries++) await sleep(100);
    expect(readFileSync(opened, "utf8").includes(`reveal ${broken}`), "the file wasn't shown");
    await page.getByRole("button", { name: "Try again" }).click();
    await sleep(500);
    expect(await title.isVisible(), "still broken, but the failure went away");
    expect(readFileSync(broken, "utf8") === junk, "the file that didn't open was changed");
  });
  await check("a list of workspaces that can't be read fails too, until it can", async () => {
    writeFileSync(registry, "{ half");
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByText("The list of your workspaces didn't open.").waitFor();
    await page.getByText(registry).waitFor();
    writeFileSync(registry, list);
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByText("The workspace “Broken one” didn't open.").waitFor();
  });
  await check("the failure screen opens another workspace", async () => {
    await page.getByRole("button", { name: "Good one" }).click();
    await page.getByText("No projects in Good one yet.").first().waitFor();
    expect(JSON.parse(readFileSync(registry, "utf8")).current === "w2", "the workspace opened isn't the one used last");
  });
  await stop();
}

// 1c. The workspace used last has lost its file, and what was typed before a crash comes back.
{
  const appdata = join(out, "crash", "appdata", "OpenBoard");
  mkdirSync(join(appdata, "Other"), { recursive: true });
  const main = join(appdata, "OpenBoard.sqlite");
  const other = join(appdata, "Other", "OpenBoard.sqlite");
  const registry = join(appdata, "workspaces.json");
  const listed = () => JSON.parse(readFileSync(registry, "utf8"));
  const workspace = (id, name, path) => ({ id, name, kind: "local", path });
  makeStore(main);
  makeStore(other);
  ob(main, "project-add", "Crash", "--key", "CR");
  for (const title of ["First", "Second", "Third"]) ob(main, "add", "CR", title, "--status", "todo");
  writeFileSync(registry, JSON.stringify({ workspaces: [workspace("w1", "Main", main), workspace("w2", "Other", other)], current: "w1" }));
  const title = (page) => page.locator(".panel").getByLabel("Title", { exact: true });
  const type = async (page, card, text) => {
    await page.locator(".card", { hasText: card }).first().click();
    await title(page).fill(text);
  };
  const drafts = join(appdata, "unsaved.json");
  const keeps = async (text) => {
    for (let tries = 0; !(existsSync(drafts) && readFileSync(drafts, "utf8").includes(text)) && tries < 30; tries++) await sleep(50);
    expect(readFileSync(drafts, "utf8").includes(text), "the text isn't on the disk");
  };
  const becomes = async (id, text) => {
    for (let tries = 0; ob(main, "show", id).title !== text && tries < 50; tries++) await sleep(100);
    expect(ob(main, "show", id).title === text, ob(main, "show", id).title);
  };

  // `stop` kills the process, as logging out or a crash does: nothing is asked and nothing saved.
  let { page, stop } = await launch("crash", {});
  await check("what is being typed is kept on the disk before it saves", async () => {
    await type(page, "First", "First, typed");
    await keeps("First, typed");
    expect(ob(main, "show", "CR-1").title === "First", "it was saved already, so this shows nothing");
  });
  await stop();
  ({ page, stop } = await launch("crash", {}));
  await check("after a crash the next start saves what was typed", async () => {
    await becomes("CR-1", "First, typed");
    for (let tries = 0; existsSync(drafts) && tries < 50; tries++) await sleep(100);
    expect(!existsSync(drafts), "it is still kept as unsaved");
    await type(page, "Second", "Second, typed");
    await keeps("Second, typed");
  });
  await stop();
  ob(main, "edit", "CR-2", "--title", "Second, by an agent");
  ({ page, stop } = await launch("crash", {}));
  await check("what somebody has changed since is not overwritten, but offered", async () => {
    const notice = page.locator(".notice", { hasText: "it has been changed again since" });
    await notice.waitFor();
    expect(ob(main, "show", "CR-2").title === "Second, by an agent", "the agent's title is gone");
    await shoot(page, "text-from-before");
    await notice.getByRole("button", { name: "Save the title of CR-2 as typed" }).click();
    await becomes("CR-2", "Second, typed");
    await notice.waitFor({ state: "detached" });
  });

  const away = `${other}.away`;
  await check("a workspace whose file is gone says so and can go off the list", async () => {
    renameSync(other, away);
    await page.locator(".workspace-menu button").first().click();
    await page.getByRole("menuitemcheckbox", { name: "Other" }).or(page.getByRole("menuitem", { name: "Other" })).or(page.getByRole("menuitemradio", { name: "Other" })).first().click();
    const dialog = page.getByRole("dialog", { name: "The file of “Other” is missing" });
    await dialog.waitFor();
    await shoot(page, "workspace-missing");
    await dialog.getByRole("button", { name: "Take off the list" }).click();
    await dialog.waitFor({ state: "detached" });
    expect(listed().workspaces.length === 1 && listed().current === "w1", JSON.stringify(listed()));
    expect(!existsSync(other) && existsSync(away), "a file was made or deleted");
  });
  await stop();
  renameSync(main, `${main}.away`);
  ({ page, stop } = await launch("crash", {}));
  await check("a start without the file makes no empty workspace, and opens it once it's back", async () => {
    await page.getByRole("heading", { name: "Can't open your data" }).waitFor();
    await page.getByText("The file of Main isn't there any more.").waitFor();
    await shoot(page, "launch-missing");
    expect(!existsSync(main), "an empty file took its place");
    renameSync(`${main}.away`, main);
    await page.getByRole("button", { name: "Try again" }).click();
    await page.locator(".card", { hasText: "First, typed" }).first().waitFor();
  });
  await stop();
}

// 2. Everyday work on the sample data, with the store pinned to a file of the run's own.
{
  const store = join(out, "main", "store.sqlite");
  mkdirSync(join(out, "main"), { recursive: true });
  // Export and import use this file in place of their dialogs.
  const exchange = join(out, "main", "exchange.json");
  // Links and files the app would hand to the browser or file manager are written here instead.
  const opened = join(out, "main", "opened.txt");
  const openedLines = () => (existsSync(opened) ? readFileSync(opened, "utf8").trim().split(/\r?\n/) : []);
  const waitOpened = async (line) => {
    for (let tries = 0; !openedLines().includes(line) && tries < 50; tries++) await sleep(100);
    expect(openedLines().includes(line), `opened: ${openedLines().join(" | ")}`);
  };
  // The file or folder a connector's dialogs answer.
  const picked = join(out, "main", "picked.txt");
  const { page, stop } = await launch("main", { OPENBOARD_TEST_PICK: picked, OPENBOARD_STORE: store, OPENBOARD_TEST_FILE: exchange, OPENBOARD_TEST_OPEN: opened });
  // The app creates the store; the command fills it while the app runs, which also checks live reload.
  for (let attempt = 0; attempt < 40 && !existsSync(store); attempt++) await sleep(250);
  run(["--store", store, "import", join(root, "samples/sample-data.json")]);

  /** Opens Settings at a pane and answers its dialog. */
  const openSettings = async (pane) => {
    await page.keyboard.press("Control+,");
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    await settings.getByRole("navigation").getByRole("button", { name: pane, exact: true }).click();
    return settings;
  };

  /** Clicks the copy the page would put on the clipboard, and answers it. */
  const copies = async (work) => {
    await page.evaluate(() => {
      window.copiedText = null;
      navigator.clipboard.writeText = async (text) => void (window.copiedText = text);
    });
    await work();
    await page.waitForFunction(() => window.copiedText !== null, null, { timeout: 3000 });
    return page.evaluate(() => window.copiedText);
  };
  /** Waits until `read` gives what's wanted, then answers whatever it gave last. */
  const settled = async (read, wanted) => {
    for (let tries = 0; read() !== wanted && tries < 40; tries++) await sleep(100);
    return read();
  };

  const eventually = async (what, read, test) => {
    let seen = await read();
    for (let tries = 0; !test(seen) && tries < 40; tries++) {
      await sleep(100);
      seen = await read();
    }
    expect(test(seen), `${what}: ${JSON.stringify(seen)}`);
  };
  await check("live reload shows imported data", async () => {
    await page.locator(".sidebar-row", { hasText: "OpenBoard App" }).click({ timeout: 10000 });
    await page.locator(".card", { hasText: "OB-7" }).waitFor();
    await shoot(page, "board");
  });

  await check("dragging a card to another lane moves it", async () => {
    const card = page.locator(".card", { hasText: "OB-7" });
    const lane = page.locator(".lane", { has: page.locator(".lane-name", { hasText: /^In Progress$/ }) });
    const from = await card.boundingBox();
    const to = await lane.locator(".lane-items").boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    for (let step = 1; step <= 12; step++) {
      await page.mouse.move(from.x + ((to.x + 40 - from.x) * step) / 12, from.y + ((to.y + 20 - from.y) * step) / 12);
      await sleep(16);
    }
    await page.mouse.up();
    await sleep(800);
    const task = ob(store, "show", "OB-7");
    expect(task.lane === "In Progress", `OB-7 is in ${task.lane}`);
    expect((await lane.locator(".card", { hasText: "OB-7" }).count()) === 1, "the card isn't drawn in In Progress");
  });

  await check("reordering inside a lane keeps the drop position", async () => {
    const lane = page.locator(".lane", { has: page.locator(".lane-name", { hasText: /^To Do$/ }) });
    const cards = lane.locator(".card");
    const last = cards.nth((await cards.count()) - 1);
    const dragged = (await last.locator(".card-id").innerText()).trim();
    const from = await last.boundingBox();
    const to = await cards.nth(0).boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    for (let step = 1; step <= 12; step++) {
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 + ((to.y + 5 - from.y - from.height / 2) * step) / 12);
      await sleep(16);
    }
    await page.mouse.up();
    await sleep(800);
    const drawn = (await lane.locator(".card .card-id").allInnerTexts()).map((text) => text.trim());
    const stored = ob(store, "tasks", "OB", "--status", "todo").filter((task) => task.lane === "To Do").map((task) => task.id);
    expect(drawn[0] === dragged, `drawn order is ${drawn.join(", ")}, dragged ${dragged}`);
    expect(stored[0] === dragged, `stored order is ${stored.join(", ")}, dragged ${dragged}`);
  });

  await check("the task panel saves the title after a pause", async () => {
    await page.locator(".card", { hasText: "OB-8" }).click();
    const title = page.getByLabel("Title");
    await title.fill("Drag lanes to reorder them (edited)");
    await sleep(2600);
    expect(ob(store, "show", "OB-8").title === "Drag lanes to reorder them (edited)", "title not saved");
  });

  await check("unsaved title and notes show a ✓ that saves them now", async () => {
    const was = ob(store, "show", "OB-8").title;
    const save = page.getByRole("button", { name: "Save the title" });
    expect((await save.count()) === 0, "a ✓ with nothing to save");
    await page.getByLabel("Title").fill("Saved by the check mark");
    await save.waitFor({ timeout: 1000 });
    await shoot(page, "unsaved-title");
    await save.click();
    // At once: the pause that saves on its own is 2 s.
    for (let tries = 0; ob(store, "show", "OB-8").title !== "Saved by the check mark" && tries < 10; tries++) await sleep(100);
    expect(ob(store, "show", "OB-8").title === "Saved by the check mark", "not saved at once");
    await save.waitFor({ state: "detached" });
    await page.getByLabel("Title").fill(was);
    await page.keyboard.press("Enter");
    expect((await settled(() => ob(store, "show", "OB-8").title, was)) === was, "Enter didn't save");

    await page.locator(".panel .cm-content").click();
    await page.keyboard.insertText("typed");
    await page.getByRole("button", { name: "Save the notes" }).click();
    await page.getByRole("button", { name: "Save the notes" }).waitFor({ state: "detached" });
    expect((await settled(() => ob(store, "show", "OB-8").notes.includes("typed"), true)) === true, "notes not saved");
    run(["--store", store, "edit", "OB-8", "--notes", ""]);
    await page.getByLabel("Title").click();
    await page.locator(".panel .cm-line", { hasText: "typed" }).waitFor({ state: "detached" });
  });

  await check("a save from the panel keeps what an agent changed meanwhile", async () => {
    // Typed first, so the panel's copy is older than the agent's edit when it saves.
    await page.getByLabel("Title").fill("Typed over an agent's edit");
    run(["--store", store, "edit", "OB-8", "--priority", "low"]);
    await page.keyboard.press("Enter");
    expect((await settled(() => ob(store, "show", "OB-8").title, "Typed over an agent's edit")) === "Typed over an agent's edit", "title not saved");
    expect(ob(store, "show", "OB-8").priority === "low", `priority went back to ${ob(store, "show", "OB-8").priority}`);
    await sleep(1200);
    await page.getByLabel("Title").fill("Drag lanes to reorder them (edited)");
    await page.keyboard.press("Enter");
    await settled(() => ob(store, "show", "OB-8").title, "Drag lanes to reorder them (edited)");
  });

  await check("a title and notes the store refuses stay typed, also with the panel closed, and save once it takes them", async () => {
    const [was, noted] = [ob(store, "show", "OB-8").title, ob(store, "show", "OB-8").notes];
    const waiting = page.locator(".notice", { hasText: "OB-8" });
    const field = page.locator(".panel").getByLabel("Title", { exact: true });
    const takeAgain = refuseEdits(store);
    try {
      await field.fill("Refused at first");
      await field.press("Enter");
      await field.press("Tab");
      await waiting.filter({ hasText: "title" }).waitFor({ timeout: 5000 });
      expect((await field.inputValue()) === "Refused at first", `the field went back to ${await field.inputValue()}`);
      await page.locator(".panel .cm-content").click();
      await page.keyboard.insertText("Refused notes. ");
      await field.focus();
      await waiting.filter({ hasText: "notes" }).waitFor({ timeout: 5000 });
      await shoot(page, "unsaved-notice");
      await page.locator(".panel").getByRole("button", { name: "Close", exact: true }).click();
      await waiting.first().getByRole("button", { name: "Open OB-8" }).click();
      expect((await field.inputValue()) === "Refused at first", "the panel opened again without the title");
      expect((await page.locator(".panel .cm-content").innerText()).includes("Refused notes."), "the panel opened again without the notes");
      expect(ob(store, "show", "OB-8").title === was, "the store took it");
    } finally {
      takeAgain();
    }
    await eventually("saved by itself", () => ob(store, "show", "OB-8").title, (title) => title === "Refused at first");
    await eventually("the notes saved too", () => ob(store, "show", "OB-8").notes, (notes) => notes.includes("Refused notes."));
    await waiting.first().waitFor({ state: "detached" });
    run(["--store", store, "edit", "OB-8", "--title", was, "--notes", noted]);
    await eventually("the panel follows", () => field.inputValue(), (title) => title === was);
    await page.getByRole("alert").waitFor({ state: "detached" });
  });

  await check("a refused rename on a card keeps the typed title, and Escape drops it", async () => {
    const card = page.locator(".card", { hasText: "OB-8" });
    const field = card.getByLabel("Rename");
    const was = ob(store, "show", "OB-8").title;
    const takeAgain = refuseEdits(store);
    try {
      await card.locator(".card-title").click();
      await field.fill("Refused rename");
      await field.press("Enter");
      await page.locator(".notice", { hasText: "OB-8" }).waitFor({ timeout: 5000 });
      await card.locator(".card-title").click();
      expect((await field.inputValue()) === "Refused rename", `the field opened with ${await field.inputValue()}`);
      await field.press("Escape");
      await page.locator(".notice").waitFor({ state: "detached" });
    } finally {
      takeAgain();
    }
    expect(ob(store, "show", "OB-8").title === was, "the dropped title was saved");
  });

  await check("a new item the store takes only half of is finished by Create, not made again", async () => {
    const takeAgain = refuseEdits(store);
    const sheet = page.getByRole("dialog", { name: "New work item" });
    try {
      await page.keyboard.press("Control+N");
      await sheet.getByLabel("Title").fill("E2E half made");
      await sheet.locator(".cm-content").click();
      await page.keyboard.insertText("its notes");
      await sheet.getByRole("button", { name: "Create", exact: true }).click();
      await sheet.getByText("not everything in it was saved").waitFor({ timeout: 5000 });
    } finally {
      takeAgain();
    }
    await sheet.getByRole("button", { name: "Create", exact: true }).click();
    await sheet.waitFor({ state: "detached" });
    const made = ob(store, "tasks", "OB").filter((task) => task.title === "E2E half made");
    expect(made.length === 1, `${made.length} items made`);
    expect(ob(store, "show", made[0].id).notes === "its notes", "its notes are missing");
    run(["--store", store, "delete", made[0].id, "--yes"]);
    await page.locator(".card", { hasText: "E2E half made" }).waitFor({ state: "detached" });
    await page.locator(".card", { hasText: "OB-8" }).locator(".card-id").click();
  });

  await check("priority saves at once", async () => {
    await page.locator(".property", { hasText: "Priority" }).locator("select").selectOption("urgent");
    await sleep(500);
    expect(ob(store, "show", "OB-8").priority === "urgent", `priority is ${ob(store, "show", "OB-8").priority}`);
  });

  await check("notes: typing saves, the checklist draws and toggles", async () => {
    const editor = page.locator(".markdown-editor .cm-content");
    await editor.click();
    // One insertion, not keystrokes: Return in a list continues the list, as in Obsidian.
    await page.keyboard.insertText("# Plan\n- [ ] first step\n- second\n\nlast line");
    await page.getByLabel("Title").click();
    await sleep(600);
    const notes = ob(store, "show", "OB-8").notes;
    expect(notes.includes("- [ ] first step"), `notes are ${JSON.stringify(notes)}`);
    const box = page.locator(".md-checkbox").first();
    await box.waitFor({ timeout: 3000 });
    await shoot(page, "task-panel");
    await box.click();
    await sleep(2600);
    expect(ob(store, "show", "OB-8").notes.includes("- [x] first step"), "checkbox didn't toggle the text");
    expect((await page.locator(".md-bullet").count()) >= 1, "no bullet drawn");
  });

  await check("notes: a rule draws, a fence is one panel with its label, colors, and a copy button", async () => {
    const code = "name: openboard # the app\ncount: 3";
    run(["--store", store, "edit", "OB-8", "--notes", `Intro\n\n---\n\n\`\`\`yaml\n${code}\n\`\`\`\n\n\`\`\`\nplain text\n\`\`\`\n\nAfter`]);
    const panel = page.locator(".panel .markdown-editor");
    await panel.locator(".md-code-label", { hasText: "yaml" }).waitFor({ timeout: 5000 });
    expect((await panel.locator(".md-rule").count()) === 1, "the rule isn't drawn");
    expect((await panel.locator(".cm-line.md-code-first").count()) === 2, "not one panel per fence");
    expect((await panel.locator(".cm-line.md-code-last").count()) === 2, "a panel doesn't close");
    expect((await panel.locator(".cm-line.md-code-gap").count()) === 3, "bare fence lines don't fold");
    // The YAML grammar loads on first use: a key, a number, and a comment each get a color of their own.
    const colors = () =>
      panel.locator(".cm-line.md-code").evaluateAll((lines) => {
        const spans = lines.flatMap((line) => [...line.querySelectorAll("span")]).filter((span) => !span.children.length);
        return new Set(spans.map((span) => getComputedStyle(span).color)).size;
      });
    for (let tries = 0; (await colors()) < 3 && tries < 30; tries++) await sleep(100);
    expect((await colors()) >= 3, `only ${await colors()} colors in the code`);
    await shoot(page, "notes-code");
    // The copy button copies the code without its fences, and the caret stays where it was.
    await page.evaluate(() => {
      window.copiedCode = null;
      navigator.clipboard.writeText = async (text) => void (window.copiedCode = text);
    });
    await panel.locator(".md-code-copy").first().click();
    expect((await page.evaluate(() => window.copiedCode)) === code, `copied ${JSON.stringify(await page.evaluate(() => window.copiedCode))}`);
    await panel.locator(".md-code-copy.copied").waitFor({ timeout: 2000 });
    expect((await panel.locator(".cm-line.md-code-fence").count()) === 0, "the copy click moved the caret");
    // On the caret's line a fence shows its Markdown.
    await panel.locator(".cm-line", { hasText: "count: 3" }).click();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await panel.locator(".cm-line.md-code-fence", { hasText: "```yaml" }).waitFor({ timeout: 2000 });
    await page.getByLabel("Title").click();
    await panel.locator(".md-code-label", { hasText: "yaml" }).waitFor({ timeout: 2000 });
  });

  await check("notes: the editor grows with its text, then scrolls", async () => {
    const editor = page.locator(".panel .markdown-editor .cm-editor");
    const short = (await editor.boundingBox()).height;
    expect(short >= 150 && short < 360, `with a short note the editor is ${short}px tall`);
    run(["--store", store, "edit", "OB-8", "--notes", Array.from({ length: 60 }, (_, line) => `line ${line + 1}`).join("\n")]);
    await page.locator(".panel .cm-line", { hasText: "line 1" }).first().waitFor({ timeout: 5000 });
    await sleep(200);
    const tall = (await editor.boundingBox()).height;
    expect(Math.abs(tall - 360) <= 1, `with a long note the editor is ${tall}px tall`);
    const scroller = page.locator(".panel .markdown-editor .cm-scroller");
    expect(await scroller.evaluate((node) => node.scrollHeight > node.clientHeight + 100), "the long note doesn't scroll");
  });

  await check("History lists the edits", async () => {
    await page.getByRole("tab", { name: "History" }).click();
    await page.locator(".history-entry").first().waitFor({ timeout: 5000 });
    expect((await page.locator(".history-entry").count()) >= 2, "fewer than two entries");
    await shoot(page, "history");
  });

  await check("Restore this sets a History entry's value back", async () => {
    // An entry brings back the value it set: move off Urgent, then restore the entry that set it.
    await page.getByRole("tab", { name: "Details" }).click();
    await page.locator(".property", { hasText: "Priority" }).locator("select").selectOption("low");
    await sleep(500);
    await page.getByRole("tab", { name: "History" }).click();
    const entries = page.locator(".history-entry");
    await entries.filter({ hasText: "→ Low" }).first().waitFor({ timeout: 5000 });
    const before = await entries.count();
    await entries.filter({ hasText: "→ Urgent" }).first().getByRole("button", { name: "Restore this" }).click();
    await page.waitForFunction((count) => document.querySelectorAll(".history-entry").length > count, before, { timeout: 5000 });
    const priority = ob(store, "show", "OB-8").priority;
    expect(priority === "urgent", `priority is ${priority}`);
    await page.getByRole("tab", { name: "Details" }).click();
  });

  await check("archive and restore a work item", async () => {
    await page.getByRole("button", { name: "Archive", exact: true }).click();
    await sleep(500);
    expect((await page.locator(".card", { hasText: "OB-8" }).count()) === 0, "still on the board");
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitemradio", { name: "Archived work items" }).click();
    await page.locator(".list-row", { hasText: "OB-8" }).waitFor();
    await shoot(page, "archived");
    await page.locator(".list-row", { hasText: "OB-8" }).getByRole("button", { name: "Restore" }).click();
    await sleep(500);
    await page.getByRole("button", { name: "Back to board" }).click();
    await page.locator(".card", { hasText: "OB-8" }).waitFor();
  });

  await check("Ctrl+K finds a work item and opens it", async () => {
    await page.keyboard.press("Control+K");
    await page.getByPlaceholder("Search work items").fill("calendar layout");
    await page.locator(".palette-row", { hasText: "Calendar layout" }).waitFor();
    await shoot(page, "search");
    await page.keyboard.press("Enter");
    await page.getByLabel("Title").and(page.locator('[value^="Calendar layout"]')).waitFor({ timeout: 5000 });
  });

  await check("filters show only the chosen type", async () => {
    await page.getByRole("button", { name: "Filters" }).click();
    await page.getByRole("group", { name: "Type" }).getByLabel("Bug").check();
    await sleep(300);
    const bugs = ob(store, "tasks", "OB", "--all").filter((task) => task.type === "bug").length;
    const drawn = await page.locator(".board .card").count();
    expect(drawn === bugs && bugs > 0, `${drawn} cards drawn, ${bugs} bugs in the store`);
    await shoot(page, "filters");
    await page.getByRole("button", { name: "Clear filters" }).click();
    await page.keyboard.press("Escape");
  });

  await check("Display hides and shows the backlog", async () => {
    const backlog = page.locator(".lane", { has: page.locator(".lane-name", { hasText: /^Backlog$/ }) });
    await page.getByRole("button", { name: "Display" }).click();
    await shoot(page, "display");
    await page.getByLabel("Show the backlog on the board").uncheck();
    await sleep(200);
    expect((await backlog.count()) === 0, "backlog still shown");
    await page.getByLabel("Show the backlog on the board").check();
    await page.keyboard.press("Escape");
    await backlog.waitFor();
  });

  await check("due date and module save from the panel", async () => {
    await page.locator(".card", { hasText: "OB-7" }).click();
    const due = page.locator(".panel").getByRole("button", { name: /^Due date: / });
    const calendar = page.locator(".panel").getByRole("dialog", { name: "Due date" });
    await due.click();
    await shoot(page, "due-date");
    // By keyboard: a day back and a week on from the day it starts at.
    const day = await calendar.locator(".calendar-day:focus").getAttribute("data-day");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await calendar.waitFor({ state: "detached" });
    const expected = await page.evaluate((day) => {
      const [year, month, date] = day.split("-").map(Number);
      const to = new Date(year, month - 1, date + 6);
      return `${to.getFullYear()}-${String(to.getMonth() + 1).padStart(2, "0")}-${String(to.getDate()).padStart(2, "0")}`;
    }, day);
    expect((await settled(() => ob(store, "show", "OB-7").due, expected)) === expected, `due is ${ob(store, "show", "OB-7").due}, not ${expected}`);
    await due.click();
    await calendar.getByRole("button", { name: "Next month" }).click();
    await page.keyboard.press("Escape");
    await calendar.waitFor({ state: "detached" });
    expect((await page.locator(".panel").count()) === 1, "Escape closed the panel with the calendar");
    await due.click();
    await calendar.getByRole("button", { name: "No due date" }).click();
    expect((await settled(() => ob(store, "show", "OB-7").due ?? null, null)) === null, "the due date stayed");
    await due.click();
    await calendar.getByRole("button", { name: "Today", exact: true }).click();
    const today = await page.evaluate(() => new Date().toLocaleDateString("sv"));
    await page.locator(".property", { hasText: "Module" }).locator("select").selectOption({ label: "Board" });
    await sleep(600);
    const task = ob(store, "show", "OB-7");
    expect(task.due === today, `due is ${task.due}`);
    expect(task.module === "Board", `module is ${task.module}`);
    await page.locator(".card", { hasText: "OB-7" }).locator(".due-chip").waitFor({ timeout: 3000 });
  });

  await check("the panel's label editor sets, removes and creates labels", async () => {
    const labels = () => ob(store, "show", "OB-7").labels;
    const known = ob(store, "projects").find((p) => p.key === "OB").labels;
    const other = known.find((label) => !labels().includes(label));
    const open = page.locator(".panel").getByRole("button", { name: "Add or remove labels" });
    const editor = page.locator(".panel").getByRole("dialog", { name: "Add or remove labels" });
    await open.click();
    await shoot(page, "label-editor");
    const [inner, outer] = [await editor.boundingBox(), await page.locator(".panel").boundingBox()];
    expect(inner.x + inner.width <= outer.x + outer.width, "the label editor runs past the panel's edge");
    await editor.getByRole("checkbox", { name: other, exact: true }).click();
    expect((await settled(() => labels().includes(other), true)) === true, `labels are ${labels()}`);
    await editor.getByRole("checkbox", { name: other, exact: true }).click();
    expect((await settled(() => labels().includes(other), false)) === false, `labels are ${labels()}`);
    await editor.getByLabel("Find or create a label").fill("Made in the panel");
    await editor.getByRole("button", { name: "Create “Made in the panel”" }).waitFor();
    await page.keyboard.press("Enter");
    expect((await settled(() => labels().includes("Made in the panel"), true)) === true, `labels are ${labels()}`);
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "detached" });
    await page.locator(".panel .label-editor .chip", { hasText: "Made in the panel" }).waitFor();
  });

  await check("Escape closes the work item from the board and from a field in its panel", async () => {
    const card = page.locator(".card", { hasText: "OB-7" });
    await page.keyboard.press("Escape");
    await page.locator(".panel").waitFor({ state: "detached" });
    await card.locator(".card-id").click();
    const was = ob(store, "show", "OB-7").title;
    await page.locator(".panel-title").fill("Left with Escape");
    await page.keyboard.press("Escape");
    await page.locator(".panel").waitFor({ state: "detached" });
    expect((await settled(() => ob(store, "show", "OB-7").title, "Left with Escape")) === "Left with Escape", "what was typed is lost");
    run(["--store", store, "edit", "OB-7", "--title", was]);
    await card.locator(".card-title", { hasText: was }).waitFor();
  });

  await check("an agent's claim shows, and Release hands it back", async () => {
    run(["--store", store, "claim", "OB-9", "--agent", "claude"]);
    const card = page.locator(".card", { hasText: "OB-9" });
    await card.locator(".agent-chip", { hasText: "claude" }).waitFor({ timeout: 5000 });
    await card.click();
    await page.locator(".panel .agent-chip", { hasText: "claude · working" }).waitFor();
    await shoot(page, "agent");
    await page.getByRole("button", { name: "Release" }).click();
    await sleep(600);
    expect(ob(store, "show", "OB-9").agent_session === "idle", `session is ${ob(store, "show", "OB-9").agent_session}`);
  });

  await check("Ctrl+Alt+L and the palette release the selected item", async () => {
    const session = () => ob(store, "show", "OB-9").agent_session;
    const card = page.locator(".card", { hasText: "OB-9" });
    run(["--store", store, "claim", "OB-9", "--agent", "claude"]);
    await page.locator(".panel .agent-chip", { hasText: "claude · working" }).waitFor({ timeout: 5000 });
    await page.keyboard.press("Control+Alt+L");
    for (let tries = 0; session() !== "idle" && tries < 30; tries++) await sleep(100);
    expect(session() === "idle", `after Ctrl+Alt+L the session is ${session()}`);
    run(["--store", store, "claim", "OB-9", "--agent", "codex"]);
    await card.locator(".agent-chip", { hasText: "codex" }).waitFor({ timeout: 5000 });
    await page.keyboard.press("Control+K");
    await page.locator(".palette-input").fill("release");
    await page.getByRole("option", { name: /Release OB-9 from codex/ }).waitFor();
    await shoot(page, "palette-release");
    await page.keyboard.press("Enter");
    for (let tries = 0; session() !== "idle" && tries < 30; tries++) await sleep(100);
    expect(session() === "idle", `after the palette command the session is ${session()}`);
  });

  await check("Modules tab creates a module", async () => {
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+3");
    await page.getByRole("button", { name: "New module" }).click();
    await page.getByRole("dialog").getByLabel("Name", { exact: true }).fill("E2E Module");
    await page.getByRole("dialog").getByLabel("Description").fill("Made by the end-to-end run");
    await page.getByRole("button", { name: "Create module" }).click();
    await page.locator(".module-card", { hasText: "E2E Module" }).waitFor();
    expect(ob(store, "projects").find((p) => p.key === "OB").modules.includes("E2E Module"), "not in the store");
    await shoot(page, "modules");
  });

  await check("Labels tab adds, renames and deletes a label", async () => {
    await page.keyboard.press("Control+4");
    const labels = () => ob(store, "projects").find((p) => p.key === "OB").labels;
    await page.getByLabel("New label name").fill("E2E");
    await page.getByRole("button", { name: "Add label" }).click();
    await page.getByLabel("E2E name").waitFor();
    expect(labels().includes("E2E"), `labels are ${labels()}`);
    await page.getByLabel("E2E name").fill("E2E renamed");
    await page.keyboard.press("Enter");
    await page.getByLabel("E2E renamed name").waitFor();
    expect(labels().includes("E2E renamed"), `labels are ${labels()}`);
    await shoot(page, "labels");
    await page.locator(".manage-row", { has: page.getByLabel("E2E renamed name") }).getByRole("button", { name: "Delete" }).click();
    await page.getByRole("button", { name: "Delete label" }).click();
    await sleep(500);
    expect(!labels().includes("E2E renamed"), `labels are ${labels()}`);
  });

  await check("the New Work Item sheet creates items, and Create more keeps it open", async () => {
    await page.keyboard.press("Control+2");
    await page.keyboard.press("Control+N");
    const sheet = page.getByRole("dialog", { name: "New work item" });
    await sheet.getByLabel("Title").fill("E2E sheet one");
    await sheet.locator(".field", { hasText: "Priority" }).locator("select").selectOption("high");
    await sheet.getByRole("button", { name: "Design" }).click();
    await sheet.getByLabel("Create more").check();
    const due = sheet.getByRole("button", { name: /^Due date: / });
    await sheet.getByRole("button", { name: "In two weeks" }).click();
    expect(!(await due.innerText()).includes("None"), "the preset set no date");
    await sheet.getByRole("button", { name: "No due date" }).click();
    expect((await due.innerText()) === "None", "No due date left one");
    await due.click();
    await shoot(page, "new-task-sheet-due");
    await page.keyboard.press("Escape");
    await sheet.getByRole("dialog", { name: "Due date" }).waitFor({ state: "detached" });
    await sheet.getByRole("button", { name: "Tomorrow" }).click();
    await shoot(page, "new-task-sheet");
    await sheet.getByRole("button", { name: "Create", exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Title"]')?.value === "");
    await sheet.getByLabel("Title").fill("E2E sheet two");
    await page.keyboard.press("Enter");
    await sleep(600);
    await sheet.getByRole("button", { name: "Cancel" }).click();
    const made = ob(store, "tasks", "OB").filter((task) => task.title.startsWith("E2E sheet"));
    expect(made.length === 2, `${made.length} items made`);
    expect(made.every((task) => task.priority === "high" && task.labels.includes("Design")), JSON.stringify(made));
    expect(made.every((task) => task.due), `no due date: ${JSON.stringify(made)}`);
  });

  await check("a click on the selected card's title renames it in place", async () => {
    await page.keyboard.press("Escape");
    const title = () => ob(store, "show", "OB-9").title;
    const was = title();
    const card = page.locator(".card", { hasText: "OB-9" });
    const field = card.getByLabel("Rename");
    await card.locator(".card-title").click();
    await card.and(page.locator(".selected")).waitFor();
    expect((await field.count()) === 0, "the first click already renames");
    await card.locator(".card-title").click();
    // Spaces type: they don't pick the card up, as they do on the card itself.
    await field.fill("");
    await page.keyboard.type("Named on the card");
    await shoot(page, "rename-card");
    await page.keyboard.press("Enter");
    await card.locator(".card-title", { hasText: "Named on the card" }).waitFor();
    for (let tries = 0; title() !== "Named on the card" && tries < 30; tries++) await sleep(100);
    expect(title() === "Named on the card", `title is ${title()}`);

    await card.locator(".card-title").click();
    await field.fill("Dropped");
    await page.keyboard.press("Escape");
    await field.waitFor({ state: "detached" });
    expect((await card.count()) === 1 && title() === "Named on the card", "Escape saved, or closed the item");

    // Leaving saves; and a click straight into the panel's title doesn't bring the old one back.
    await card.locator(".card-title").click();
    await field.fill(was);
    await page.locator(".panel-title").click();
    for (let tries = 0; title() !== was && tries < 30; tries++) await sleep(100);
    await page.waitForFunction((was) => document.querySelector(".panel-title").value === was, was);
    await page.locator(".panel .copy-id").focus();
    await sleep(600);
    expect(title() === was, `after leaving the panel's title: ${title()}`);
    await page.keyboard.press("Escape");
  });

  await check("a lane's field adds work items one after another, at the end Settings says", async () => {
    const lane = page.locator(".lane", { has: page.locator(".lane-name", { hasText: /^To Do$/ }) });
    const field = lane.getByRole("textbox", { name: "New work item in To Do" });
    const stored = () => ob(store, "tasks", "OB", "--status", "todo").filter((task) => task.lane === "To Do").map((task) => task.title);
    const until = async (test) => {
      for (let tries = 0; !test(stored()) && tries < 40; tries++) await sleep(100);
      expect(test(stored()), `To Do holds ${stored().join(" | ")}`);
    };
    const before = stored().length;
    await lane.getByRole("button", { name: "+ New work item" }).click();
    await field.waitFor();
    // No waiting in between: they land in the order they were typed.
    for (const title of ["Lane one", "Lane two", "Lane three"]) {
      await page.keyboard.type(title);
      await page.keyboard.press("Enter");
    }
    await until((titles) => titles.length === before + 3);
    expect(stored().slice(-3).join() === "Lane one,Lane two,Lane three", `To Do holds ${stored().join(" | ")}`);
    await lane.locator(".card", { hasText: "Lane three" }).waitFor();
    expect(await field.evaluate((element) => element === document.activeElement), "the field lost the caret");
    await shoot(page, "lane-field");
    await page.keyboard.press("Escape");
    await field.waitFor({ state: "detached" });

    const place = async (value) => {
      const settings = await openSettings("General");
      await settings.getByLabel("Add new work items to the").selectOption(value);
      await settings.getByRole("button", { name: "Done" }).click();
    };
    await place("top");
    await lane.getByRole("button", { name: "New work item in To Do", exact: true }).click();
    await field.fill("Lane top");
    await page.keyboard.press("Enter");
    await until((titles) => titles[0] === "Lane top");
    // Left empty, it closes.
    await page.getByRole("button", { name: "Display" }).focus();
    await field.waitFor({ state: "detached" });
    await place("bottom");
    for (const task of ob(store, "tasks", "OB").filter((task) => task.title.startsWith("Lane "))) run(["--store", store, "delete", task.id, "--yes"]);
    await lane.locator(".card", { hasText: "Lane top" }).waitFor({ state: "detached" });
  });

  await check("a double-click on a title in List renames it", async () => {
    await page.getByRole("button", { name: "Display" }).click();
    await page.getByRole("radio", { name: "List" }).click();
    await page.keyboard.press("Escape");
    const row = page.locator(".list-row", { hasText: "OB-9" });
    const was = ob(store, "show", "OB-9").title;
    for (const title of ["Named in the list", was]) {
      await row.locator(".list-title").dblclick();
      await row.getByLabel("Rename").fill("");
      await page.keyboard.type(title);
      await page.keyboard.press("Enter");
      await row.locator(".list-title", { hasText: title }).waitFor();
      for (let tries = 0; ob(store, "show", "OB-9").title !== title && tries < 30; tries++) await sleep(100);
      expect(ob(store, "show", "OB-9").title === title, `title is ${ob(store, "show", "OB-9").title}`);
    }
    // Up and Down go through the rows; a lane's "+" opens the sheet there.
    const rows = page.locator(".list-row");
    await rows.first().click();
    await page.keyboard.press("ArrowDown");
    await rows.nth(1).and(page.locator(".selected")).waitFor();
    await shoot(page, "list");
    await page.locator(".list-group").getByRole("button", { name: "New work item in Review" }).click();
    const sheet = page.getByRole("dialog", { name: "New work item" });
    expect((await sheet.locator(".field", { hasText: "Status" }).locator("select").evaluate((select) => select.selectedOptions[0].text)) === "Review", "the sheet starts in another lane");
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Display" }).click();
    await page.getByRole("radio", { name: "Board" }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  });

  await check("delete a work item after confirming", async () => {
    await page.locator(".card", { hasText: "E2E sheet two" }).click();
    const id = (await page.locator(".panel .copy-id").innerText({ timeout: 5000 })).trim();
    await page.locator(".panel").getByRole("button", { name: "Delete", exact: true }).click();
    await shoot(page, "delete-task");
    await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
    await sleep(500);
    let gone = false;
    try {
      ob(store, "show", id);
    } catch {
      gone = true;
    }
    expect(gone, `${id} is still in the store`);
  });

  await check("the Delete key asks first, or doesn't when Settings say so", async () => {
    const titles = () => ob(store, "tasks", "OB").map((task) => task.title);
    const ask = async (on) => {
      const settings = await openSettings("General");
      await settings.getByLabel("Ask before deleting a work item").setChecked(on);
      await settings.getByRole("button", { name: "Done" }).click();
    };
    for (const title of ["Delete key one", "Delete key two"]) run(["--store", store, "add", "OB", title, "--status", "todo"]);
    await page.locator(".card", { hasText: "Delete key one" }).locator(".card-id").click();
    await page.keyboard.press("Delete");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    expect(titles().includes("Delete key one"), "deleted before the answer");
    await page.keyboard.press("Backspace");
    await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
    expect((await settled(() => titles().includes("Delete key one"), false)) === false, "still there after Delete");
    await ask(false);
    await page.locator(".card", { hasText: "Delete key two" }).locator(".card-id").click();
    await page.keyboard.press("Delete");
    expect((await settled(() => titles().includes("Delete key two"), false)) === false, "asked, though Settings say not to");
    expect((await page.getByRole("dialog").count()) === 0, "a question is open");
    await ask(true);
  });

  await check("context menus show the keys of their actions, and the arrow keys move in them", async () => {
    await page.locator(".card", { hasText: "OB-11" }).click({ button: "right" });
    const menu = page.getByRole("menu", { name: "OB-11 actions" });
    const box = await menu.boundingBox();
    const size = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    expect(box.x + box.width <= size.width && box.y + box.height <= size.height, "the menu runs out of the window");
    const keys = { "Rename…": "Ctrl+Shift+R", "Edit…": "Ctrl+O", "Copy ID": "Ctrl+Shift+C", "Add link…": "Ctrl+L", "Mark done": "Ctrl+Enter", "Pin to sidebar": "Ctrl+Shift+P", Archive: "Ctrl+Shift+A", "Delete…": "Delete" };
    for (const [name, key] of Object.entries(keys)) {
      const shown = await menu.getByRole("menuitem", { name }).locator(".menu-shortcut").innerText();
      expect(shown === key, `${name} shows ${shown}`);
    }
    expect((await menu.locator(":focus").innerText()).includes("Open"), "the menu didn't take the focus");
    await page.keyboard.press("ArrowDown");
    expect((await menu.locator(":focus").innerText()).includes("Rename"), "Down didn't move to the next item");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    await page.locator(".card", { hasText: "OB-11" }).locator(".card-id").click();
    expect((await copies(() => page.keyboard.press("Control+Shift+C"))) === "OB-11", "Ctrl+Shift+C copied something else");
    await page.keyboard.press("Escape");
  });

  await check("a menu opened low on the board stays inside the window, and its last item can be reached", async () => {
    const size = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    // The lowest card in view, right-clicked at its lowest visible point.
    let low = null;
    for (const card of await page.locator(".card").all()) {
      const box = await card.boundingBox();
      if (box && box.x > 0 && box.x + 40 < size.width && box.y + 10 < size.height - 40 && (!low || box.y > low.y)) low = box;
    }
    await page.mouse.click(low.x + 30, Math.min(low.y + low.height - 6, size.height - 40), { button: "right" });
    const menu = page.locator(".context-menu");
    const last = menu.getByRole("menuitem", { name: "Delete…" });
    await last.waitFor();
    const inside = (box) => box.x >= 0 && box.y >= 0 && box.x + box.width <= size.width && box.y + box.height <= size.height;
    expect(inside(await menu.boundingBox()), `the menu runs out of the window: ${JSON.stringify(await menu.boundingBox())}`);
    await shoot(page, "task-menu-low");
    // By keyboard: End goes to the last item and scrolls it into view.
    await page.keyboard.press("End");
    expect((await menu.locator(":focus").innerText()).includes("Delete"), "End didn't reach the last item");
    expect(inside(await last.boundingBox()), "the last item is out of view");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    // A button's menu too, in a window too low for all of it.
    await page.setViewportSize({ width: size.width, height: 360 });
    try {
      await page.getByRole("button", { name: "Project actions" }).click();
      const list = page.locator(".menu-list[role=menu]");
      const box = await list.boundingBox();
      expect(box.y >= 0 && box.y + box.height <= 360, `the project menu runs out of the window: ${JSON.stringify(box)}`);
      await page.keyboard.press("End");
      const end = await list.locator(":focus").boundingBox();
      expect(end.y >= box.y && end.y + end.height <= box.y + box.height, "the project menu's last item is out of view");
      await page.keyboard.press("Escape");
      await list.waitFor({ state: "detached" });
    } finally {
      await page.setViewportSize(size);
      const session = await page.context().newCDPSession(page);
      await session.send("Emulation.clearDeviceMetricsOverride");
      await session.detach();
    }
  });

  await check("the right-click menu moves a work item and sets its priority", async () => {
    await page.locator(".card", { hasText: "OB-11" }).click({ button: "right" });
    const menu = page.getByRole("menu", { name: "OB-11 actions" });
    await shoot(page, "task-menu");
    await menu.getByRole("menuitemradio", { name: "Review" }).click();
    await sleep(600);
    await page.locator(".card", { hasText: "OB-11" }).click({ button: "right" });
    await menu.getByRole("menuitemradio", { name: "Urgent" }).click();
    await sleep(600);
    const task = ob(store, "show", "OB-11");
    expect(task.lane === "Review" && task.priority === "urgent", `OB-11 is in ${task.lane}, ${task.priority}`);
  });

  await check("swimlanes by priority: a drop into another swimlane sets the priority", async () => {
    await page.getByRole("button", { name: "Display" }).click();
    await page.locator(".field", { hasText: "Swimlanes" }).locator("select").selectOption("priority");
    await page.keyboard.press("Escape");
    const card = page.locator(".card", { hasText: "OB-13" });
    const from = await card.boundingBox();
    const target = page.locator(".swimlane", { has: page.locator(".swimlane-header", { hasText: /^▾Urgent/ }) }).locator('.lane-items[data-lane="In Progress"]');
    const to = await target.boundingBox();
    await shoot(page, "swimlanes");
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    for (let step = 1; step <= 12; step++) {
      await page.mouse.move(from.x + from.width / 2 + ((to.x + 40 - from.x - from.width / 2) * step) / 12, from.y + from.height / 2 + ((to.y + 20 - from.y - from.height / 2) * step) / 12);
      await sleep(16);
    }
    await page.mouse.up();
    await sleep(800);
    const task = ob(store, "show", "OB-13");
    expect(task.priority === "urgent" && task.lane === "In Progress", `OB-13 is ${task.priority} in ${task.lane}`);
    await page.getByRole("button", { name: "Display" }).click();
    await page.locator(".field", { hasText: "Swimlanes" }).locator("select").selectOption("none");
    await page.keyboard.press("Escape");
  });

  await check("pin a work item to the sidebar and unpin it", async () => {
    await page.locator(".card", { hasText: "OB-9" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin to sidebar" }).click();
    const pinned = page.getByRole("region", { name: "Pinned" });
    const row = pinned.locator(".pin-row", { hasText: "Write the README" });
    await row.waitFor({ timeout: 5000 });
    await shoot(page, "pinned");
    await row.hover();
    await row.getByRole("button", { name: /pin actions/ }).click();
    await page.getByRole("menuitem", { name: "Unpin" }).click();
    await row.waitFor({ state: "detached", timeout: 5000 });
  });

  await check("dragging a pin reorders the pins", async () => {
    // The sample data pins two; a third makes an order worth dragging.
    await page.locator(".card", { hasText: "OB-9" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin to sidebar" }).click();
    const pins = page.getByRole("region", { name: "Pinned" }).locator(".pin-row");
    for (let tries = 0; (await pins.count()) < 3 && tries < 30; tries++) await sleep(100);
    const drawn = async () => (await pins.locator(".pin-title").allInnerTexts()).map((text) => text.trim());
    const stored = () => {
      const { pins, tasks, modules } = ob(store, "export", "--project", "OB");
      const named = [...tasks, ...modules];
      return [...pins].sort((a, b) => a.sort_order - b.sort_order).map((pin) => named.find((item) => item.id === pin.item_id)).map((item) => item.title ?? item.name);
    };
    const before = await drawn();
    const from = await pins.nth(0).boundingBox();
    const to = await pins.nth(2).boundingBox();
    await page.mouse.move(from.x + 60, from.y + from.height / 2);
    await page.mouse.down();
    for (let step = 1; step <= 12; step++) {
      await page.mouse.move(from.x + 60, from.y + from.height / 2 + ((to.y + 4 - from.y) * step) / 12);
      await sleep(16);
    }
    await shoot(page, "pin-drag");
    await page.mouse.up();
    const after = [before[1], before[2], before[0]].join();
    for (let tries = 0; stored().join() !== after && tries < 30; tries++) await sleep(100);
    expect(stored().join() === after, `stored ${stored()}, before ${before}`);
    expect((await drawn()).join() === after, `drawn ${await drawn()}`);
    expect((await page.locator(".panel").count()) === 0, "the drag opened a work item");
    const readme = pins.filter({ hasText: "Write the README" });
    await readme.hover();
    await readme.getByRole("button", { name: /pin actions/ }).click();
    await page.getByRole("menuitem", { name: "Unpin" }).click();
    await readme.waitFor({ state: "detached" });
  });

  await check("a sidebar section folds", async () => {
    const modules = page.getByRole("region", { name: "Modules" });
    await modules.getByRole("button", { name: /Modules/ }).click();
    expect((await modules.locator(".sidebar-row").count()) === 0, "rows still shown");
    await modules.getByRole("button", { name: /Modules/ }).click();
    await modules.locator(".sidebar-row").first().waitFor();
  });

  await check("Ctrl+O edits a work item in the full sheet", async () => {
    await page.locator(".card", { hasText: "OB-12" }).click();
    await page.keyboard.press("Control+O");
    const sheet = page.getByRole("dialog", { name: "Edit work item" });
    await sheet.getByLabel("Title").fill("Smooth drop animation (sheet)");
    await sheet.locator(".field", { hasText: "Status" }).locator("select").selectOption({ label: "Review" });
    await shoot(page, "edit-sheet");
    await sheet.getByRole("button", { name: "Save" }).click();
    await sleep(600);
    const task = ob(store, "show", "OB-12");
    expect(task.title === "Smooth drop animation (sheet)" && task.lane === "Review", `OB-12: ${task.title}, ${task.lane}`);
  });

  await check("a commit ID resolves against the linked repository", async () => {
    const repo = join(out, "main", "repo");
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true, stdio: "pipe" }).trim();
    git("init", "-q");
    git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-q", "--allow-empty", "-m", "first");
    const hash = git("rev-parse", "HEAD");
    run(["--store", store, "repository", "OB", repo]);
    await page.locator(".panel").getByPlaceholder("Hash or prefix").fill(hash.slice(0, 8));
    await page.keyboard.press("Enter");
    await page.locator(".panel .commit-chip", { hasText: hash.slice(0, 7) }).waitFor({ timeout: 5000 });
    expect(ob(store, "show", "OB-12").commit_id === hash, "full hash not stored");
    await shoot(page, "commit");
  });

  await check("Open Commit shows the commit here, or on GitHub when Settings say so", async () => {
    const git = (...args) => execFileSync("git", args, { cwd: join(out, "main", "repo"), encoding: "utf8", windowsHide: true, stdio: "pipe" }).trim();
    const hash = git("rev-parse", "HEAD");
    const dialog = page.getByRole("dialog", { name: `Commit ${hash.slice(0, 7)}` });
    await page.locator(".panel").getByRole("button", { name: "Open commit" }).click();
    await dialog.locator(".commit-text", { hasText: "first" }).waitFor({ timeout: 5000 });
    expect((await dialog.locator(".commit-text").innerText()).includes("e2e@example.invalid"), "no author in the details");
    await shoot(page, "commit-details");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page.keyboard.press("Control+Alt+O");
    await dialog.waitFor({ timeout: 5000 });
    await dialog.getByRole("button", { name: "Done" }).click();

    // Hide Commit Date leaves the words, which still open it.
    const date = page.locator(".panel .commit-date");
    expect((await date.locator("time").count()) === 1, "no commit date to hide");
    await page.keyboard.press("Control+Alt+D");
    await date.locator("time").waitFor({ state: "detached" });
    expect((await date.innerText()) === "Open commit", `it says ${await date.innerText()}`);
    await page.keyboard.press("Control+Alt+D");
    await date.locator("time").waitFor();

    const destination = async (value) => {
      const settings = await openSettings("General");
      await settings.getByLabel("Open commits in").selectOption(value);
      await settings.getByRole("button", { name: "Done" }).click();
    };
    await destination("github");
    await page.keyboard.press("Control+Alt+O");
    await page.getByRole("alert").filter({ hasText: "no GitHub origin" }).waitFor({ timeout: 5000 });
    git("remote", "add", "origin", "git@github.com:example/project.git");
    await page.keyboard.press("Control+Alt+O");
    await waitOpened(`url https://github.com/example/project/commit/${hash}`);
    await page.getByRole("alert").waitFor({ state: "detached" });
    await destination("openboard");
  });

  await check("a Blocked by link shows the Blocked chip", async () => {
    await page.locator(".card", { hasText: "OB-10" }).click();
    await page.getByRole("button", { name: "Add link" }).click();
    await page.getByLabel("Link kind").selectOption("blocked-by");
    await page.getByRole("option", { name: "OB-11 Accessibility pass: VoiceOver labels on cards and chips" }).click();
    await page.locator(".link-form").getByRole("button", { name: "Add", exact: true }).click();
    await page.locator(".card", { hasText: "OB-10" }).locator(".blocked-chip").waitFor({ timeout: 5000 });
    expect(ob(store, "show", "OB-10").links.length === 1, "no link in the store");
    await page.locator(".link-row", { hasText: "Blocked by OB-11" }).waitFor({ timeout: 3000 });
    await shoot(page, "links");
  });

  await check("a link to another project's item opens it there", async () => {
    const target = ob(store, "tasks", "WEB")[0];
    await page.getByRole("button", { name: "Add link" }).click();
    await page.getByLabel("Link kind").selectOption("relates");
    await page.getByLabel("Link target").fill(target.id);
    await page.getByRole("option", { name: `${target.id} ${target.title}` }).click();
    await page.locator(".link-form").getByRole("button", { name: "Add", exact: true }).click();
    const row = page.locator(".link-row", { hasText: `Relates to ${target.id}` });
    await row.waitFor({ timeout: 3000 });
    await shoot(page, "links-other-project");
    await row.locator(".link-text").click();
    await page.getByRole("heading", { name: "Personal Website" }).waitFor({ timeout: 5000 });
    await page.locator(".panel .panel-title, .panel input").first().waitFor();
    expect((await page.locator(".card.selected", { hasText: target.id }).count()) === 1, "the linked item isn't selected");
    await page.locator(".sidebar-row", { hasText: "OpenBoard App" }).click();
    await page.locator(".card", { hasText: "OB-10" }).click();
  });

  await check("web evidence opens in the browser, a path shows in its folder", async () => {
    for (const evidence of ["https://example.com/spec", store]) {
      await page.getByRole("button", { name: "Add link" }).click();
      await page.getByLabel("Link kind").selectOption("evidence");
      await page.getByLabel("Evidence").fill(evidence);
      await page.locator(".link-form").getByRole("button", { name: "Add", exact: true }).click();
      await page.locator(".link-row", { hasText: evidence }).locator(".link-text").click();
    }
    await waitOpened("url https://example.com/spec");
    await waitOpened(`reveal ${store}`);
  });

  await check("Ctrl+click on a link in the notes opens it", async () => {
    run(["--store", store, "edit", "OB-10", "--notes", "https://example.com/notes"]);
    const line = page.locator(".panel .cm-line", { hasText: "example.com/notes" });
    await line.waitFor({ timeout: 5000 });
    await line.locator("text=example.com/notes").click({ modifiers: ["Control"] });
    await waitOpened("url https://example.com/notes");
  });

  await check("a click on a formatted link opens it; beside it, the caret goes there to edit", async () => {
    run(["--store", store, "edit", "OB-10", "--notes", "See [the plan](https://example.com/plan) today\n\nhttps://example.com/bare"]);
    const editor = page.locator(".panel .markdown-editor");
    const link = editor.locator(".md-link", { hasText: "the plan" });
    await link.waitFor({ timeout: 5000 });
    await link.click();
    await waitOpened("url https://example.com/plan");
    await link.waitFor();
    await editor.locator(".md-link", { hasText: "example.com/bare" }).click();
    await waitOpened("url https://example.com/bare");
    // Beside the link the caret goes to the line, which then shows its Markdown.
    const before = openedLines().length;
    await editor.locator(".cm-line", { hasText: "the plan" }).click({ position: { x: 6, y: 8 } });
    await editor.locator(".cm-line", { hasText: "(https://example.com/plan)" }).waitFor({ timeout: 2000 });
    await editor.locator("text=/the plan/").first().click();
    // Right of the text on the bare address's line: no link under the pointer.
    const bare = await editor.locator(".cm-line", { hasText: "example.com/bare" }).boundingBox();
    await page.mouse.click(bare.x + bare.width - 4, bare.y + bare.height / 2);
    await sleep(300);
    expect(openedLines().length === before, `opened ${openedLines().slice(before)}`);
    await page.keyboard.press("Alt+Enter");
    await sleep(300);
    expect(openedLines().length === before + 1 && openedLines().at(-1) === "url https://example.com/bare", `Alt+Enter opened ${openedLines().slice(before)}`);
    await page.getByLabel("Title").click();
  });

  await check("Ctrl+] and Ctrl+[ move the selected item a lane, Ctrl+Enter marks it done", async () => {
    const lanes = ob(store, "projects").find((p) => p.key === "OB").lanes.map((lane) => lane.name);
    const lane = () => ob(store, "show", "OB-10").lane;
    const start = lane();
    // Not on the title: it may be selected already, and that click would rename it.
    await page.locator(".card", { hasText: "OB-10" }).locator(".card-id").click();
    await page.keyboard.press("Control+BracketRight");
    for (let tries = 0; lane() === start && tries < 30; tries++) await sleep(100);
    expect(lane() === lanes[lanes.indexOf(start) + 1], `after Ctrl+] OB-10 is in ${lane()}`);
    await page.keyboard.press("Control+BracketLeft");
    for (let tries = 0; lane() !== start && tries < 30; tries++) await sleep(100);
    expect(lane() === start, `after Ctrl+[ OB-10 is in ${lane()}`);
    await page.keyboard.press("Control+Enter");
    for (let tries = 0; ob(store, "show", "OB-10").status !== "done" && tries < 30; tries++) await sleep(100);
    expect(ob(store, "show", "OB-10").status === "done", `after Ctrl+Enter OB-10 is ${ob(store, "show", "OB-10").status}`);
    run(["--store", store, "move", "OB-10", start]);
  });

  await check("Ctrl+L opens the selected item's Add link form", async () => {
    // Not on the title: it may be selected already, and that click would rename it.
    await page.locator(".card", { hasText: "OB-10" }).locator(".card-id").click();
    await page.keyboard.press("Control+L");
    const form = page.locator(".panel .link-form");
    await form.waitFor({ timeout: 3000 });
    expect(await form.evaluate((element) => element.contains(document.activeElement) && document.activeElement.tagName === "INPUT"), "the form's field isn't focused");
    await shoot(page, "add-link-shortcut");
    await form.getByRole("button", { name: "Cancel" }).click();
    await form.waitFor({ state: "detached" });
  });

  await check("the right-click menu renames and sets the type and labels", async () => {
    const label = ob(store, "projects").find((p) => p.key === "OB").labels[2];
    const card = page.locator(".card", { hasText: "OB-9" });
    await card.click({ button: "right" });
    await page.getByRole("menu", { name: "OB-9 actions" }).getByRole("menuitem", { name: "Rename…" }).click();
    await page.getByRole("dialog").getByLabel("Title").fill("Renamed from the menu");
    await page.keyboard.press("Enter");
    await card.click({ button: "right" });
    await page.getByRole("menuitemradio", { name: "Bug" }).click();
    await card.click({ button: "right" });
    const had = ob(store, "show", "OB-9").labels.includes(label);
    await shoot(page, "task-menu");
    await page.getByRole("menuitemcheckbox", { name: label, exact: true }).click();
    await sleep(600);
    const task = ob(store, "show", "OB-9");
    expect(task.title === "Renamed from the menu" && task.type === "bug" && task.labels.includes(label) !== had, `OB-9: ${task.title}, ${task.type}, ${task.labels}`);
  });

  await check("right-clicking a lane header opens the lane menu", async () => {
    const header = page.locator(".lane-header", { has: page.locator(".lane-name", { hasText: /^Review$/ }) });
    await header.click({ button: "right" });
    const menu = page.getByRole("menu", { name: "Review lane actions" });
    await menu.getByRole("menuitem", { name: "Rename…" }).waitFor();
    await shoot(page, "lane-context-menu");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
  });

  await check("Ctrl+K runs commands for the selected item, lanes, layouts and swimlanes", async () => {
    await page.keyboard.press("Escape");
    const runs = async (text, name) => {
      await page.keyboard.press("Control+K");
      await page.locator(".palette-input").fill(text);
      const option = page.getByRole("option", { name });
      await option.waitFor();
      if (text === "move ob-9") await shoot(page, "palette-commands");
      await option.click();
      await page.locator(".palette").waitFor({ state: "detached" });
    };
    await page.locator(".card", { hasText: "OB-9" }).locator(".card-id").click();
    const start = ob(store, "show", "OB-9");
    await runs("move ob-9", "Move OB-9 to Review");
    expect((await settled(() => ob(store, "show", "OB-9").lane, "Review")) === "Review", `OB-9 is in ${ob(store, "show", "OB-9").lane}`);
    await runs("set priority", "Set OB-9 priority to High");
    expect((await settled(() => ob(store, "show", "OB-9").priority, "high")) === "high", `OB-9 is ${ob(store, "show", "OB-9").priority}`);
    run(["--store", store, "edit", "OB-9", "--status", start.lane, "--priority", start.priority]);
    await runs("add link", "Add a link to OB-9");
    await page.locator(".panel .link-form").waitFor({ timeout: 3000 });
    // Esc closes the form, not the panel around it.
    await page.keyboard.press("Escape");
    await page.locator(".panel .link-form").waitFor({ state: "detached" });
    await page.locator(".panel").waitFor();
    await runs("work items list", "Show work items as a list");
    await page.locator(".list-group").first().waitFor();
    await runs("swimlanes", "Swimlanes: Module");
    await page.locator(".swimlane").first().waitFor();
    await runs("swimlanes", "Swimlanes: None");
    await page.locator(".swimlane").first().waitFor({ state: "detached" });
    // A project's commands work from Home too.
    await page.keyboard.press("Control+0");
    await runs("labels", "Go to Labels");
    await page.getByRole("tab", { name: "Labels", selected: true }).waitFor();
    await page.keyboard.press("Control+2");
    // With nothing typed: the projects and the two New commands.
    await page.keyboard.press("Control+K");
    const rows = await page.locator(".palette-row .palette-title").allInnerTexts();
    expect(rows.length === ob(store, "projects").length + 2 && rows.at(-1) === "New project", `rows: ${rows}`);
    await page.keyboard.press("Escape");
  });

  await check("filters stay across tabs and clear when an item opens from search or Home shows", async () => {
    const filters = page.getByRole("button", { name: /^Filters/ });
    const bug = async () => {
      await filters.click();
      await page.getByRole("group", { name: "Type" }).getByLabel("Bug").check();
      await page.keyboard.press("Escape");
      expect((await filters.innerText()) === "Filters · 1", `it says ${await filters.innerText()}`);
    };
    await bug();
    await page.keyboard.press("Control+1");
    await page.keyboard.press("Control+2");
    expect((await filters.innerText()) === "Filters · 1", "the filter went with the tab");
    await page.keyboard.press("Control+K");
    await page.getByPlaceholder("Search work items").fill("calendar layout");
    await page.locator(".palette-row", { hasText: "Calendar layout" }).click();
    await page.locator(".panel").waitFor();
    expect((await filters.innerText()) === "Filters", "still filtered after opening an item from search");
    await bug();
    await page.keyboard.press("Control+0");
    await page.locator(".sidebar-row", { hasText: "OpenBoard App" }).click();
    await page.locator(".card").first().waitFor();
    expect((await filters.innerText()) === "Filters", "still filtered after Home");
  });

  await check("Settings show the data file and the backups folder", async () => {
    await page.keyboard.press("Escape");
    await openSettings("Data");
    await page.getByRole("button", { name: "Show data file" }).click();
    await page.getByRole("button", { name: "Show backups" }).click();
    await waitOpened(`reveal ${store}`);
    await waitOpened(`folder ${join(out, "main", "Backups")}`);
    await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Done" }).click();
  });

  await check("Settings put the openboard command on PATH and give its MCP command", async () => {
    const before = "%USERPROFILE%\\bin;C:\\Tools";
    reg("add", `HKCU\\${pathKey}`, "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", before, "/f");
    const stored = () => /Path\s+(REG_\w+)\s+(.*)/.exec(reg("query", `HKCU\\${pathKey}`, "/v", "Path")).slice(1, 3).join(" ").trim();
    try {
      await page.keyboard.press("Escape");
      const settings = await openSettings("Agents");
      const toggle = settings.getByRole("checkbox", { name: "Use the openboard command in terminals" });
      await toggle.waitFor();
      expect(!(await toggle.isChecked()), "on before it was turned on");
      await toggle.click();
      await settings.getByRole("checkbox", { name: "Use the openboard command in terminals", checked: true }).waitFor({ timeout: 3000 });
      expect(stored() === `REG_EXPAND_SZ ${before};${join(root, "target\\debug")}`, `PATH is ${stored()}`);
      await toggle.click();
      await settings.getByRole("checkbox", { name: "Use the openboard command in terminals", checked: false }).waitFor({ timeout: 3000 });
      expect(stored() === `REG_EXPAND_SZ ${before}`, `PATH is ${stored()} after turning it off`);
      const line = `claude mcp add openboard -- "${cli}" --store "${store}" mcp`;
      await settings.getByText(line).waitFor({ timeout: 2000 });
      await settings.getByRole("button", { name: "Copy for WSL" }).waitFor();
      await settings.getByRole("button", { name: "Done" }).click();
    } finally {
      reg("delete", `HKCU\\${pathKey}`, "/f");
    }
  });

  await check("Settings switch the appearance and accent", async () => {
    await page.keyboard.press("Escape");
    const settings = await openSettings("Appearance");
    // The tinted window's own sidebar rows must not win here: their color all but vanishes on a dialog.
    const [row, wanted] = await settings.evaluate((dialog) => {
      const sample = dialog.appendChild(document.createElement("i"));
      sample.style.background = "var(--surface-2)";
      const colors = [dialog.querySelector("[aria-current=page]"), sample].map((element) => getComputedStyle(element).backgroundColor);
      sample.remove();
      return colors;
    });
    expect(row === wanted, `the open pane is ${row}, not ${wanted}`);
    await settings.getByRole("radio", { name: "Dark" }).click();
    await settings.getByRole("radio", { name: "Teal" }).click();
    expect((await page.evaluate(() => document.documentElement.dataset.theme)) === "dark", "data-theme isn't dark");
    const accent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim());
    expect(accent === "#3fd0bd", `accent is ${accent}`);
    await page.screenshot({ path: join(out, "settings-forced-dark.jpg"), ...image });
    await settings.getByRole("radio", { name: "System" }).click();
    await settings.getByRole("radio", { name: "Indigo" }).click();
    await shoot(page, "settings");
    await settings.getByRole("button", { name: "Done" }).click();
  });

  await check("Settings turn the interface and the cards glass or solid, and less transparency wins", async () => {
    await page.keyboard.press("Escape");
    // The system's Reduce transparency setting, which the machine running this may have on.
    const cdp = await page.context().newCDPSession(page);
    const reduce = (value) => cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value }] });
    /** Whether the element's background lets what is behind it through. */
    const clear = (query) =>
      page.locator(query).first().evaluate((element) => {
        const context = document.createElement("canvas").getContext("2d");
        context.fillStyle = getComputedStyle(element).backgroundColor;
        context.fillRect(0, 0, 1, 1);
        return context.getImageData(0, 0, 1, 1).data[3] < 255;
      });
    const looks = async () => `${await clear(".dialog")} ${await clear(".lane")} ${await clear(".card")}`;
    try {
      await reduce("no-preference");
      const settings = await openSettings("Appearance");
      const pick = (group, name) => settings.getByRole("radiogroup", { name: group }).getByRole("radio", { name }).click();
      const open = (pane) => settings.getByRole("navigation").getByRole("button", { name: pane, exact: true }).click();
      expect((await looks()) === "true true true", `glass by default (dialog, lane, card): ${await looks()}`);
      await pick("Interface style", "Solid");
      expect((await looks()) === "false false true", `solid interface: ${await looks()}`);
      await shoot(page, "settings-solid");
      await open("Board");
      await pick("Cards", "Solid");
      expect((await looks()) === "false false false", `solid cards: ${await looks()}`);
      await pick("Cards", "Glass");
      await open("Appearance");
      await pick("Interface style", "Glass");
      await reduce("reduce");
      await settings.getByText("your system is set to reduce transparency").waitFor();
      expect((await looks()) === "false false false", `reduced transparency: ${await looks()}`);
      await reduce("no-preference");
      expect((await looks()) === "true true true", `transparency back: ${await looks()}`);
      await settings.getByRole("button", { name: "Done" }).click();
      await shoot(page, "board-glass");
    } finally {
      await cdp.detach();
    }
  });

  await check("Settings search finds a control, opens its pane and points it out", async () => {
    await page.keyboard.press("Escape");
    const settings = await openSettings("General");
    const search = settings.getByLabel("Search settings");
    await page.keyboard.press("Control+F");
    // Every word starts a word of the title, the section or the synonyms; accents and case don't count.
    await page.keyboard.type("CARD déad");
    await settings.getByRole("button", { name: "Due date" }).waitFor();
    await page.keyboard.press("Enter");
    const pane = settings.getByRole("region", { name: "Board" });
    await pane.locator('[data-setting="field-due"].revealed').waitFor({ timeout: 1500 });
    await shoot(page, "settings-search");
    await pane.locator(".revealed").waitFor({ state: "detached", timeout: 4000 });
    await pane.getByLabel("Due date").uncheck();
    expect((await page.locator(".card .due-chip, .card .chip.due").count()) === 0, "due dates still on the cards");
    await pane.getByLabel("Due date").check();
    await search.fill("nothing like it");
    await settings.getByText("No settings match").waitFor();
    // Escape clears the search, then closes; the pane is remembered.
    await page.keyboard.press("Escape");
    expect((await search.inputValue()) === "", "the search wasn't cleared");
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "detached" });
    await page.keyboard.press("Control+,");
    await pane.waitFor();
    await page.keyboard.press("Escape");
  });

  await check("Ctrl+K finds a setting and opens it, and a pane", async () => {
    await page.keyboard.press("Control+k");
    await page.keyboard.type("daily backup");
    await page.getByRole("option", { name: "Back up every day" }).click();
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    await settings.getByRole("region", { name: "Data" }).locator('[data-setting="automaticBackups"].revealed').waitFor({ timeout: 1500 });
    await page.keyboard.press("Control+k");
    await page.keyboard.type("agents settings");
    await page.getByRole("option", { name: "Agents settings" }).click();
    await settings.getByRole("region", { name: "Agents" }).waitFor();
    await shoot(page, "settings-agents");
    await settings.getByRole("button", { name: "Done" }).click();
  });

  // The project's theme as stored; `projects` doesn't print it, an export does.
  const storedTheme = (key) => {
    const { theme_colors, theme_mode, theme_intensity, theme_grain } = ob(store, "export", "--project", key).projects[0];
    return { theme_colors, theme_mode, theme_intensity, theme_grain };
  };

  await check("the project theme tints the sidebar and window", async () => {
    await page.keyboard.press("Escape");
    const background = await page.locator(".window").evaluate((element) => element.style.background);
    expect(background.includes("linear-gradient"), `window background: ${background.slice(0, 80)}`);
    const wash = await page.locator(".page").evaluate((element) => element.style.background);
    expect(wash.includes("linear-gradient"), `page background: ${wash.slice(0, 80)}`);
  });

  await check("the theme editor previews live and saves on close", async () => {
    const before = storedTheme("OB");
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Edit theme…" }).click();
    const editor = page.getByRole("dialog", { name: "Project theme" });
    await editor.waitFor();
    await editor.getByRole("radio", { name: "Dark sidebar" }).click();
    await page.locator(".sidebar.scheme-dark").waitFor({ timeout: 2000 });
    expect(storedTheme("OB").theme_mode === before.theme_mode, "the mode was saved before the editor closed");
    await editor.getByRole("button", { name: "#46A758" }).click();
    if ((await editor.getByRole("button", { name: "Add a color" }).isEnabled())) await editor.getByRole("button", { name: "Add a color" }).click();
    // Drag the big handle a little: the whole set turns with it.
    const handle = editor.locator(".theme-handle").first();
    const box = await handle.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 20, box.y + box.height / 2 + 10, { steps: 5 });
    await page.mouse.up();
    const intensity = editor.getByRole("slider", { name: "Intensity" });
    await intensity.focus();
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowLeft");
    const grain = editor.getByRole("slider", { name: "Grain" });
    await grain.focus();
    await page.keyboard.press("Home");
    for (let step = 0; step < 4; step++) await page.keyboard.press("ArrowRight");
    expect((await grain.getAttribute("aria-valuenow")) === "40", `grain shows ${await grain.getAttribute("aria-valuenow")}`);
    await sleep(200);
    await shoot(page, "theme-editor");
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "detached" });
    await sleep(500);
    const after = storedTheme("OB");
    expect(after.theme_mode === "dark", `mode ${after.theme_mode}`);
    expect(after.theme_intensity === 90 && after.theme_grain === 40, `intensity ${after.theme_intensity}, grain ${after.theme_grain}`);
    expect(after.theme_colors.length >= 2 && after.theme_colors.length <= 3 && after.theme_colors[0] !== "#46A758", `colors ${after.theme_colors}`);
    await shoot(page, "themed-board");
  });

  await check("Edit theme from Project Settings, and No color turns the tint off", async () => {
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Project settings…" }).click();
    await page.getByRole("dialog", { name: "Project settings" }).getByRole("button", { name: "Edit theme…" }).click();
    const editor = page.getByRole("dialog", { name: "Project theme" });
    await editor.waitFor();
    await editor.getByRole("button", { name: "More colors" }).click();
    await editor.getByRole("button", { name: "More colors" }).click();
    await editor.getByRole("button", { name: "No color" }).click();
    // The Dark sidebar keeps a dark background, without the tint.
    const background = await page.locator(".window").evaluate((element) => element.style.background);
    expect(!background.includes("gradient") && (await page.locator(".sidebar.scheme-dark").count()) === 1, `window background with no color: ${background.slice(0, 80)}`);
    await shoot(page, "theme-no-color");
    // A swatch brings the tint back at half intensity.
    await editor.getByRole("button", { name: "Previous colors" }).click();
    await editor.getByRole("button", { name: "Previous colors" }).click();
    await editor.getByRole("button", { name: "#8E4EC6" }).click();
    await editor.getByRole("radio", { name: "Follow the system" }).click();
    // A click outside closes and saves, like the Mac popover.
    const sidebar = await page.locator(".sidebar").boundingBox();
    await page.mouse.click(sidebar.x + sidebar.width / 2, sidebar.y + sidebar.height - 90);
    await editor.waitFor({ state: "detached" });
    await sleep(500);
    const after = storedTheme("OB");
    expect(after.theme_intensity === 50 && after.theme_mode === "auto" && after.theme_colors[0] === "#8E4EC6", `${JSON.stringify(after)}`);
  });

  await check("Settings choose where the project theme tints", async () => {
    const styles = () => page.evaluate(() => [document.querySelector(".window").style.background, document.querySelector(".page").style.background]);
    const settings = await openSettings("Appearance");
    const scope = settings.getByLabel("Project theme");
    await scope.selectOption("sidebar");
    let [window, wash] = await styles();
    expect(window.includes("gradient") && wash === "", `sidebar only: window ${window.slice(0, 40)}, page ${wash.slice(0, 40)}`);
    await scope.selectOption("off");
    [window, wash] = await styles();
    expect(window === "" && wash === "", `off: window ${window.slice(0, 40)}, page ${wash.slice(0, 40)}`);
    await scope.selectOption("window");
    [window, wash] = await styles();
    expect(window.includes("gradient") && wash.includes("gradient"), "sidebar and window: no tint");
    await settings.getByRole("button", { name: "Done" }).click();
  });

  await check("Overview counts the project's work items", async () => {
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+1");
    const all = ob(store, "tasks", "OB", "--all");
    const open = all.filter((task) => task.status !== "done").length;
    const tile = page.locator(".stat", { hasText: "Open" });
    await tile.waitFor();
    const shown = Number(await tile.locator(".stat-value").innerText());
    expect(shown === open, `Overview shows ${shown} open, the store has ${open}`);
    await shoot(page, "overview");
    await page.keyboard.press("Control+2");
  });

  await check("Home lists what's in progress everywhere and opens a project", async () => {
    await page.keyboard.press("Control+0");
    const doing = page.getByRole("region", { name: "In progress" });
    await doing.locator(".summary-row").first().waitFor({ timeout: 5000 });
    await shoot(page, "home");
    // A row's menu works on an item of a project that isn't open.
    const id = (await doing.locator(".summary-row .card-id").first().innerText()).trim();
    const was = ob(store, "show", id);
    // Found by its id: the list's order changes with the priority.
    const row = doing.locator(".summary-row", { has: page.locator(".card-id", { hasText: new RegExp(`^${id}$`) }) });
    await row.click({ button: "right" });
    const rowMenu = page.getByRole("menu", { name: `${id} actions` });
    await rowMenu.waitFor();
    await shoot(page, "home-task-menu");
    await rowMenu.getByRole("menuitemradio", { name: "Low" }).click();
    expect((await settled(() => ob(store, "show", id).priority, "low")) === "low", `${id} is ${ob(store, "show", id).priority}`);
    await row.click({ button: "right" });
    await rowMenu.getByRole("menuitemradio", { name: was.lane, checked: true }).waitFor();
    await page.keyboard.press("Escape");
    run(["--store", store, "edit", id, "--priority", was.priority]);
    await page.locator(".project-tile", { hasText: "Personal Website" }).click();
    await page.getByRole("heading", { name: "Personal Website" }).waitFor();
    await page.locator(".sidebar-row", { hasText: "OpenBoard App" }).click();
  });

  await check("the sidebar hides with Ctrl+S, and Alt+2 opens the second project", async () => {
    await page.keyboard.press("Control+S");
    await page.locator(".sidebar").waitFor({ state: "hidden" });
    await shoot(page, "sidebar-hidden");
    await page.keyboard.press("Control+S");
    await page.locator(".sidebar").waitFor();
    const second = ob(store, "projects")[1].name;
    await page.keyboard.press("Alt+2");
    await page.getByRole("heading", { name: second }).waitFor();
    await page.keyboard.press("Control+Alt+ArrowLeft");
    await page.getByRole("heading", { name: "OpenBoard App" }).waitFor();
  });

  // The window, and moving between projects.
  const heading = (name) => page.getByRole("heading", { name, exact: true }).waitFor();
  const projectNames = () => ob(store, "projects").map((project) => project.name);
  /** Waits until `test` holds of what `read` answers. */
  /** Drags from the middle of one element to a point of another with the web view's mouse. */
  const dragTo = async (from, to, { x = 0.5, y = 0.5 } = {}) => {
    const a = await from.boundingBox();
    const b = await to.boundingBox();
    const start = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
    const end = { x: b.x + b.width * x, y: b.y + b.height * y };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let step = 1; step <= 12; step++) {
      await page.mouse.move(start.x + ((end.x - start.x) * step) / 12, start.y + ((end.y - start.y) * step) / 12);
      await sleep(16);
    }
    await page.mouse.up();
  };
  const overSidebar = async () => {
    const box = await page.locator(".sidebar").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 200);
  };
  /** A swipe over the sidebar: `steps` wheel events of `by` pixels, then a pause that lets it go. */
  const swipe = async (by, steps) => {
    await overSidebar();
    for (let step = 0; step < steps; step++) await page.mouse.wheel(by, 0);
    await sleep(700);
  };
  const dots = page.getByRole("group", { name: "Switch project" });

  await check("the dots and Ctrl+P's list switch projects", async () => {
    const [, second, third] = projectNames();
    await dots.getByRole("button", { name: second, exact: true }).click();
    await heading(second);
    await dots.locator(".project-dot.current").and(page.getByLabel(second, { exact: true })).waitFor();
    await page.keyboard.press("Control+P");
    const list = page.getByRole("dialog", { name: "All projects" });
    await list.waitFor();
    await sleep(400);
    await shoot(page, "project-list");
    await list.getByRole("combobox").fill(third.toLowerCase());
    expect((await list.getByRole("option").count()) === 1, `${await list.getByRole("option").count()} projects match`);
    await page.keyboard.press("Enter");
    await list.waitFor({ state: "detached" });
    await heading(third);
    // The button opens and closes it; Escape closes it too.
    const button = page.getByRole("button", { name: "All projects" });
    await button.click();
    await list.waitFor();
    await button.click();
    await list.waitFor({ state: "detached" });
    await button.click();
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "detached" });
    await page.keyboard.press("Alt+1");
    await heading(projectNames()[0]);
  });

  await check("a sideways swipe over the sidebar slides to the next project", async () => {
    const [first, second] = projectNames();
    await swipe(10, 3);
    await heading(first);
    await swipe(25, 5);
    await heading(second);
    await swipe(-25, 5);
    await heading(first);
    // Before the first project the page only gives way.
    await swipe(-40, 6);
    await heading(first);
    // Up and down still scrolls.
    await overSidebar();
    await page.mouse.wheel(4, 120);
    await sleep(400);
    await heading(first);
    expect((await page.locator(".sidebar-page").count()) === 1, "a page was left beside the open one");
    expect((await page.locator(".theme-blend").count()) === 0, "a theme layer was left behind");
  });

  /** Holds a swipe `by` pixels in, the way fingers resting on the trackpad do, while `work` runs. */
  const holding = async (by, work) => {
    await page.evaluate((by) => {
      const send = (deltaX) => document.querySelector(".sidebar").dispatchEvent(new WheelEvent("wheel", { deltaX, bubbles: true, cancelable: true }));
      for (let step = 0; step < 10; step++) send(by / 10);
      let way = 1;
      window.heldSwipe = setInterval(() => send((way = -way)), 30);
    }, by);
    await sleep(300);
    try {
      await work();
    } finally {
      await page.evaluate(() => clearInterval(window.heldSwipe));
      await sleep(700);
    }
  };

  await check("a held swipe shows the next project's page and blends its theme", async () => {
    const [first, second] = projectNames();
    await holding(60, async () => {
      expect((await page.locator(".sidebar-page").count()) === 2, "the next page isn't there");
      const blend = Number(await page.locator(".window > .theme-blend").evaluate((element) => getComputedStyle(element).opacity));
      expect(blend > 0.15 && blend < 0.35, `the next theme shows at ${blend}`);
      await shoot(page, "swipe");
    });
    // Let go under a third of the way: it slides back.
    await heading(first);
    await holding(200, () => sleep(50));
    await heading(second);
    await page.keyboard.press("Alt+1");
    await heading(first);
  });

  await check("a swipe past the last project opens the New Project form, and Escape slides back", async () => {
    const names = projectNames();
    const last = names[names.length - 1];
    await page.locator(".sidebar-row", { hasText: last }).click();
    await heading(last);
    await sleep(500);
    await holding(90, async () => {
      await page.locator(".plus-page").waitFor();
      await shoot(page, "swipe-new-project");
    });
    const form = page.getByRole("form", { name: "New project" });
    await form.waitFor();
    await eventually("the name has the focus", () => page.evaluate(() => document.activeElement?.getAttribute("placeholder")), (placeholder) => placeholder === "Project name");
    await page.keyboard.press("Escape");
    await form.waitFor({ state: "detached" });
    await heading(last);
    expect(projectNames().join() === names.join(), `projects: ${projectNames()}`);
  });

  await check("the mouse's back and forward buttons over the sidebar step through the projects, unless turned off", async () => {
    const [first, second] = projectNames();
    const session = await page.context().newCDPSession(page);
    const press = async (button, x, y) => {
      for (const type of ["mousePressed", "mouseReleased"]) await session.send("Input.dispatchMouseEvent", { type, button, x, y, clickCount: 1 });
      await sleep(500);
    };
    const box = await page.locator(".sidebar").boundingBox();
    const [x, y] = [box.x + 100, box.y + 200];
    await page.keyboard.press("Alt+1");
    await heading(first);
    await press("forward", x, y);
    await heading(second);
    await press("back", x, y);
    await heading(first);
    await press("back", x, y);
    await heading(first);
    // Over the page they do nothing.
    await press("forward", box.x + box.width + 300, y);
    await heading(first);
    const settings = await openSettings("General");
    const option = settings.getByLabel("Switch projects with a sideways swipe or the mouse's back and forward buttons");
    await option.uncheck();
    await page.keyboard.press("Escape");
    await press("forward", x, y);
    await swipe(25, 5);
    await heading(first);
    await openSettings("General");
    await option.check();
    await page.keyboard.press("Escape");
  });

  await check("without motion, a swipe and a click still switch", async () => {
    const [first, second] = projectNames();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await swipe(25, 5);
    await heading(second);
    await page.keyboard.press("Alt+1");
    await heading(first);
    expect((await page.locator(".sidebar-page").count()) === 1, "a slide played");
    await page.emulateMedia({ reducedMotion: null });
  });

  await check("dragging a dot reorders the projects", async () => {
    const before = projectNames();
    await dragTo(dots.getByRole("button", { name: before[0], exact: true }), dots.getByRole("button", { name: before[2], exact: true }), { x: 0.7 });
    const after = [before[1], before[2], before[0], ...before.slice(3)];
    await eventually("order in the store", projectNames, (names) => names.join() === after.join());
    const rows = await page.locator(".sidebar-projects .sidebar-row").allInnerTexts();
    expect(after.every((name, index) => rows[index].includes(name)), `sidebar: ${rows}`);
    // The click that ends the drag opens nothing.
    await heading(before[0]);
    await dragTo(dots.getByRole("button", { name: before[0], exact: true }), dots.getByRole("button", { name: before[1], exact: true }), { x: 0.3 });
    await eventually("order after dragging back", projectNames, (names) => names.join() === before.join());
  });

  await check("the hidden sidebar peeks in from the left edge", async () => {
    const sidebar = page.locator(".sidebar");
    await page.mouse.move(700, 400);
    await page.keyboard.press("Control+S");
    await sidebar.waitFor({ state: "hidden" });
    await page.mouse.move(2, 400);
    await sidebar.waitFor();
    await sleep(300);
    await shoot(page, "sidebar-peek");
    // A menu opened from it keeps it, and a short way off the sidebar doesn't close it.
    await page.locator(".sidebar-projects .sidebar-row").first().click({ button: "right" });
    await page.mouse.move(700, 400);
    await sleep(700);
    expect(await sidebar.isVisible(), "it closed under its own menu");
    await page.keyboard.press("Escape");
    await sidebar.waitFor({ state: "hidden", timeout: 2000 });
    await page.mouse.move(2, 400);
    await sidebar.waitFor();
    await page.mouse.move(400, 400);
    await sleep(100);
    await page.mouse.move(100, 400);
    await sleep(600);
    expect(await sidebar.isVisible(), "it closed within the grace period");
    await page.mouse.move(700, 400);
    await sidebar.waitFor({ state: "hidden", timeout: 2000 });
    const settings = await openSettings("General");
    await settings.getByLabel("Show the hidden sidebar when pointing at the left edge").uncheck();
    await page.keyboard.press("Escape");
    await page.mouse.move(2, 300);
    await sleep(400);
    expect(await sidebar.isHidden(), "it peeks with the setting off");
    await openSettings("General");
    await settings.getByLabel("Show the hidden sidebar when pointing at the left edge").check();
    await page.keyboard.press("Escape");
    await page.mouse.move(700, 400);
    await page.keyboard.press("Control+S");
    await sidebar.waitFor();
  });

  await check("the page frame's width, corners and full screen, and Ctrl+Alt+F", async () => {
    const frame = () =>
      page.locator(".page").evaluate((element) => {
        const style = getComputedStyle(element);
        return `${style.marginTop} ${style.borderTopLeftRadius}`;
      });
    expect((await frame()) === "8px 12px", `at first: ${await frame()}`);
    const settings = await openSettings("Appearance");
    await settings.getByLabel("Frame width").fill("14");
    await settings.getByLabel("Page corners").fill("3");
    expect((await frame()) === "14px 3px", `after the sliders: ${await frame()}`);
    await settings.getByLabel("In full screen").scrollIntoViewIfNeeded();
    await shoot(page, "settings-page-frame");
    await settings.getByLabel("In full screen").selectOption("hide");
    await page.keyboard.press("Escape");
    await page.keyboard.press("F11");
    await eventually("full screen without the frame", frame, (now) => now === "0px 0px");
    await page.keyboard.press("F11");
    await eventually("the frame after full screen", frame, (now) => now === "14px 3px");
    await page.keyboard.press("Control+Alt+F");
    await eventually("the frame turned off", frame, (now) => now === "0px 0px");
    await shoot(page, "frameless");
    await page.keyboard.press("Control+Alt+F");
    await openSettings("Appearance");
    await settings.getByLabel("Frame width").fill("8");
    await settings.getByLabel("Page corners").fill("12");
    await settings.getByLabel("In full screen").selectOption("keep");
    await page.keyboard.press("Escape");
  });

  await check("one thing is open at a time, the work item sheet and the page's menus included", async () => {
    const open = () => page.evaluate(() => [...document.querySelectorAll("[role=dialog], [role=menu]")].map((element) => element.getAttribute("aria-label") ?? "a menu").join());
    const only = (name) => eventually(`open is only ${name}`, open, (now) => now === name);
    await page.keyboard.press("Control+N");
    await only("New work item");
    await page.keyboard.press("Control+K");
    await only("Search");
    await page.keyboard.press("Control+N");
    await only("New work item");
    await page.keyboard.press("Control+Alt+P");
    await only("Projects");
    await page.keyboard.press("Control+P");
    await only("All projects");
    await page.keyboard.press("Escape");
    // A menu or popover in the page gives way too, and closes what was open when it opens.
    const label = async (name) => {
      await page.getByRole("button", { name, exact: true }).click();
      return open();
    };
    expect((await label("Project actions")) !== "", "the project menu didn't open");
    await page.keyboard.press("Control+K");
    await only("Search");
    await page.keyboard.press("Escape");
    expect((await label("Display")) !== "", "the Display menu didn't open");
    await page.keyboard.press("Control+N");
    await only("New work item");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+P");
    await page.getByRole("button", { name: "Display", exact: true }).press("Enter");
    await eventually("the list closed for the Display menu", open, (now) => now !== "" && !now.includes("All projects"));
    await page.keyboard.press("Escape");
    await only("");
  });

  await check("Ctrl+/ lists the keyboard shortcuts", async () => {
    await page.keyboard.press("Control+/");
    await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
    await shoot(page, "shortcuts");
    await page.keyboard.press("Escape");
  });

  // The menu bar. Native menus can't be clicked over the debugging protocol, so the checks read the
  // drawn menu back and click items through the debug build's `menu_items` and `menu_click`.
  const menu = async () => {
    const [titles, items] = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("menu_items"));
    return { titles: titles.map((title) => title.replace(/&/g, "")), item: Object.fromEntries(items.map((item) => [item.id, item])) };
  };
  const menuUntil = async (test, what) => {
    let drawn = await menu();
    for (let tries = 0; !test(drawn.item) && tries < 30; tries++) {
      await sleep(100);
      drawn = await menu();
    }
    expect(test(drawn.item), `${what}: ${JSON.stringify(drawn.item).slice(0, 400)}`);
  };
  const click = (id) => page.evaluate((id) => window.__TAURI_INTERNALS__.invoke("menu_click", { id }), id);

  await check("the menu bar has the app's menus and follows its state", async () => {
    await page.keyboard.press("Escape");
    const { titles } = await menu();
    expect(titles.join() === "File,View,Project,Work Item,Workspace,Window,Help", `menus: ${titles}`);
    await menuUntil((item) => item["tab-board"]?.checked && !item.home.checked && !item["open-task"].enabled, "board, nothing selected");
    await menuUntil((item) => item["sidebar"].text === "Hide Sidebar" && item["go-project-1"].text === ob(store, "projects")[0].name, "sidebar and projects");
    await page.locator(".card", { hasText: "OB-10" }).click();
    await menuUntil((item) => item["open-task"].enabled && item["mark-done"].enabled && item["delete-task"].enabled && !item["open-commit"].enabled, "a selected item");
    await page.locator(".card", { hasText: "OB-12" }).click();
    await menuUntil((item) => item["open-commit"].enabled && item["copy-commit"].enabled, "an item with a commit");
    await page.keyboard.press("Escape");
  });

  await check("menu: New Work Item opens the sheet, and Hide Sidebar hides it", async () => {
    await click("new-task");
    await page.getByRole("dialog", { name: "New work item" }).waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "New work item" }).waitFor({ state: "detached" });
    await click("sidebar");
    await page.locator(".sidebar").waitFor({ state: "hidden" });
    await menuUntil((item) => item["sidebar"].text === "Show Sidebar", "after hiding the sidebar");
    await click("sidebar");
    await page.locator(".sidebar").waitFor();
  });

  await check("menu: a View tab and Archived Work Items switch the page, checked in the menu", async () => {
    await click("tab-overview");
    await page.getByRole("tab", { name: "Overview", selected: true }).waitFor({ timeout: 5000 });
    await menuUntil((item) => item["tab-overview"].checked && !item["tab-board"].checked, "Overview checked");
    await click("archived-items");
    await menuUntil((item) => item["archived-items"].checked && !item["tab-overview"].checked, "Archived checked");
    await click("tab-board");
    await page.getByRole("tab", { name: "Board", selected: true }).waitFor({ timeout: 5000 });
  });

  await check("a shortcut runs its command once", async () => {
    // Ctrl+S is both a menu item's shortcut and the page's key: one press toggles the sidebar once.
    await page.keyboard.press("Control+S");
    await page.locator(".sidebar").waitFor({ state: "hidden" });
    await sleep(500);
    expect(await page.locator(".sidebar").isHidden(), "the sidebar came back");
    await page.keyboard.press("Control+S");
    await page.locator(".sidebar").waitFor();
  });

  await check("an automatic backup on start, and Back up now adds one", async () => {
    const folder = join(out, "main", "Backups");
    const automatic = () => (existsSync(folder) ? readdirSync(folder).filter((name) => name.startsWith("OpenBoard ")) : []);
    expect(automatic().length === 1, `automatic backups: ${automatic()}`);
    await sleep(1100);
    await openSettings("Data");
    await page.getByRole("button", { name: "Back up now" }).click();
    // "Last backup:" already shows the automatic one, so wait for the file instead.
    for (let tries = 0; automatic().length < 2 && tries < 50; tries++) await sleep(100);
    await page.keyboard.press("Escape");
    expect(automatic().length === 2, `backups after Back up now: ${automatic()}`);
  });

  await check("new project from the sidebar", async () => {
    await page.getByRole("button", { name: "New project" }).click();
    const form = page.getByRole("form", { name: "New project" });
    await form.getByLabel("Name", { exact: true }).fill("OpenBoard Again");
    // The suggestion is the store's: OB is taken, so another free key.
    const suggested = ob(store, "projects").some((p) => p.key === "OB");
    await form.locator(".key-hint", { hasText: /Work items show as [A-Z0-9]+-1\./ }).waitFor();
    const hint = await form.locator(".key-hint").innerText();
    expect(suggested && !hint.includes(" OB-1"), `hint: ${hint}`);
    await form.getByLabel("Name", { exact: true }).fill("E2E Project");
    // A key that is taken is refused, and the form keeps what was typed.
    await form.getByLabel("Key").fill("ob");
    await form.getByRole("button", { name: "Create project" }).click();
    await form.getByRole("alert").getByText("Another project already uses the key OB.").waitFor();
    await form.getByLabel("Key").fill("ep");
    await form.locator(".key-hint", { hasText: "Work items show as EP-1." }).waitFor();
    await form.getByRole("button", { name: "Choose an icon…" }).click();
    const icons = page.getByRole("dialog", { name: "Icon of E2E Project" });
    await icons.getByRole("tab", { name: "Emoji" }).click();
    await icons.getByLabel("Search icons").fill("rainbow");
    await icons.getByRole("radio", { name: "rainbow", exact: true }).click();
    await form.getByRole("button", { name: "Choose a theme…" }).click();
    const editor = page.getByRole("dialog", { name: "Project theme" });
    await editor.getByRole("button", { name: "#12A594" }).click();
    await editor.getByRole("radio", { name: "Dark sidebar" }).click();
    await page.locator(".sidebar.scheme-dark").waitFor({ timeout: 2000 });
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "detached" });
    await sleep(300);
    await shoot(page, "new-project");
    await form.getByRole("button", { name: "Create project" }).click();
    await page.locator(".sidebar-row", { hasText: "E2E Project" }).waitFor();
    await page.getByRole("heading", { name: "E2E Project" }).waitFor();
    const made = ob(store, "projects").find((project) => project.name === "E2E Project");
    expect(made?.key === "EP", `in the store: ${JSON.stringify(made?.key)}`);
    const themed = ob(store, "export", "--project", "EP").projects[0];
    expect(themed.icon === "🌈" && themed.theme_colors.join() === "#12A594" && themed.theme_mode === "dark", `icon ${themed.icon}, theme ${themed.theme_colors} ${themed.theme_mode}`);
    await form.waitFor({ state: "detached" });
  });

  await check("lane menu: add, rename and delete a lane", async () => {
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "New lane…" }).click();
    await page.getByRole("dialog").getByLabel("Name", { exact: true }).fill("Review");
    await page.keyboard.press("Enter");
    const lane = page.locator(".lane", { has: page.locator(".lane-name", { hasText: /^Review$/ }) });
    await lane.waitFor();
    await lane.getByRole("button", { name: "Review lane actions" }).click();
    await page.getByRole("menuitem", { name: "Rename…" }).click();
    await page.getByRole("dialog").getByLabel("Name", { exact: true }).fill("QA");
    await page.keyboard.press("Enter");
    const renamed = page.locator(".lane", { has: page.locator(".lane-name", { hasText: /^QA$/ }) });
    await renamed.waitFor();
    const order = () => ob(store, "projects").find((p) => p.name === "E2E Project").lanes.map((l) => l.name);
    const before = order().indexOf("QA");
    await renamed.getByRole("button", { name: "QA lane actions" }).click();
    await page.getByRole("menuitem", { name: "Move left" }).click();
    await sleep(500);
    expect(order().indexOf("QA") === before - 1, `lanes are ${order().join(", ")}`);
    await renamed.getByRole("button", { name: "QA lane actions" }).click();
    await page.getByRole("menuitemradio", { name: "Counts as Done" }).click();
    const task = ob(store, "add", "EP", "In the lane that goes", "--status", "QA");
    expect(task.status === "done", `the lane counts as ${task.status}`);
    await renamed.locator(".card", { hasText: "In the lane that goes" }).waitFor();
    // Its items go to the lane on its left, though another Done lane is on the board.
    const left = order()[order().indexOf("QA") - 1];
    await renamed.getByRole("button", { name: "QA lane actions" }).click();
    await page.getByRole("menuitem", { name: "Delete lane…" }).click();
    await page.getByRole("dialog").getByText(`Its 1 work item moves to ${left}.`).waitFor();
    await shoot(page, "delete-lane");
    await page.getByRole("button", { name: "Delete lane" }).click();
    await sleep(500);
    expect((await renamed.count()) === 0, "lane still there");
    expect(ob(store, "show", task.id).lane === left, `its item is in ${ob(store, "show", task.id).lane}, not ${left}`);
    // The Backlog can be renamed, nothing more.
    const backlog = page.locator(".lane", { has: page.locator(".lane-name", { hasText: /^Backlog$/ }) });
    await backlog.getByRole("button", { name: "Backlog lane actions" }).click();
    expect((await page.getByRole("menuitem", { name: "Delete lane…" }).count()) === 0, "the Backlog offers Delete");
    await page.keyboard.press("Escape");
  });

  await check("project settings change the key, icon and color", async () => {
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Project settings…" }).click();
    await page.getByRole("dialog").getByLabel("Key").fill("QQ");
    await page.getByRole("dialog").getByRole("button", { name: "Choose icon…" }).click();
    await page.getByRole("dialog").getByRole("tab", { name: "Emoji" }).click();
    await page.getByRole("dialog").getByLabel("Search icons").fill("rocket");
    await page.getByRole("dialog").getByRole("radio", { name: "rocket", exact: true }).click();
    await page.getByRole("dialog").getByRole("radio", { name: "Teal" }).click();
    await shoot(page, "project-settings");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await sleep(500);
    const saved = ob(store, "projects").find((p) => p.name === "E2E Project");
    expect(saved?.key === "QQ" && saved?.icon === "🚀" && saved?.color === "teal", `saved ${JSON.stringify(saved)}`);
    await page.locator(".sidebar-row", { hasText: "E2E Project" }).locator(".project-mark", { hasText: "🚀" }).waitFor();
  });

  await check("Project Settings save label names, colors and a new label with the rest, or nothing", async () => {
    const project = () => ob(store, "projects").find((p) => p.name === "E2E Project");
    run(["--store", store, "label-add", "QQ", "First", "--color", "red"]);
    run(["--store", store, "label-add", "QQ", "Second", "--color", "blue"]);
    await page.locator(".sidebar-section", { hasText: "Second" }).waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Project settings…" }).click();
    const dialog = page.getByRole("dialog", { name: "Project settings" });
    await dialog.getByLabel("First name").fill("Renamed");
    await dialog.getByLabel("First color").selectOption("green");
    await dialog.getByLabel("New label", { exact: true }).fill("Third");
    await dialog.getByLabel("Key").fill("OB");
    await dialog.getByRole("group", { name: "Labels" }).scrollIntoViewIfNeeded();
    await shoot(page, "project-settings-labels");
    // The key is another project's: nothing is saved, and the typed text stays.
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await dialog.locator(".error").waitFor();
    expect(project().labels.join() === "First,Second", `after a refused save: ${project().labels}`);
    await dialog.getByLabel("Key").fill("QQ");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    expect(project().labels.join() === "Renamed,Second,Third", `after saving: ${project().labels}`);
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Project settings…" }).click();
    expect((await dialog.getByLabel("Renamed color").inputValue()) === "green", "the color wasn't saved");
    await dialog.getByRole("button", { name: "Delete the label Second" }).click();
    await dialog.getByRole("button", { name: "Delete now" }).click();
    expect((await settled(() => project().labels.join(), "Renamed,Third")) === "Renamed,Third", `after deleting: ${project().labels}`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
  });

  await check("Project Settings choose the repository's folder", async () => {
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Project settings…" }).click();
    const dialog = page.getByRole("dialog");
    const path = dialog.getByLabel("Git repository", { exact: true });
    writeFileSync(picked, root);
    await dialog.getByRole("button", { name: "Choose the Git repository's folder" }).click();
    for (let tries = 0; (await path.inputValue()) !== root && tries < 30; tries++) await sleep(100);
    expect((await path.inputValue()) === root, `the field has ${await path.inputValue()}`);
    await dialog.getByRole("button", { name: "Save" }).click();
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Project settings…" }).click();
    for (let tries = 0; !(await path.inputValue()) && tries < 30; tries++) await sleep(100);
    const saved = await path.inputValue();
    expect(resolve(saved.replace(/^\\\\\?\\/, "")).toLowerCase() === root.toLowerCase(), `saved ${saved}`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
  });

  await check("an archived project comes back from Manage projects", async () => {
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Archive project…" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Archive" }).click();
    await sleep(500);
    expect(!ob(store, "projects").some((p) => p.name === "E2E Project"), "still listed after archiving");
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Manage projects…" }).click();
    const row = page.getByRole("dialog").locator(".manage-row", { hasText: "E2E Project" });
    await shoot(page, "manage-projects");
    await row.getByRole("button", { name: "Restore" }).click();
    await sleep(500);
    expect(ob(store, "projects").some((p) => p.name === "E2E Project"), "not restored");
    await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  });

  await check("Manage projects reorders with up and down, and the sidebar follows", async () => {
    const names = () => ob(store, "projects").map((p) => p.name);
    const sidebar = () => page.locator(".sidebar-projects .sidebar-row").allInnerTexts();
    const before = names();
    const at = before.indexOf("E2E Project");
    expect(at > 0, `E2E Project is at ${at} in ${before}`);
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Manage projects…" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Move E2E Project up" }).click();
    for (let tries = 0; names().indexOf("E2E Project") === at && tries < 30; tries++) await sleep(100);
    expect(names().indexOf("E2E Project") === at - 1, `after up: ${names()}`);
    await page.waitForFunction((name) => [...document.querySelectorAll(".sidebar .sidebar-row")].map((row) => row.textContent).findIndex((text) => text.includes(name)) >= 0, "E2E Project");
    const rows = (await sidebar()).map((text) => text.replace(/\s+/g, " "));
    const shown = names().map((name) => rows.findIndex((row) => row.includes(name)));
    expect(shown.every((index, i) => i === 0 || index > shown[i - 1]), `sidebar ${rows} against ${names()}`);
    await shoot(page, "manage-projects-reorder");
    await page.getByRole("dialog").getByRole("button", { name: "Move E2E Project down" }).click();
    for (let tries = 0; names().indexOf("E2E Project") !== at && tries < 30; tries++) await sleep(100);
    expect(names().join() === before.join(), `after down: ${names()}`);
    // Dragged onto the first row, then put back with the buttons.
    const row = (name) => page.getByRole("dialog").locator(".manage-row", { hasText: name });
    await dragTo(row("E2E Project").locator(".manage-name"), row(before[0]), { y: 0.3 });
    await eventually("order after the drag", names, (now) => now[0] === "E2E Project");
    // A drag swallows the click right after it.
    await sleep(300);
    for (let place = 1; place <= at; place++) {
      await page.getByRole("dialog").getByRole("button", { name: "Move E2E Project down" }).click();
      await eventually("one down", names, (now) => now.indexOf("E2E Project") === place);
    }
    await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  });

  await check("the open project is renamed in the page header", async () => {
    const name = () => ob(store, "projects").find((p) => p.key === "OB").name;
    const until = async (wanted) => {
      for (let tries = 0; name() !== wanted && tries < 30; tries++) await sleep(100);
      expect(name() === wanted, `the project is called ${name()}, not ${wanted}`);
      await page.getByRole("heading", { name: wanted, exact: true }).waitFor();
    };
    const field = page.getByRole("textbox", { name: "Project name" });
    await page.getByRole("heading", { name: "OpenBoard App" }).dblclick();
    await field.fill("Named in the header");
    await shoot(page, "rename-project");
    await page.keyboard.press("Enter");
    await until("Named in the header");
    await page.keyboard.press("Control+Alt+R");
    await field.fill("Dropped");
    await page.keyboard.press("Escape");
    await until("Named in the header");
    // From the project menu, and leaving the field saves.
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Rename project…" }).click();
    await field.fill("OpenBoard App");
    await page.getByRole("button", { name: "Display" }).focus();
    await until("OpenBoard App");
  });

  await check("Change Icon sets a project's icon and clears it", async () => {
    const icon = () => ob(store, "export", "--project", "OB").projects[0].icon;
    const was = icon();
    const mark = page.locator(".sidebar-row", { hasText: "OpenBoard App" }).locator(".project-mark");
    const dialog = page.getByRole("dialog", { name: "Icon of OpenBoard App" });
    await page.keyboard.press("Control+Alt+I");
    await dialog.waitFor();
    // A symbol, found by its name and drawn in the sidebar.
    await dialog.getByRole("tab", { name: "Symbols" }).click();
    await shoot(page, "change-icon-symbols");
    await dialog.getByLabel("Search icons").fill("ham");
    expect((await dialog.getByRole("radio").count()) === 1, `"ham" finds ${await dialog.getByRole("radio").count()} symbols`);
    await dialog.getByRole("radio", { name: "hammer" }).click();
    await dialog.waitFor({ state: "detached" });
    await mark.locator("svg").waitFor();
    expect(icon() === "hammer.fill", `icon is ${icon()}`);
    // Emoji: the categories jump, the arrow keys move, and a search narrows.
    await page.keyboard.press("Control+Alt+I");
    await dialog.getByRole("tab", { name: "Emoji" }).click();
    await dialog.getByRole("button", { name: "Food & Drink" }).click();
    await dialog.getByRole("radio", { name: "grapes" }).focus();
    await page.keyboard.press("ArrowRight");
    const focused = () => page.evaluate(() => document.activeElement.getAttribute("aria-label"));
    expect((await focused()) === "melon", `the focus is on ${await focused()}`);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    expect((await focused()) === "melon", `down and up again is on ${await focused()}`);
    await shoot(page, "change-icon");
    await dialog.getByLabel("Search icons").fill("no such thing");
    await dialog.getByText("No emoji matches").waitFor();
    await dialog.getByLabel("Search icons").fill("bullseye");
    await dialog.getByRole("radio", { name: "bullseye" }).click();
    await dialog.waitFor({ state: "detached" });
    await mark.getByText("🎯").waitFor();
    expect(icon() === "🎯", `icon is ${icon()}, was ${was}`);
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Change icon…" }).click();
    await dialog.getByRole("button", { name: "No icon" }).click();
    await mark.locator(".swatch").waitFor();
    expect(icon() === "", `icon is ${icon()}`);
  });

  await check("the project menu from a sidebar row and a Home tile", async () => {
    // Another project than the open one (OpenBoard App): its menu opens it first.
    await page.getByRole("heading", { name: "OpenBoard App" }).waitFor();
    await page.locator(".sidebar-row", { hasText: "E2E Project" }).click({ button: "right" });
    const menu = page.getByRole("menu", { name: "E2E Project project actions" });
    await menu.waitFor();
    await shoot(page, "project-menu-sidebar");
    const items = await menu.getByRole("menuitem").allInnerTexts();
    for (const item of ["Open", "Rename project…", "Change icon…", "Project settings…", "New lane…", "Export project…", "Manage projects…", "Delete project…"]) {
      expect(items.some((text) => text.includes(item)), `no ${item} in ${items}`);
    }
    await menu.getByRole("menuitem", { name: "Project settings…" }).click();
    await page.getByRole("heading", { name: "E2E Project" }).waitFor();
    const settings = page.getByRole("dialog", { name: "Project settings" });
    expect((await settings.getByLabel("Name", { exact: true }).inputValue()) === "E2E Project", "settings of another project");
    await settings.getByRole("button", { name: "Cancel" }).click();
    await page.keyboard.press("Control+0");
    await page.locator(".project-tile", { hasText: "E2E Project" }).click({ button: "right" });
    const tile = page.getByRole("menu", { name: "E2E Project project actions" });
    await tile.waitFor();
    await shoot(page, "project-menu-home");
    await tile.getByRole("menuitem", { name: "Rename project…" }).click();
    await page.getByRole("dialog", { name: "Rename project" }).getByLabel("Name", { exact: true }).fill("E2E Project Renamed");
    await page.keyboard.press("Enter");
    for (let tries = 0; !ob(store, "projects").some((p) => p.name === "E2E Project Renamed") && tries < 30; tries++) await sleep(100);
    expect(ob(store, "projects").some((p) => p.name === "E2E Project Renamed"), "not renamed from the Home tile");
    run(["--store", store, "project-edit", "QQ", "--name", "E2E Project"]);
    await page.locator(".sidebar-row", { hasText: "E2E Project" }).click();
    await page.getByRole("heading", { name: "E2E Project" }).waitFor({ timeout: 5000 });
  });

  await check("list layout from the Display menu", async () => {
    await page.getByRole("button", { name: "Display" }).click();
    await page.getByRole("radio", { name: "List" }).click();
    await page.keyboard.press("Escape");
    await page.locator(".list-group").first().waitFor();
    await shoot(page, "list");
    await page.getByRole("button", { name: "Display" }).click();
    await page.getByRole("radio", { name: "Board" }).click();
    await page.keyboard.press("Escape");
    await page.locator(".lane").first().waitFor();
  });

  // A connector that uses most of what a manifest can ask for (CONNECTORS.md).
  const probe = join(out, "main", "probe-source");
  mkdirSync(probe, { recursive: true });
  const probeManifest = {
    id: "probe",
    name: "Probe",
    version: "1.0.0",
    author: "E2E",
    run: { windows: "probe.cmd" },
    mode: "schedule",
    every: "5m",
    permissions: ["read", "write-tasks", "links"],
    check: true,
    settings: [
      { key: "title", label: "Title", type: "text", required: true, help: "What the new work item is called." },
      { key: "token", label: "Token", type: "secret", required: true },
      { key: "count", label: "Count", type: "number", max: 9 },
      { key: "repo", label: "Repo", type: "choice", options_from: "repos" },
      { key: "folder", label: "Folder", type: "folder" },
      { key: "loud", label: "Loud", type: "toggle" },
      { key: "map", label: "Statuses", type: "mapping", options_from: "statuses" },
    ],
    project_settings: [{ key: "lane", label: "New items go to", type: "lane" }],
    actions: [
      { id: "import", label: "Import File…", input: "file" },
      { id: "send", label: "Send", hidden: true },
    ],
    contract: 1,
  };
  writeFileSync(join(probe, "connector.json"), JSON.stringify(probeManifest));
  writeFileSync(join(probe, "probe.cmd"), `@"${process.execPath}" "%~dp0probe.mjs" %*\r\n`);
  writeFileSync(
    join(probe, "probe.mjs"),
    `import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
const { settings, projects } = JSON.parse(readFileSync(0, "utf8"));
const say = (line) => console.log(JSON.stringify(line));
const board = (...args) => JSON.parse(execFileSync(process.env.OPENBOARD, args, { encoding: "utf8" }));
const [call, name, input] = process.argv.slice(2);
if (call === "check") say(settings.token === "s3cret" ? { ok: true, message: "Signed in" } : { ok: false, message: "Bad token" });
else if (call === "options") say({ options: [{ value: "o/r", label: "o/r (public)" }] });
else if (call === "action") say({ status: name === "send" ? "Sent" : "Imported " + input });
else if (settings.title === "slow") {
  say({ status: "Working slowly", progress: 0.5 });
  setTimeout(() => {}, 60000);
} else {
  const lane = projects[0]?.settings.lane ?? "todo";
  const task = board("add", "OB", settings.title, "--status", lane);
  board("connect", task.id, "probe", "o/r#24", "--url", "https://example.com/o/r/24");
  console.error("token is " + settings.token);
  say({ question: { title: "Send it?", message: "The other side has older items.", choices: [{ action: "send", label: "Send", destructive: true }] } });
  say({ status: "Added " + task.id });
}
`,
  );
  const dialog = page.getByRole("dialog", { name: "Connectors" });
  const row = dialog.getByRole("listitem", { name: "Probe" });
  const openConnectors = async () => {
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+k");
    await page.keyboard.type("connectors");
    await page.getByText("Connectors", { exact: true }).first().click();
    await dialog.waitFor();
  };
  const probeNow = () => ob(store, "connector", "show", "probe");
  const until = async (what, test) => {
    for (let tries = 0; tries < 100; tries++) {
      if (test()) return;
      await sleep(100);
    }
    throw new Error(`never: ${what}; ${JSON.stringify(probeNow())}`);
  };

  await check("a connector shows what it asks for, then is added", async () => {
    await page.locator(".sidebar-row", { hasText: "OpenBoard App" }).click();
    await openConnectors();
    await dialog.getByText("Add one from its folder").waitFor();
    writeFileSync(picked, probe);
    await dialog.getByRole("button", { name: "Add connector…" }).click();
    const ask = page.getByRole("dialog", { name: "Add Probe?" });
    await ask.getByText("Create and change work items").waitFor();
    await shoot(page, "connector-add");
    // Esc goes back to the list, and nothing was added.
    await page.keyboard.press("Escape");
    await dialog.waitFor();
    expect(ob(store, "connector", "list").length === 0, "added before it was agreed to");
    await dialog.getByRole("button", { name: "Add connector…" }).click();
    await ask.getByRole("button", { name: "Add connector" }).click();
    await row.getByLabel("Title").waitFor();
  });

  await check("connector settings save, and refusals show", async () => {
    expect(await row.getByRole("button", { name: "Run now" }).isDisabled(), "runs without its required settings");
    await row.getByLabel("Title").fill("From the probe");
    await row.getByLabel("Token").fill("s3cret");
    await row.getByRole("button", { name: "Save" }).click();
    await row.getByText("Saved", { exact: true }).waitFor();
    await row.getByLabel("Count").fill("12");
    await row.getByLabel("Count").press("Enter");
    await row.getByRole("alert").waitFor();
    await row.getByLabel("Count").fill("4");
    await row.getByLabel("Count").press("Enter");
    await row.getByRole("alert").waitFor({ state: "detached" });
    await row.getByRole("button", { name: "Load choices" }).click();
    await row.getByRole("button", { name: "Reload choices" }).waitFor();
    await row.getByLabel("Repo").selectOption({ label: "o/r (public)" });
    writeFileSync(picked, join(out, "main"));
    await row.getByRole("button", { name: "Choose Folder" }).click();
    await row.getByLabel("Loud").check();
    await row.getByLabel("Statuses: from").fill("Open");
    await row.getByLabel("Statuses: to").fill("To Do");
    await row.getByRole("button", { name: "Add", exact: true }).click();
    await row.getByRole("button", { name: "Remove Open" }).waitFor();
    await row.getByRole("button", { name: "Validate" }).click();
    await row.getByText("Signed in").waitFor();
    const saved = JSON.parse(readFileSync(join(out, "main", "Connectors", "probe", ".openboard", "settings.json"), "utf8"));
    const { title, count, repo, folder, loud, map } = saved.settings;
    expect(title === "From the probe" && count === 4 && repo === "o/r" && folder === join(out, "main") && loud === true && map.Open === "To Do", JSON.stringify(saved));
    expect(!JSON.stringify(saved).includes("s3cret"), "the secret is in the settings file");
    await shoot(page, "connectors");
  });

  await check("Settings list the connector, and search opens its own settings", async () => {
    await page.keyboard.press("Escape");
    const settings = await openSettings("Connectors");
    await settings.getByRole("button", { name: /^Probe/ }).waitFor();
    await shoot(page, "settings-connectors");
    await settings.getByLabel("Search settings").fill("probe repo");
    await page.keyboard.press("Enter");
    await row.getByLabel("Repo").waitFor();
  });

  await check("a connector's schedule takes a cron line and refuses nonsense", async () => {
    await row.getByLabel("How often").selectOption("custom");
    await row.getByLabel("Schedule").fill("often");
    await row.getByLabel("Schedule").press("Enter");
    await row.getByRole("alert").waitFor();
    await row.getByLabel("Schedule").fill("0 9 * * 1-5");
    // Closing with the caret in the field still saves it.
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await until("the cron line saved", () => JSON.stringify(probeNow()).includes("0 9 * * 1-5"));
  });

  await check("a project turns a connector on and sets its lane", async () => {
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Project settings…" }).click();
    const settings = page.getByRole("dialog", { name: "Project settings" });
    await settings.getByLabel("Use Probe for this project").check();
    await settings.getByLabel("New items go to").selectOption("In Progress");
    await settings.getByText("Probe itself is off").scrollIntoViewIfNeeded();
    await shoot(page, "project-connectors");
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "detached" });
  });

  await check("a run asks its question over the window, and Decide later keeps it", async () => {
    await openConnectors();
    if (!(await row.getByLabel("Title").isVisible())) await row.getByRole("button", { name: /^.?.?Probe/ }).click();
    await row.getByLabel("Turn on Probe").check();
    await row.getByRole("button", { name: "Run now" }).click();
    await until("the run ended", () => probeNow().last_run?.status?.startsWith("Added OB-"));
    await dialog.getByRole("button", { name: "Done" }).click();
    const question = page.getByRole("dialog", { name: "Send it?" });
    await question.waitFor({ timeout: 5000 });
    expect(await page.locator(".sidebar").evaluate((each) => each.scrollWidth <= each.clientWidth), "the sidebar scrolls sideways");
    const look = await page.getByText("Connectors need a look").boundingBox();
    expect(look.y + look.height <= (await page.evaluate(() => window.innerHeight)), "the connectors button is below the window's edge");
    await shoot(page, "connector-question");
    await question.getByRole("button", { name: "Decide later" }).click();
    await sleep(2500);
    expect(!(await question.isVisible()), "asked again after Decide later");
    await page.getByRole("button", { name: "Connectors need a look" }).click();
    await row.getByRole("button", { name: "Send", exact: true }).click();
    await row.getByText("Send it?").first().waitFor({ state: "detached" });
    // The question goes as the action starts; the run is on record once it ends.
    await until("the action ended", () => probeNow().last_run?.status === "Sent");
  });

  await check("a connector's item shows its outside link", async () => {
    await page.keyboard.press("Escape");
    const task = ob(store, "search", "From the probe").tasks?.[0] ?? ob(store, "tasks", "OB").find((each) => each.title === "From the probe");
    expect(task?.lane === "In Progress", `the item: ${JSON.stringify(task)}`);
    await page.locator(".card", { hasText: "From the probe" }).click();
    await page.getByRole("button", { name: "Probe: o/r#24" }).click();
    await waitOpened("url https://example.com/o/r/24");
    const link = page.getByRole("button", { name: "Probe: o/r#24" });
    const menu = page.getByRole("menu", { name: "o/r#24 actions" });
    await link.click({ button: "right" });
    await shoot(page, "outside-link");
    expect((await copies(() => menu.getByRole("menuitem", { name: "Copy o/r#24" }).click())) === "o/r#24", "copied another ID");
    await page.getByRole("button", { name: "Copy o/r#24…" }).click();
    expect((await copies(() => menu.getByRole("menuitem", { name: "Copy link" }).click())) === "https://example.com/o/r/24", "copied another link");
    await page.keyboard.press("Escape");
  });

  await check("a running connector shows its progress and stops", async () => {
    await openConnectors();
    if (!(await row.getByLabel("Title").isVisible())) await row.getByRole("button", { name: /^.?.?Probe/ }).click();
    await row.getByLabel("Title").fill("slow");
    await row.getByLabel("Title").press("Enter");
    await until("the title saved", () => JSON.stringify(probeNow()).includes('"slow"'));
    await dialog.getByRole("button", { name: "Run all" }).click();
    await row.getByText("Working slowly").waitFor();
    await shoot(page, "connector-running");
    await row.getByRole("button", { name: "Stop" }).click();
    await row.getByText("Stopped.").first().waitFor({ timeout: 8000 });
  });

  await check("a connector's action takes a file, and its log masks the secret", async () => {
    writeFileSync(picked, exchange);
    await row.getByRole("button", { name: "Import File…" }).click();
    await row.getByRole("status").getByText(`Imported ${exchange}`).waitFor();
    await row.getByRole("button", { name: "More for Probe" }).click();
    const menuBox = await row.getByRole("menu").boundingBox();
    const dialogBox = await dialog.boundingBox();
    expect(menuBox.y >= dialogBox.y && menuBox.y + menuBox.height <= dialogBox.y + dialogBox.height, "the dialog cuts the menu off");
    await shoot(page, "connector-menu");
    await row.getByRole("menuitem", { name: "Show log" }).click();
    const log = page.getByRole("dialog", { name: "Probe log" });
    await log.getByText("token is ••••").waitFor();
    expect(!(await log.innerText()).includes("s3cret"), "the log shows the secret");
    await shoot(page, "connector-log");
    await page.keyboard.press("Escape");
  });

  await check("a connector is reset, then removed", async () => {
    await row.getByRole("button", { name: "More for Probe" }).click();
    await row.getByRole("menuitem", { name: "Reset…" }).click();
    await page.getByRole("dialog", { name: "Reset Probe?" }).getByRole("button", { name: "Reset" }).click();
    await row.getByText("Not saved").or(row.getByPlaceholder("Not saved")).first().waitFor();
    expect((await row.getByLabel("Title").inputValue()) === "", "the title stayed");
    await row.getByRole("button", { name: "More for Probe" }).click();
    await row.getByRole("menuitem", { name: "Remove…" }).click();
    await page.getByRole("dialog", { name: "Remove Probe?" }).getByRole("button", { name: "Remove" }).click();
    await dialog.getByText("Add one from its folder").waitFor();
    expect(ob(store, "connector", "list").length === 0, "still installed");
    await dialog.getByRole("button", { name: "Done" }).click();
  });

  await check("export a project to a file", async () => {
    await page.locator(".sidebar-row", { hasText: "OpenBoard App" }).click();
    await page.getByRole("button", { name: "Project actions" }).click();
    await page.getByRole("menuitem", { name: "Export project…" }).click();
    await page.getByRole("dialog", { name: "Exported" }).waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "OK" }).click();
    const file = JSON.parse(readFileSync(exchange, "utf8"));
    expect(file.projects.length === 1 && file.projects[0].name === "OpenBoard App", `projects: ${file.projects.map((p) => p.name)}`);
  });

  await check("Ctrl+Shift+E exports all data", async () => {
    await page.keyboard.press("Control+Shift+E");
    await page.getByRole("dialog", { name: "Exported" }).waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "OK" }).click();
    const file = JSON.parse(readFileSync(exchange, "utf8"));
    expect(file.projects.length > 1, `projects: ${file.projects.map((p) => p.name)}`);
    // The next check imports one project's file.
    run(["--store", store, "export", exchange, "--project", "OB"]);
  });

  await check("import merges, then Replace All keeps a backup", async () => {
    const before = ob(store, "projects").length;
    await openSettings("Data");
    await page.getByRole("button", { name: "Import…" }).click();
    await page.getByRole("dialog", { name: "Import" }).waitFor();
    await shoot(page, "import");
    await page.getByRole("button", { name: "Merge" }).click();
    await page.getByRole("dialog", { name: "Imported" }).waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "OK" }).click();
    expect(ob(store, "projects").length === before, "merging the same project changed the project count");
    await openSettings("Data");
    await page.getByRole("button", { name: "Import…" }).click();
    await page.getByRole("button", { name: "Replace All" }).click();
    await page.getByRole("dialog", { name: "Imported" }).waitFor({ timeout: 5000 });
    const message = await page.getByRole("dialog", { name: "Imported" }).innerText();
    await page.getByRole("button", { name: "OK" }).click();
    expect(ob(store, "projects").map((p) => p.name).join() === "OpenBoard App", `projects: ${ob(store, "projects").map((p) => p.name)}`);
    const backups = readdirSync(join(out, "main", "Backups")).filter((name) => name.startsWith("before-import"));
    expect(backups.length === 1 && message.includes(backups[0]), `backups ${backups}, message ${message}`);
  });

  await stop();
}

// 3. The app icon: picked in Settings, on the window at once and again after a restart.
{
  /** The window's own icon as Windows has it (the small one, or the big one of the taskbar), as RGBA averages. */
  const windowIcon = (pid, big) => {
    const file = join(out, "icon", `window-${big ? "big" : "small"}.png`);
    const script = `
      Add-Type -AssemblyName System.Drawing
      Add-Type -Namespace E2E -Name Native -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, IntPtr l); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string kind, string title); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out int process);'
      # Not the process's MainWindowHandle: that is whichever is in front of the windows that Windows takes
      # for visible, and two of those are helpers without an icon (tao's and the single-instance plugin's).
      $window = [IntPtr]::Zero
      do {
        $window = [E2E.Native]::FindWindowEx([IntPtr]::Zero, $window, [NullString]::Value, 'OpenBoard')
        $owner = 0
        [void][E2E.Native]::GetWindowThreadProcessId($window, [ref]$owner)
      } while ($window -ne [IntPtr]::Zero -and $owner -ne ${pid})
      $handle = [E2E.Native]::SendMessage($window, 0x7F, [IntPtr]${big ? 1 : 0}, [IntPtr]0)
      if ($handle -eq 0) { 'null'; exit }
      $bitmap = [System.Drawing.Icon]::FromHandle($handle).ToBitmap()
      $bitmap.Save('${file}')
      $side = $bitmap.Width
      # Between the glyph and the edge: the tile's own color.
      $tile = $bitmap.GetPixel([int]($side / 2), [int]($side * 0.12))
      ConvertTo-Json -Compress @{ side = $side; red = $tile.R; blue = $tile.B; alpha = $tile.A }`;
    return JSON.parse(execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, stdio: "pipe" }));
  };
  const expectTile = (pid, dark) => {
    for (const big of [false, true]) {
      const icon = windowIcon(pid, big);
      const right = icon && icon.alpha > 250 && Math.abs(icon.red - icon.blue) < 5 && (dark ? icon.red < 60 : icon.red > 220);
      expect(right, `the ${big ? "taskbar" : "title bar"} icon isn't the ${dark ? "dark" : "light"} tile: ${JSON.stringify(icon)}`);
    }
  };
  const store = join(out, "icon", "store.sqlite");
  const saved = join(out, "icon", "appdata", "OpenBoard", "app-icon.txt");
  let app = await launch("icon", { OPENBOARD_STORE: store });
  const openIcons = async () => {
    // Not the shortcut: a key pressed right after a launch can be lost before the web view has focus.
    await app.page.locator(".sidebar-footer").getByRole("button", { name: "Settings" }).click();
    const settings = app.page.getByRole("dialog", { name: "Settings", exact: true });
    await settings.getByRole("navigation").getByRole("button", { name: "Icon", exact: true }).click();
    return settings;
  };
  const picked = (settings) => settings.getByRole("radiogroup", { name: "App icon" }).locator("[aria-checked=true]");
  await check("the app icon is picked with its look and shows on the window at once", async () => {
    const settings = await openIcons();
    const icons = settings.getByRole("radiogroup", { name: "App icon" });
    await picked(settings).getByText("OpenBoard").waitFor();
    expect((await icons.getByRole("radio").count()) === 11, "not eleven icons");
    const broken = await icons.locator("img").evaluateAll(async (images) => (await Promise.allSettled(images.map((image) => image.decode()))).filter((each) => each.status === "rejected").length);
    expect(broken === 0, `${broken} thumbnails don't load`);
    await icons.getByRole("radio", { name: "Stack" }).click();
    await picked(settings).getByText("Stack").waitFor();
    expectTile(app.pid, false);
    await settings.getByRole("radiogroup", { name: "Look" }).getByRole("radio", { name: "Dark" }).click();
    for (let tries = 0; readFileSync(saved, "utf8") !== "stack-dark" && tries < 30; tries++) await sleep(100);
    expectTile(app.pid, true);
    await shoot(app.page, "settings-icon");
  });
  await app.stop();
  app = await launch("icon", { OPENBOARD_STORE: store });
  await check("the app icon is there again after a restart, and the default comes back", async () => {
    expectTile(app.pid, true);
    const settings = await openIcons();
    await picked(settings).getByText("Stack").waitFor();
    await settings.getByRole("radio", { name: "OpenBoard" }).click();
    await picked(settings).getByText("OpenBoard").waitFor();
    const icon = windowIcon(app.pid, true);
    expect(icon.blue > icon.red + 50, `the default isn't the indigo tile: ${JSON.stringify(icon)}`);
  });
  await app.stop();
}

await check("the content security policy blocks nothing the app does", async () => {
  expect(blocked.length === 0, [...new Set(blocked)].join(" | "));
});

console.log(failures ? `${failures} check(s) failed; screenshots in ${out}` : `all checks passed; screenshots in ${out}`);
process.exit(failures ? 1 : 0);
