// End-to-end checks of the app in a browser: starts the real openboard-server on a free port of
// 127.0.0.1 with its data in the output folder, and drives it with headless browsers (Playwright), one
// separate browser context for each person. Prints PASS and FAIL lines, saves screenshots and text
// summaries like `e2e.mjs`, and exits 1 on any failure.
//
//   pnpm build && cargo build -p openboard-server     (the server embeds app/dist when it's built)
//   pnpm e2e:web [output folder]
//
// It uses the first browser it can start of Playwright's own Chromium, Edge and Chrome.
// OPENBOARD_E2E_BROWSER names one instead: `chromium`, `msedge`, `chrome`, or the path of a program.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { screens } from "./screens.mjs";

const root = resolve(import.meta.dirname, "../..");
const program = join(root, "target/debug", process.platform === "win32" ? "openboard-server.exe" : "openboard-server");
const sample = join(root, "samples/sample-data.json");
const out = resolve(process.argv[2] ?? join(tmpdir(), "openboard-e2e-web"));
rmSync(out, { recursive: true, force: true, maxRetries: 10 });
mkdirSync(out, { recursive: true });

const CODE = "e2e-setup-code";
const PASSWORD = "a long password";
/** The plan's promise for Phase 2: a change shows on the other person's screen within this time. */
const LIVE_MS = 1000;
/** The project of the sample data that everything happens in, and one beside it. */
const PROJECT = "OpenBoard App";
const OTHER_PROJECT = "Personal Website";

// MARK: Checks

let failures = 0;
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};
/** Runs one check. `pages` are saved as they are when it fails. */
async function check(name, pages, work) {
  try {
    await work();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${error.message.split("\n").slice(0, 3).join(" | ")}`);
    for (const page of pages) await shootFailure(page, `${name} ${page.person}`);
    // Each check starts from what the ones before it made, so after a few failures the rest say nothing.
    if (failures >= 3) throw new Error("three checks failed, and the others build on them");
  }
}
/** Waits until `read` answers what `test` takes, and says what it answered when it never does. */
async function until(read, test, what, wait = 5000) {
  let seen;
  for (const end = Date.now() + wait; Date.now() < end; await sleep(50)) {
    seen = await read();
    if (test(seen)) return seen;
  }
  throw new Error(`${what}: ${JSON.stringify(seen)}`);
}

/** Everything a page's console said that no check expected. */
const complaints = [];
/** The same since the last text summary. */
const problems = [];
const { shoot, shootFailure } = screens(out, () => problems.splice(0));
/** What a check makes the browser say about requests that are meant to fail. */
let expected = null;
async function expecting(pattern, work) {
  expected = pattern;
  try {
    await work();
    // The console's messages come a moment after what they're about.
    await sleep(100);
  } finally {
    expected = null;
  }
}

// MARK: The server

const port = await new Promise((done, failed) => {
  const probe = createServer().once("error", failed);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
const origin = `http://127.0.0.1:${port}`;
const server = {
  running: null,
  log: "",
  async start() {
    const env = {
      ...process.env,
      OPENBOARD_DATA: join(out, "data"),
      OPENBOARD_LISTEN: `127.0.0.1:${port}`,
      OPENBOARD_PUBLIC_URL: origin,
      OPENBOARD_SETUP_CODE: CODE,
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

// MARK: Browsers

/** The Chromiums in Playwright's folder (`<folder>/chromium-1234/…`), the newest first. */
function otherChromiums() {
  const [, folder, inside] = /^(.*)[\\/]chromium-\d+[\\/](.*)$/.exec(chromium.executablePath()) ?? [];
  if (!folder || !existsSync(folder)) return [];
  const versions = readdirSync(folder).filter((name) => /^chromium-\d+$/.test(name));
  versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  return versions.map((name) => join(folder, name, inside)).filter(existsSync);
}

async function startBrowser() {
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

let browser = null;

/** A person: a page in a browser context of its own, which shares no cookie with the others. */
async function newPerson(name) {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  page.person = name;
  page.setDefaultTimeout(5000);
  const complain = (text) => {
    if (expected?.test(text)) return;
    complaints.push(`${name}: ${text}`);
    problems.push(`${name}: ${text}`);
  };
  page.on("pageerror", (error) => complain(`pageerror: ${error.message.slice(0, 300)}`));
  page.on("console", (message) => {
    if (!["error", "warning"].includes(message.type())) return;
    // How a page learns that nobody is signed in.
    if (message.location().url === `${origin}/api/v1/me` && message.text().includes("401")) return;
    complain(`${message.type()}: ${message.text().slice(0, 300)} (${message.location().url})`);
  });
  return page;
}

// MARK: The app, as people use it

const lane = (page, name) => page.getByRole("region", { name, exact: true }).and(page.locator(".lane"));
const card = (page, text) => page.locator(".card", { hasText: text });
const panel = (page) => page.locator(".panel");
const title = (page) => panel(page).getByLabel("Title", { exact: true });
const dialog = (page, name) => page.getByRole("dialog", { name });
const project = (page, name) => page.locator(".sidebar-row", { hasText: name });
const workspaceName = (page, name) => page.locator(".workspace-menu-name", { hasText: name });
const newItem = (page) => page.getByRole("button", { name: "New work item", exact: true });

async function openProject(page, name) {
  await project(page, name).click();
  await page.locator(".lane").first().waitFor();
}
async function openCard(page, text) {
  await card(page, text).click();
  await title(page).waitFor();
}
const closePanel = async (page) => {
  await panel(page).getByRole("button", { name: "Close", exact: true }).click();
  await panel(page).waitFor({ state: "detached" });
};
/** Types a new work item for a lane into the sheet; Enter in the title creates it. */
async function typeItem(page, laneName, text) {
  await newItem(page).click();
  const sheet = dialog(page, "New work item");
  await sheet.getByLabel("Status").selectOption({ label: laneName });
  await sheet.getByLabel("Title").fill(text);
}
/** Drags a card over a lane. It lands when the mouse is let go. */
async function dragOver(page, text, laneName) {
  await card(page, text).scrollIntoViewIfNeeded();
  const from = await card(page, text).boundingBox();
  const to = await lane(page, laneName).locator(".lane-items").boundingBox();
  await page.mouse.move(from.x + 40, from.y + 15);
  await page.mouse.down();
  for (let step = 1; step <= 12; step++) {
    await page.mouse.move(from.x + 40 + ((to.x - from.x) * step) / 12, from.y + 15 + ((to.y + 5 - from.y) * step) / 12);
    await sleep(16);
  }
}
async function openSettings(page, pane) {
  await page.keyboard.press("Control+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.waitFor();
  if (pane) await settings.getByRole("navigation").getByRole("button", { name: pane, exact: true }).click();
  return settings;
}
const closeSettings = async (page) => {
  await page.getByRole("dialog", { name: "Settings", exact: true }).getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor({ state: "detached" });
};
async function openMembers(page) {
  await page.locator(".workspace-menu button").first().click();
  await page.getByRole("menuitem", { name: "Members…" }).click();
  const members = dialog(page, /^Members of /);
  await members.getByRole("button", { name: "Create link" }).waitFor();
  return members;
}
const done = (box) => box.getByRole("button", { name: "Done", exact: true }).click();
async function inviteLink(page, role) {
  const members = await openMembers(page);
  await members.getByRole("combobox", { name: "Role", exact: true }).selectOption(role);
  await members.getByRole("button", { name: "Create link" }).click();
  const link = await members.getByLabel("Invite link").inputValue();
  expect(link.startsWith(`${origin}/#/join/`), `the link is ${link}`);
  return { link, members };
}
/** Sets what somebody may do in a project, through the Members dialog. */
async function giveAccess(page, person, projectName, access) {
  const members = await openMembers(page);
  await members.getByRole("button", { name: `Project access of ${person}` }).click();
  const choice = members.getByLabel(`${person} in ${projectName}`);
  await choice.selectOption(access);
  await until(() => choice.isEnabled(), (enabled) => enabled, "the choice never settled");
  await done(members);
}
async function giveRole(page, person, role) {
  const members = await openMembers(page);
  const choice = members.getByLabel(`Role of ${person}`);
  await choice.selectOption(role);
  await until(() => choice.isEnabled(), (enabled) => enabled, "the choice never settled");
  await done(members);
}
async function fillSignIn(page, email, password) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.keyboard.press("Enter");
}

// MARK: How long a change takes to the other person

const times = [];

/**
 * Has `act` change something on one page and measures until the other page draws a card with `text` in
 * the lane. The time runs from just before the last key or click to the moment the card is in the
 * other page's document, so it holds the change, the server, the message and the reading again. Both
 * clocks are this computer's.
 */
async function measure(what, watcher, text, laneName, act) {
  await watcher.evaluate(
    ({ text, laneName, wait }) => {
      const shown = () => [...document.querySelectorAll(".lane")].some((lane) => lane.getAttribute("aria-label") === laneName && [...lane.querySelectorAll(".card")].some((card) => card.textContent.includes(text)));
      if (shown()) throw new Error(`"${text}" shows before the change`);
      window.cardShown = new Promise((done) => {
        const observer = new MutationObserver(() => shown() && finish(Date.now()));
        const timer = setTimeout(() => finish(null), wait);
        const finish = (at) => {
          observer.disconnect();
          clearTimeout(timer);
          done(at);
        };
        observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      });
    },
    { text, laneName, wait: 5000 },
  );
  const from = Date.now();
  await act();
  const at = await watcher.evaluate(() => window.cardShown);
  expect(at !== null, `${what}: nothing after 5 seconds`);
  const ms = at - from;
  times.push({ what, ms });
  console.log(`     ${what}: ${ms} ms`);
  return ms;
}

/** Creates, edits and drags an item as `actor`, each seen by `watcher` in time. */
async function sharedLive(actor, watcher) {
  const [from, to] = [actor.person, watcher.person];
  const name = `Made by ${from}`;
  const edited = `Edited by ${from}`;
  const took = [];
  await typeItem(actor, "To Do", name);
  took.push(await measure(`${to} sees the item ${from} created`, watcher, name, "To Do", () => actor.keyboard.press("Enter")));
  await openCard(actor, name);
  await title(actor).fill(edited);
  took.push(await measure(`${to} sees the item ${from} edited`, watcher, edited, "To Do", () => title(actor).press("Enter")));
  await closePanel(actor);
  await dragOver(actor, edited, "In Progress");
  took.push(await measure(`${to} sees the item ${from} dragged`, watcher, edited, "In Progress", () => actor.mouse.up()));
  await lane(actor, "In Progress").locator(".card", { hasText: edited }).waitFor();
  expect(took.every((ms) => ms < LIVE_MS), `${Math.max(...took)} ms is not under ${LIVE_MS} ms`);
}

// MARK: The run

async function run() {
  await server.start();
  browser = await startBrowser();
  console.log(`     ${browser.browserType().name()} ${browser.version()}, ${origin}`);
  const ann = await newPerson("Ann");
  const bob = await newPerson("Bob");
  const both = [ann, bob];
  let link = "";

  await check("a fresh server asks for its code, and a wrong one is refused", [ann], async () => {
    await ann.goto(origin);
    await ann.getByRole("heading", { name: "Set up your server" }).waitFor();
    await shoot(ann, "setup");
    await ann.getByLabel("Setup code").fill("not the code");
    await ann.getByLabel("Your name").fill("Ann Lee");
    await ann.getByLabel("Email").fill("ann@example.com");
    await ann.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await ann.getByLabel("Workspace name").fill("Team");
    await expecting(/status of 403/, async () => {
      await ann.getByRole("button", { name: "Create account and workspace" }).click();
      await ann.getByRole("alert").getByText("That isn't the setup code").waitFor();
    });
  });
  await check("the first person sets the server up and is in", [ann], async () => {
    await ann.getByLabel("Setup code").fill(CODE);
    await ann.keyboard.press("Enter");
    await ann.getByText("No projects in Team yet.").first().waitFor();
    await shoot(ann, "empty-workspace");
  });

  await check("an export file is imported from the browser's own chooser", [ann], async () => {
    const settings = await openSettings(ann, "Data");
    await shoot(ann, "settings-data");
    const chooser = ann.waitForEvent("filechooser");
    await settings.getByRole("button", { name: "Import…" }).click();
    await (await chooser).setFiles(sample);
    await dialog(ann, "Import").getByRole("button", { name: "Merge" }).click();
    const imported = dialog(ann, "Imported");
    await imported.getByText("Imported").first().waitFor();
    await imported.getByRole("button", { name: "OK" }).click();
    await openProject(ann, PROJECT);
    await card(ann, "OB-7").waitFor();
  });

  await check("an invite link is made in the Members dialog", [ann], async () => {
    const made = await inviteLink(ann, "member");
    link = made.link;
    await shoot(ann, "members");
    await done(made.members);
  });
  await check("a second person joins through the link, and its token leaves the address bar", [bob], async () => {
    await bob.goto(link);
    await bob.getByRole("heading", { name: "Join Team" }).waitFor();
    expect(!bob.url().includes("join"), `the address is ${bob.url()}`);
    await shoot(bob, "join");
    await bob.getByLabel("Your name").fill("Bob Stone");
    await bob.getByLabel("Email").fill("bob@example.com");
    await bob.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await bob.getByRole("button", { name: "Create account and join" }).click();
    await workspaceName(bob, "Team").waitFor();
    await openProject(bob, PROJECT);
    await card(bob, "OB-7").waitFor();
  });
  await check("an invite works once", [], async () => {
    const third = await newPerson("Somebody else");
    try {
      await expecting(/status of 404/, async () => {
        await third.goto(link);
        await third.getByRole("heading", { name: "This invite doesn't work" }).waitFor();
      });
      await shoot(third, "invite-used");
      await third.getByRole("button", { name: "Sign in instead" }).click();
      await third.getByRole("heading", { name: "Sign in to OpenBoard" }).waitFor();
    } finally {
      await third.context().close();
    }
  });

  // The acceptance test of Phase 2 (docs/architecture/PLAN.md).
  await check(`Phase 2: Bob sees what Ann creates, edits and drags within ${LIVE_MS} ms`, both, () => sharedLive(ann, bob));
  await check(`Phase 2: Ann sees what Bob creates, edits and drags within ${LIVE_MS} ms`, both, () => sharedLive(bob, ann));
  await shoot(ann, "board");

  await check("typing is kept while somebody else changes the same item", both, async () => {
    await openCard(bob, "Edited by Ann");
    await title(bob).fill("Bob is still typ");
    await openCard(ann, "Edited by Ann");
    await panel(ann).getByLabel("Priority").selectOption("urgent");
    await until(() => panel(bob).getByLabel("Priority").inputValue(), (value) => value === "urgent", "Bob's panel shows the priority");
    expect((await title(bob).inputValue()) === "Bob is still typ", `Bob's title is ${await title(bob).inputValue()}`);
    // The caret is still there: the next keys go on where the last ones stopped.
    await bob.keyboard.type("ing this");
    await bob.keyboard.press("Enter");
    await until(() => title(ann).inputValue(), (value) => value === "Bob is still typing this", "Ann's panel shows the title");
    expect((await panel(ann).getByLabel("Priority").inputValue()) === "urgent", "Bob's title undid Ann's priority");
  });
  await check("notes being typed are kept too, and arrive", both, async () => {
    const notes = (page) => panel(page).locator(".cm-content");
    await notes(bob).click();
    await bob.keyboard.type("First half,");
    await panel(ann).getByLabel("Priority").selectOption("low");
    await until(() => panel(bob).getByLabel("Priority").inputValue(), (value) => value === "low", "Bob's panel shows the priority");
    await bob.keyboard.type(" second half");
    await title(bob).focus();
    await notes(ann).getByText("First half, second half").waitFor();
  });
  await check("History names who did what", both, async () => {
    await panel(ann).getByRole("tab", { name: "History" }).click();
    const by = panel(ann).locator(".history-actor");
    await by.getByText("by Bob Stone").first().waitFor();
    await by.getByText("by Ann Lee").first().waitFor();
    await shoot(ann, "history");
    await closePanel(ann);
    await closePanel(bob);
  });

  await check("the workspace is exported as a download that holds everybody's items", [ann], async () => {
    const settings = await openSettings(ann, "Data");
    const downloading = ann.waitForEvent("download");
    await settings.getByRole("button", { name: "Export all data…" }).click();
    const download = await downloading;
    const file = join(out, "export.json");
    await download.saveAs(file);
    expect(/^OpenBoard .*\.json$/.test(download.suggestedFilename()), `it's called ${download.suggestedFilename()}`);
    const data = JSON.parse(readFileSync(file, "utf8"));
    const titles = data.tasks.map((task) => task.title);
    expect(titles.includes("Bob is still typing this") && titles.includes("Edited by Bob"), "the new items aren't in it");
    expect(data.projects.length === JSON.parse(readFileSync(sample, "utf8")).projects.length, `${data.projects.length} projects`);
    await dialog(ann, "Exported").getByRole("button", { name: "OK" }).click();
  });

  await check("nothing that only the desktop app has is offered", [ann], async () => {
    const settings = await openSettings(ann);
    const panes = (await settings.getByRole("navigation").getByRole("button").allInnerTexts()).map((each) => each.trim());
    expect(["Account", "Workspace", "Data"].every((each) => panes.includes(each)), `panes: ${panes}`);
    expect(!["Icon", "Connectors", "Agents"].some((each) => panes.includes(each)), `panes: ${panes}`);
    for (const pane of panes) {
      await settings.getByRole("navigation").getByRole("button", { name: pane, exact: true }).click();
      const text = await settings.innerText();
      expect(!/Back up|Data file|Open commits in|PATH|In full screen/.test(text), `${pane} shows: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
    }
    await closeSettings(ann);
    await ann.keyboard.press("Control+k");
    const offered = ["Back Up Now", "Show Backups", "Connectors", "Open Commit", "Data file", "App icon", "Connect Claude Code"];
    for (const each of offered) {
      await ann.locator(".palette-input").fill(each);
      // Search answers a moment after the last key; commands and settings are there at once.
      await sleep(300);
      const rows = await ann.locator(".palette-row .palette-title").allInnerTexts();
      expect(!rows.some((row) => row.trim().toLowerCase() === each.toLowerCase()), `the palette offers ${each}`);
    }
    // What a browser has instead is there, so the search above did look.
    await ann.locator(".palette-input").fill("Members");
    await ann.locator(".palette-row", { hasText: "Members" }).first().waitFor();
    await ann.keyboard.press("Escape");
    if (await ann.locator(".palette").count()) await ann.keyboard.press("Escape");
    await ann.locator(".palette").waitFor({ state: "detached" });
  });

  const refused = [];
  bob.on("response", (answer) => answer.status() === 403 && refused.push(answer.url()));
  await check("a project made read-only for somebody turns so on their screen, and back", both, async () => {
    await newItem(bob).waitFor();
    await giveAccess(ann, "Bob Stone", PROJECT, "viewer");
    await newItem(bob).waitFor({ state: "detached" });
    await openCard(bob, "Edited by Bob");
    expect(await title(bob).evaluate((field) => field.readOnly), "the title can be typed in");
    expect((await panel(bob).locator("select:not([disabled])").count()) === 0, "a property can be changed");
    await shoot(bob, "read-only-project");
    await closePanel(bob);
    await openProject(bob, OTHER_PROJECT);
    await newItem(bob).waitFor();
    await openProject(bob, PROJECT);
    expect((await newItem(bob).count()) === 0, "the read-only project offers a new item");
    await giveAccess(ann, "Bob Stone", PROJECT, "");
    await newItem(bob).waitFor();
    expect(refused.length === 0, `the server had to refuse ${refused.join(", ")}`);
  });
  await check("a project hidden from somebody goes from their screen, and comes back", both, async () => {
    await giveAccess(ann, "Bob Stone", PROJECT, "none");
    await project(bob, PROJECT).waitFor({ state: "detached" });
    expect((await card(bob, "OB-7").count()) === 0, "its items still show");
    await bob.keyboard.press("Control+k");
    await bob.locator(".palette-input").fill("Edited by Bob");
    await sleep(500);
    expect((await bob.locator(".palette-row", { hasText: "Edited by Bob" }).count()) === 0, "search finds its items");
    await bob.keyboard.press("Escape");
    if (await bob.locator(".palette").count()) await bob.keyboard.press("Escape");
    await giveAccess(ann, "Bob Stone", PROJECT, "");
    await openProject(bob, PROJECT);
    await card(bob, "OB-7").waitFor();
  });
  await check("a viewer reads everything and can change nothing", both, async () => {
    await giveRole(ann, "Bob Stone", "viewer");
    await newItem(bob).waitFor({ state: "detached" });
    expect((await bob.getByRole("button", { name: /^New (work item|project)/ }).count()) === 0, "something new is offered");
    await bob.keyboard.press("Alt+n");
    await sleep(300);
    expect((await bob.getByRole("dialog").count()) === 0, "the keys open the new item's sheet");
    await dragOver(bob, "Edited by Bob", "To Do");
    await bob.mouse.up();
    await sleep(500);
    expect((await lane(bob, "In Progress").locator(".card", { hasText: "Edited by Bob" }).count()) === 1, "the card moved");
    if (await panel(bob).count()) await closePanel(bob);
    await openCard(bob, "Edited by Bob");
    expect(await title(bob).evaluate((field) => field.readOnly), "the title can be typed in");
    expect((await panel(bob).locator("select:not([disabled])").count()) === 0, "a property can be changed");
    await shoot(bob, "viewer");
    await closePanel(bob);
    const settings = await openSettings(bob);
    expect((await settings.getByRole("navigation").getByRole("button", { name: "Data", exact: true }).count()) === 0, "Settings offers Data");
    await closeSettings(bob);
    await giveRole(ann, "Bob Stone", "member");
    await newItem(bob).waitFor();
    expect(refused.length === 0, `the server had to refuse ${refused.join(", ")}`);
  });

  await check("the page connects again after the server restarts, and sends what was typed meanwhile", both, async () => {
    await openCard(bob, "Edited by Bob");
    // Every attempt to connect shows in the console while the server is away.
    await expecting(/WebSocket connection to|ERR_CONNECTION|Failed to load resource/, async () => {
      await server.stop();
      await bob.getByText("Not connected to the server").waitFor();
      await title(bob).fill("Typed without a server");
      // Longer than the pause after which typing is saved, so a save has failed.
      await sleep(2500);
      await shoot(bob, "offline");
      expect((await title(bob).inputValue()) === "Typed without a server", "the title was lost");
      await server.start();
      for (const page of both) {
        await page.getByText("Not connected to the server").waitFor({ state: "detached", timeout: 20_000 });
        expect(await page.locator(".sidebar").isVisible(), `${page.person} was signed out`);
      }
      await lane(ann, "In Progress").locator(".card", { hasText: "Typed without a server" }).waitFor();
    });
    await closePanel(bob);
    // The live connection works again, not only the requests.
    await typeItem(ann, "To Do", "After the restart");
    const ms = await measure("Bob sees an item created after the restart", bob, "After the restart", "To Do", () => ann.keyboard.press("Enter"));
    expect(ms < LIVE_MS, `${ms} ms is not under ${LIVE_MS} ms`);
  });

  await check("an invite to another workspace is accepted over the open app", both, async () => {
    await ann.locator(".workspace-menu button").first().click();
    await ann.getByRole("menuitem", { name: "New workspace…" }).click();
    await dialog(ann, "New workspace").getByLabel("Name").fill("Second");
    await ann.keyboard.press("Enter");
    await ann.getByText("No projects in Second yet.").first().waitFor();
    const { link, members } = await inviteLink(ann, "member");
    await done(members);
    await bob.evaluate((hash) => (window.location.hash = hash), new URL(link).hash);
    await bob.getByRole("heading", { name: "Join Second" }).waitFor();
    await shoot(bob, "join-signed-in");
    await bob.getByRole("button", { name: "Join as Bob Stone" }).click();
    await workspaceName(bob, "Second").waitFor();
    await bob.getByText("No projects in Second yet.").first().waitFor();
  });
  await check("somebody removed from a workspace is out of it at once", both, async () => {
    const remove = async () => {
      const members = await openMembers(ann);
      await members.getByRole("button", { name: "Remove Bob Stone" }).click();
      await members.getByRole("button", { name: "Remove now" }).click();
      return members;
    };
    // Bob's page may still ask for the workspace once, and hears that it isn't there.
    const closing = /status of 404.*\/workspaces\//;
    let members;
    await expecting(closing, async () => {
      members = await remove();
      await dialog(bob, "Workspace closed").getByText("You no longer have access to Second. Team is open now.").waitFor();
    });
    await dialog(bob, "Workspace closed").getByRole("button", { name: "OK" }).click();
    await workspaceName(bob, "Team").waitFor();
    await done(members);
    await ann.locator(".workspace-menu button").first().click();
    await ann.getByRole("menuitemradio", { name: "Team" }).click();
    await openProject(ann, PROJECT);
    await expecting(closing, async () => {
      members = await remove();
      await bob.getByRole("heading", { name: "No workspace yet" }).waitFor();
    });
    await shoot(bob, "no-workspace");
    expect((await bob.locator(".card").count()) === 0, "the board still shows");
    await done(members);
  });

  await check("signing out leaves nothing behind, and a wrong password doesn't sign in", [ann], async () => {
    const settings = await openSettings(ann, "Account");
    await shoot(ann, "settings-account");
    await settings.getByRole("button", { name: "Sign out" }).click();
    await ann.getByRole("heading", { name: "Sign in to OpenBoard" }).waitFor();
    await ann.reload();
    await ann.getByRole("heading", { name: "Sign in to OpenBoard" }).waitFor();
    expect((await ann.locator(".card, .sidebar").count()) === 0, "the board is still in the page");
    await shoot(ann, "sign-in");
    await expecting(/status of 422/, async () => {
      await fillSignIn(ann, "ann@example.com", "not the password");
      await ann.getByRole("alert").getByText("The email or the password isn't right.").waitFor();
    });
    await fillSignIn(ann, "ann@example.com", PASSWORD);
    await workspaceName(ann, "Team").waitFor();
    await card(ann, "OB-7").waitFor();
  });

  await check("the content security policy blocks nothing, and the console stays quiet", [], async () => {
    expect(complaints.length === 0, [...new Set(complaints)].join(" | "));
  });
}

async function cleanUp() {
  await browser?.close().catch(() => {});
  await server.stop();
}
// However this ends, the server ends with it.
process.on("exit", () => server.running?.kill("SIGKILL"));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => cleanUp().finally(() => process.exit(1)));

try {
  await run();
} catch (error) {
  failures++;
  console.log(`FAIL the run stopped: ${error.message}`);
}
await cleanUp();
writeFileSync(join(out, "server.log"), server.log);
if (times.length) {
  const slowest = times.reduce((most, each) => (each.ms > most.ms ? each : most));
  console.log(`Live updates: ${times.map(({ ms }) => ms).join(", ")} ms; the slowest: ${slowest.what}, ${slowest.ms} ms`);
}
console.log(failures ? `${failures} check(s) failed; screenshots and the server's log in ${out}` : `all checks passed; screenshots in ${out}`);
process.exit(failures ? 1 : 0);
