// End-to-end checks of the desktop app on Windows: starts the real debug build against stores in a
// temporary folder, drives its WebView2 over the Chrome DevTools Protocol (Playwright), and checks
// the store with the `openboard` command. Input goes to the web view only, never to the system's
// mouse or keyboard. Prints PASS and FAIL lines, saves screenshots of every screen in light and
// dark, and exits 1 on any failure.
//
//   pnpm tauri build --debug --no-bundle && cargo build -p openboard-core --bin openboard
//   node tests/e2e.mjs [output folder]
//
// Never touches the real store: APPDATA and OPENBOARD_STORE point into the output folder.

import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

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
async function check(name, work) {
  try {
    await work();
    pass(name);
  } catch (error) {
    fail(name, error.message.split("\n")[0]);
    await current?.screenshot({ path: join(out, `failed-${name.replace(/[^a-z0-9]+/gi, "-")}.png`) }).catch(() => {});
  }
}
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// `windowsHide`: debug builds are console programs, and their console would open on the main screen.
const run = (args) => execFileSync(cli, args, { encoding: "utf8", windowsHide: true });
const ob = (store, ...args) => JSON.parse(run(["--store", store, ...args]));

let port = 9300;
/** Starts the app with `env` and returns the page and a way to stop it. */
async function launch(name, env) {
  const debug = port++;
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
    page = browser.contexts()[0]?.pages().find((p) => !p.url().startsWith("devtools"));
    if (!page) await sleep(250);
  }
  await page.waitForLoadState("domcontentloaded");
  current = page;
  return {
    page,
    stop: async () => {
      await browser.close().catch(() => {});
      child.kill();
      await sleep(500);
    },
  };
}

async function shoot(page, name) {
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    await sleep(150);
    await page.screenshot({ path: join(out, `${name}-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: null });
}

// 1. A fresh machine: setup, then the first workspace takes the default store.
{
  const { page, stop } = await launch("setup", {});
  const appdata = join(out, "setup", "appdata", "OpenBoard");
  await check("setup shows on a fresh machine", async () => {
    await page.getByText("Welcome to OpenBoard").waitFor({ timeout: 10000 });
    await shoot(page, "setup");
  });
  await check("Just me creates a local workspace on the default store", async () => {
    await page.getByLabel("Workspace name").fill("E2E Personal");
    await page.getByRole("button", { name: "Create workspace" }).click();
    await page.getByRole("combobox").or(page.locator(".workspace-switcher select")).first().waitFor({ timeout: 10000 });
    expect(existsSync(join(appdata, "OpenBoard.sqlite")), "no OpenBoard.sqlite in the data folder");
    const registry = JSON.parse(readFileSync(join(appdata, "workspaces.json"), "utf8"));
    expect(registry.workspaces[0]?.name === "E2E Personal", `registry: ${JSON.stringify(registry)}`);
    await shoot(page, "empty-workspace");
  });
  await stop();
}

// 2. Everyday work on the sample data, with the store pinned to a file of the run's own.
{
  const store = join(out, "main", "store.sqlite");
  mkdirSync(join(out, "main"), { recursive: true });
  const { page, stop } = await launch("main", { OPENBOARD_STORE: store });
  // The app creates the store; the command fills it while the app runs, which also checks live reload.
  for (let attempt = 0; attempt < 40 && !existsSync(store); attempt++) await sleep(250);
  run(["--store", store, "import", join(root, "samples/sample-data.json")]);

  await check("live reload shows imported data", async () => {
    await page.locator(".sidebar-row", { hasText: "OpenBoard App" }).click({ timeout: 10000 });
    // The web view keeps its storage in the user's profile, so an earlier run may have left List on.
    await page.keyboard.press("Control+1");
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

  await check("History lists the edits", async () => {
    await page.getByRole("tab", { name: "History" }).click();
    await page.locator(".history-entry").first().waitFor({ timeout: 5000 });
    expect((await page.locator(".history-entry").count()) >= 2, "fewer than two entries");
    await shoot(page, "history");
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

  await check("new project from the sidebar", async () => {
    await page.getByRole("button", { name: "New project" }).click();
    await page.getByRole("dialog").getByLabel("Name", { exact: true }).fill("E2E Project");
    await shoot(page, "new-project");
    await page.keyboard.press("Enter");
    await page.locator(".sidebar-row", { hasText: "E2E Project" }).waitFor();
    expect(ob(store, "projects").some((project) => project.name === "E2E Project"), "not in the store");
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
    await renamed.getByRole("button", { name: "QA lane actions" }).click();
    await page.getByRole("menuitem", { name: "Delete lane…" }).click();
    await shoot(page, "delete-lane");
    await page.getByRole("button", { name: "Delete lane" }).click();
    await sleep(500);
    expect((await renamed.count()) === 0, "lane still there");
  });

  await check("list view", async () => {
    await page.keyboard.press("Control+2");
    await page.locator(".list-group").first().waitFor();
    await shoot(page, "list");
    await page.keyboard.press("Control+1");
  });

  await stop();
}

console.log(failures ? `${failures} check(s) failed; screenshots in ${out}` : `all checks passed; screenshots in ${out}`);
process.exit(failures ? 1 : 0);
