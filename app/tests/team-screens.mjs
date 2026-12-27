// Checks of the desktop app's team screens without its Rust side: the built app in headless browsers
// over a fake shell with a little state in memory (`fake-shell.mjs`). It drives joining, hosting,
// sharing and leaving, every sync state, refused changes and permissions, prints PASS and FAIL lines,
// saves screenshots and text summaries like `e2e.mjs`, and exits 1 on any failure or console error.
//
//   pnpm build
//   pnpm e2e:team-screens [output folder]
//
// The parts run side by side, each in a browser context of its own. OPENBOARD_E2E_ONLY runs only the
// parts whose names match it, and OPENBOARD_E2E_BROWSER chooses the browser, as for `web.mjs`.

import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fakeShell } from "./fake-shell.mjs";
import { screens } from "./screens.mjs";
import { startBrowser } from "./team-server.mjs";

const app = resolve(import.meta.dirname, "..");
const out = resolve(process.argv[2] ?? join(tmpdir(), "openboard-e2e-team-screens"));
rmSync(out, { recursive: true, force: true, maxRetries: 10 });
mkdirSync(out, { recursive: true });
const only = process.env.OPENBOARD_E2E_ONLY ? new RegExp(process.env.OPENBOARD_E2E_ONLY, "i") : null;

const sample = JSON.parse(readFileSync(join(app, "../samples/sample-data.json"), "utf8"));
for (const task of sample.tasks) Object.assign(task, { agent: "", agent_session: "", commit_id: task.commit_id ?? null, commit_date: null });
const PROJECT = sample.projects.find((each) => each.key === "OB");
const OTHER = sample.projects.find((each) => each !== PROJECT && !each.archived);
const PASSWORD = "a long password";
const PINNED = "https://192.168.1.20:7443";
const TEAM = "https://tasks.example.com";
const LINK = `teamboard://join?server=${encodeURIComponent(PINNED)}&invite=tok&cert=sha256:ab12`;
const DESIGN = { id: "w-design", name: "Design", role: "member", read_only: [] };

const SERVERS = {
  [TEAM]: { can_create: true, workspaces: [DESIGN, { id: "w-ops", name: "Operations", role: "viewer", read_only: [] }] },
  "https://members.example.com": { workspaces: [DESIGN] },
  "https://fresh.example.com": { setup_needed: true },
  "https://strange.example.com": { kind: "untrusted", message: "The server's certificate isn't trusted by this computer." },
  "https://future.example.com": { kind: "incompatible", message: "The server speaks sync version 3, and this app versions 1 to 1." },
  [PINNED]: { workspaces: [DESIGN], invites: { tok: { id: "w-design", workspace: "Design", role: "member", invited_by: "Ann Lee" } } },
};
const user = { id: "u-sam", email: "sam@example.com", name: "Sam Stone", handle: "sam", server_admin: false };
const personal = () => ({ id: "personal", name: "Personal", kind: "local", data: sample });
const joined = (more = {}) => ({ id: "here-w-design", name: "Design", kind: "joined", server: TEAM, workspace_id: "w-design", user, role: "member", read_only: [], data: sample, ...more });
const synced = (more = {}) => ({ workspace: "here-w-design", phase: "synced", message: null, progress: null, pending: 0, refused: 0, last_sync: Date.now() - 60_000, ...more });

// MARK: The pages

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };
/** The policy of the desktop app: what it blocks shows in the console, and fails the run. */
const policy = JSON.parse(readFileSync(join(app, "src-tauri/tauri.conf.json"), "utf8")).app.security.csp;
const files = createServer((request, answer) => {
  const { pathname } = new URL(request.url, "http://localhost");
  const path = resolve(app, "dist", `.${pathname === "/" ? "/index.html" : pathname}`);
  try {
    if (!path.startsWith(resolve(app, "dist"))) throw new Error("outside");
    const body = readFileSync(path);
    answer.writeHead(200, { "Content-Type": TYPES[extname(path)] ?? "application/octet-stream", "Content-Security-Policy": policy }).end(body);
  } catch {
    answer.writeHead(404).end();
  }
});
await new Promise((listening) => files.listen(0, "127.0.0.1", listening));
const origin = `http://127.0.0.1:${files.address().port}`;
const browser = await startBrowser();

let failures = 0;
const complaints = [];
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};
async function until(read, test, what, wait = 5000) {
  let seen;
  for (const end = Date.now() + wait; Date.now() < end; await sleep(30)) {
    seen = await read();
    if (test(seen)) return seen;
  }
  throw new Error(`${what}: ${JSON.stringify(seen)}`);
}

/** Runs one part in a context of its own. Its checks build on each other, so it ends at the first that fails. */
async function part(name, start, work) {
  if (only && !only.test(name)) return;
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const problems = [];
  const complain = (text) => {
    problems.push(text);
    complaints.push(`${name}: ${text}`);
  };
  page.on("pageerror", (error) => complain(`pageerror: ${error.message.slice(0, 300)}`));
  page.on("console", (message) => ["error", "warning"].includes(message.type()) && complain(`${message.type()}: ${message.text().slice(0, 300)}`));
  const { shoot, shootFailure } = screens(out, () => problems.splice(0));
  await page.addInitScript(fakeShell, { servers: SERVERS, ...start });
  const check = async (what, run) => {
    try {
      await run();
      console.log(`PASS ${name}: ${what}`);
    } catch (error) {
      failures++;
      console.log(`FAIL ${name}: ${what}: ${error.message.split("\n").slice(0, 3).join(" | ")}`);
      await shootFailure(page, `${name} ${what}`);
      throw new Error("stop");
    }
  };
  try {
    await page.goto(origin);
    await work(page, check, async (screen) => {
      await namesOf(page, screen);
      await shoot(page, screen);
    });
  } catch (error) {
    if (error.message !== "stop") {
      failures++;
      console.log(`FAIL ${name}: the part stopped: ${error.message.split("\n")[0]}`);
      await shootFailure(page, name);
    }
  }
  await context.close();
}

/** Every control that shows has a name for a screen reader, and nothing is wider than the window. */
async function namesOf(page, screen) {
  const wrong = await page.evaluate(() => {
    const shown = [...document.querySelectorAll("button, input, select, textarea, [role=dialog]")].filter((each) => each.getClientRects().length > 0 && !each.closest("[inert]"));
    const named = (each) => each.getAttribute("aria-label") || each.getAttribute("aria-labelledby") || each.title || each.textContent.trim() || each.labels?.length || each.placeholder;
    return [
      ...shown.filter((each) => !named(each)).map((each) => `no name: ${each.outerHTML.slice(0, 120)}`),
      ...(document.documentElement.scrollWidth > window.innerWidth ? [`the page is ${document.documentElement.scrollWidth} wide`] : []),
      ...[...document.querySelectorAll(".dialog, .setup-box")].filter((each) => each.scrollWidth > each.clientWidth + 1).map((each) => `cut off at the side: ${each.className}`),
    ];
  });
  expect(wrong.length === 0, `${screen}: ${wrong.join("; ")}`);
}

const dialog = (page, name) => page.getByRole("dialog", { name });
const heading = (page, name) => page.getByRole("heading", { name });
const press = (page, name) => page.getByRole("button", { name, exact: true }).click();
const status = (page) => page.locator(".sync-status");
const panel = (page) => page.locator(".panel");
const card = (page, text) => page.locator(".card", { hasText: text });
const called = (page, method) => page.evaluate((method) => window.fake.calls.filter(([name]) => name === method).map(([, args]) => args), method);
const sync = (page, change) => page.evaluate((change) => window.fake.sync(change), change);
/** Windows keeps its own line ends there. */
const clipboard = (page) => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll("\r\n", "\n"));
const focusIn = (page, selector) => until(() => page.evaluate((selector) => Boolean(document.activeElement?.closest(selector)), selector), Boolean, `the focus isn't in ${selector}`);
async function settings(page, pane) {
  await page.keyboard.press("Control+,");
  const box = dialog(page, /^Settings$/);
  await box.waitFor();
  if (pane) await box.getByRole("navigation").getByRole("button", { name: pane, exact: true }).click();
  return box;
}
async function closeDialog(page) {
  await page.getByRole("dialog").getByRole("button", { name: "Done", exact: true }).click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
}
async function menu(page, item) {
  await page.locator(".workspace-menu button").first().click();
  await page.getByRole("menuitem", { name: item }).click();
}
async function fillPerson(page) {
  await page.getByLabel("Your name").fill("Sam Stone");
  await page.getByLabel("Email").fill("sam@example.com");
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
}
/** The server hands over the workspace's projects one by one. */
async function arrive(page, data = sample) {
  await page.evaluate((data) => window.fake.change((store) => Object.assign(store, data)), data);
}

const parts = [];

// MARK: Joining

parts.push(
  part("join by address", {}, async (page, check, shoot) => {
    await check("a fresh machine offers the three ways", async () => {
      await heading(page, "Welcome to OpenBoard").waitFor();
      for (const way of ["Just me, on this computer", "Join a team server", "Host a team server here"]) await heading(page, way).waitFor();
      await shoot("setup");
    });
    await check("an address shows where it leads, and nothing is sent yet", async () => {
      await press(page, "Join a server…");
      const field = page.getByLabel("Server address or invite link");
      await until(() => field.evaluate((each) => each === document.activeElement), Boolean, "the field has the focus");
      expect(await page.getByRole("button", { name: "Continue" }).isDisabled(), "Continue works without an address");
      await field.fill("https://tasks.example.com@evil.example/");
      await page.getByText("https://evil.example", { exact: true }).waitFor();
      await field.fill("not an address");
      await page.getByText("That isn't an address or an invite link.").waitFor();
      await field.fill("nowhere.example.com");
      await page.getByText("https://nowhere.example.com", { exact: true }).waitFor();
      await shoot("join-address");
      expect((await called(page, "look")).length === 0, "the server was asked already");
    });
    await check("a server that doesn't answer says so in the form", async () => {
      await page.keyboard.press("Enter");
      await page.getByRole("alert").getByText("Can't reach the server").waitFor();
      expect((await page.getByLabel("Server address or invite link").inputValue()) === "nowhere.example.com", "the address is gone");
    });
    await check("an untrusted certificate stops there, with no way to go on", async () => {
      await page.getByLabel("Server address or invite link").fill("strange.example.com");
      await page.keyboard.press("Enter");
      await heading(page, "This server can't be trusted").waitFor();
      const buttons = await page.getByRole("button").allInnerTexts();
      expect(buttons.join() === "Back", `it offers ${buttons}`);
      await shoot("join-untrusted");
      await press(page, "Back");
    });
    await check("a server of another version says what to do", async () => {
      await page.getByLabel("Server address or invite link").fill("future.example.com");
      await page.keyboard.press("Enter");
      await heading(page, "This server speaks another version").waitFor();
      await shoot("join-incompatible");
      await press(page, "Back");
    });
    await check("signing in shows the workspaces to choose from", async () => {
      await page.getByLabel("Server address or invite link").fill("tasks.example.com");
      await page.keyboard.press("Enter");
      await heading(page, "Sign in to the server").waitFor();
      await shoot("join-sign-in");
      await page.getByLabel("Email").fill("sam@example.com");
      await page.getByLabel("Password", { exact: true }).fill("wrong password");
      await page.keyboard.press("Enter");
      await page.getByRole("alert").getByText("The email or the password isn't right.").waitFor();
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.keyboard.press("Enter");
      await heading(page, "Choose a workspace").waitFor();
      await shoot("join-choose");
    });
    await check("a failed join shows in the list, and the next try works", async () => {
      await page.evaluate(() => (window.fake.fails.join = ["offline", "The connection was lost."]));
      await page.getByRole("button", { name: /^Design/ }).click();
      await page.getByRole("alert").getByText("The connection was lost.").waitFor();
      await page.getByRole("button", { name: /^Design/ }).click();
      await heading(page, "Loading Design").waitFor();
    });
    await check("loading shows how far it is, then the first project opens", async () => {
      await page.getByText("Asking the server for its projects…").waitFor();
      await sync(page, { phase: "loading", progress: { done: 2, of: 5 } });
      await page.getByText("2 of 5 projects.").waitFor();
      await status(page).getByText("Loading project 3 of 5").waitFor();
      await shoot("loading");
      await arrive(page);
      await sync(page, { phase: "synced", progress: null });
      await page.locator(".lane").first().waitFor();
      await status(page).getByText("Synced").waitFor();
      await shoot("joined-board");
    });
    await check("the visit was left once the workspace had the account", async () => {
      await until(() => called(page, "leave_visit"), (calls) => calls.length === 1, "leave_visit");
    });
  }),

  part("join by link", { workspaces: [personal()], current: "personal" }, async (page, check, shoot) => {
    await check("a link opened from outside fills in the form over the open app", async () => {
      await page.locator(".lane").first().waitFor();
      await page.evaluate((link) => window.fake.emit("team_link", link), LINK);
      await heading(page, "Join a team server").waitFor();
      await page.getByText(PINNED, { exact: true }).waitFor();
      await page.getByText("No other is accepted.").waitFor();
      await shoot("join-link");
      expect((await called(page, "look")).length === 0, "the server was asked already");
    });
    await check("leaving the form goes back to the workspace, and the link is forgotten", async () => {
      await press(page, "Back");
      await page.locator(".lane").first().waitFor();
      await menu(page, "Add workspace…");
      await heading(page, "Add a workspace").waitFor();
      await shoot("add-workspace");
      await press(page, "Join a server…");
      expect((await page.getByLabel("Server address or invite link").inputValue()) === "", "the link is still there");
    });
    await check("a link that comes while a form is filled in waits until it is closed", async () => {
      await press(page, "Back");
      if (await heading(page, "Add a workspace").count()) await press(page, "Cancel");
      await page.locator(".lane").first().waitFor();
      await page.getByRole("button", { name: "New work item", exact: true }).click();
      const sheet = page.getByRole("dialog");
      await sheet.getByLabel("Title", { exact: true }).fill("Half written");
      await page.evaluate((link) => window.fake.emit("team_link", link), LINK);
      await sleep(200);
      expect((await sheet.getByLabel("Title", { exact: true }).inputValue()) === "Half written", "the draft is gone");
      await sheet.getByLabel("Title", { exact: true }).fill("");
      await sheet.getByRole("button", { name: "Cancel" }).click();
      await heading(page, "Join a team server").waitFor();
      expect((await page.getByLabel("Server address or invite link").inputValue()) === LINK, "the link is lost");
    });
    await check("a new person joins with the link alone", async () => {
      await page.evaluate((link) => window.fake.emit("team_link", link), LINK);
      await until(() => page.getByLabel("Server address or invite link").inputValue(), (value) => value === LINK, "the link in the field");
      await press(page, "Continue");
      await heading(page, "Join Design").waitFor();
      await page.getByText("Ann Lee invited you.").waitFor();
      await fillPerson(page);
      await shoot("join-new-account");
      await press(page, "Create account and join");
      await heading(page, "Loading Design").waitFor();
      const [asked] = await called(page, "sign_up");
      expect(asked.invite === "tok" && asked.cert === "sha256:ab12" && asked.server === PINNED, JSON.stringify(asked));
      const typed = await page.evaluate(() => JSON.stringify(localStorage) + document.documentElement.outerHTML);
      expect(!typed.includes("a long password"), "the password is still in the page");
    });
    await check("a workspace that is here already is opened, not copied twice", async () => {
      await page.evaluate((server) => (window.fake.workspaces.find((each) => each.workspace_id === "w-design").server = server), TEAM);
      await sync(page, { phase: "synced" });
      await menu(page, "Add workspace…");
      await press(page, "Join a server…");
      await page.getByLabel("Server address or invite link").fill("tasks.example.com");
      await page.keyboard.press("Enter");
      await page.getByLabel("Email").fill("sam@example.com");
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.keyboard.press("Enter");
      await page.getByText("Already on this computer").waitFor();
      await page.getByRole("button", { name: /^Design/ }).click();
      await page.locator(".workspace-menu-name", { hasText: "Design" }).waitFor();
      expect((await called(page, "join")).length === 1, "it was joined again");
    });
  }),

  part("join from a cold start", { link: LINK }, async (page, check) => {
    await check("a link the app was started with opens the form, and the way back is setup", async () => {
      await page.getByText(PINNED, { exact: true }).waitFor();
      await press(page, "Back");
      await heading(page, "Welcome to OpenBoard").waitFor();
      await page.getByLabel("Workspace name").fill("Mine");
      await page.keyboard.press("Enter");
      await page.getByText("No projects in Mine yet.").first().waitFor();
      expect((await status(page).count()) === 0, "a local workspace shows a sync state");
    });
    await check("the first account of a fresh server joins its workspace", async () => {
      await menu(page, "Add workspace…");
      await press(page, "Join a server…");
      await page.getByLabel("Server address or invite link").fill("fresh.example.com");
      await page.keyboard.press("Enter");
      await heading(page, "Set up your server").waitFor();
      await page.getByLabel("Setup code").fill("the-code");
      await fillPerson(page);
      await page.getByLabel("Workspace name").fill("Studio");
      await press(page, "Create account and workspace");
      await heading(page, "Loading Studio").waitFor();
    });
  }),
);

// MARK: Hosting

parts.push(
  part("host", {}, async (page, check, shoot) => {
    await check("hosting says what it means before it starts", async () => {
      await press(page, "Host a server…");
      await heading(page, "Host a team server").waitFor();
      for (const words of ["Your computer is the server.", "It works on your local network.", /incoming connections|firewall/i]) await page.getByText(words).first().waitFor();
      expect(!(await page.getByLabel("Port").isVisible()), "the port shows before Advanced is opened");
      await shoot("host");
    });
    await check("a port that can't work is refused in the form", async () => {
      await fillPerson(page);
      await page.getByLabel("Workspace name").fill("Studio");
      await page.getByText("Advanced").click();
      await page.getByLabel("Port").fill("80");
      await page.keyboard.press("Enter");
      await page.getByRole("alert").getByText("from 1024 to 65535").waitFor();
      await shoot("host-advanced");
      await page.getByLabel("Port").fill("7500");
    });
    await check("starting it opens the workspace with a first invite link", async () => {
      await page.keyboard.press("Enter");
      const running = dialog(page, "Your server is running");
      const link = await running.getByLabel("Invite link").inputValue();
      expect(link.startsWith("teamboard://join?server=https%3A%2F%2F192.168.1.20%3A7500"), link);
      await shoot("host-running");
      await running.getByRole("button", { name: "Copy" }).click();
      expect((await clipboard(page)) === link, "the clipboard has something else");
      expect((await called(page, "create_invite")).length === 1, "more than one invite was made");
      await closeDialog(page);
    });
    await check("Settings › Hosting turns it off and on, keeps it awake and changes the port", async () => {
      const box = await settings(page, "Hosting");
      await box.getByText("https://192.168.1.20:7500").waitFor();
      await shoot("settings-hosting");
      await box.getByLabel("Keep this computer awake while the server runs").click();
      await until(() => page.evaluate(() => window.fake.host.keep_awake), Boolean, "keep awake");
      await box.getByLabel("Run the team server while OpenBoard is open").click();
      await box.getByText("It is off.").waitFor();
      await box.getByLabel("Port").fill("7600");
      await box.getByRole("button", { name: "Change port" }).click();
      await until(() => page.evaluate(() => window.fake.host.port), (port) => port === 7600, "the port");
      await page.evaluate(() => Object.assign(window.fake.host, { error: "Port 7600 is used by another program." }));
      await box.getByRole("alert").getByText("Port 7600 is used by another program.").waitFor();
      await shoot("settings-hosting-error");
      await closeDialog(page);
    });
    await check("a server that is off reads as offline, with the way to turn it on", async () => {
      await sync(page, { phase: "offline", pending: 1 });
      await status(page).click();
      await dialog(page, "Offline, 1 edit to send").getByRole("button", { name: "Hosting settings" }).click();
      await dialog(page, /^Settings$/).getByLabel("Run the team server while OpenBoard is open").waitFor();
      await closeDialog(page);
    });
    await check("hosting again points to the server that is there", async () => {
      await menu(page, "Add workspace…");
      await press(page, "Host a server…");
      await heading(page, "Your server is off").waitFor();
      await page.evaluate(() => (window.fake.fails.host_set = ["app", "Port 7600 is used by another program."]));
      await press(page, "Turn it on");
      await page.getByRole("alert").getByText("Port 7600 is used by another program.").waitFor();
      await page.evaluate(() => (window.fake.host.error = null));
      await press(page, "Turn it on");
      await heading(page, "This app hosts a server already").waitFor();
      await shoot("host-again");
    });
    await check("a workspace on the own server opens again after its copy was removed", async () => {
      await page.evaluate(() => {
        const { server } = window.fake.host;
        window.fake.servers[server] = { can_create: true, workspaces: [{ id: "w-hosted", name: "Studio", role: "owner", read_only: [] }] };
      });
      await press(page, "Back");
      await press(page, "Cancel");
      const box = await settings(page, "Workspace");
      await box.getByRole("button", { name: "Leave server…" }).click();
      const leaving = dialog(page, "Stop syncing Studio?");
      await leaving.getByLabel("Remove it from this computer").click();
      await leaving.getByText("the connectors are turned off").waitFor();
      await leaving.getByRole("button", { name: "Remove", exact: true }).click();
      await press(page, "Host a server…");
      await press(page, "Sign in to your server…");
      await heading(page, "Sign in to your server").waitFor();
      await page.getByLabel("Email").fill("sam@example.com");
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.keyboard.press("Enter");
      await until(() => called(page, "join"), (calls) => calls.length === 1, "join");
      await heading(page, "Loading Studio").waitFor();
    });
  }),
);

// MARK: Sync states

const REFUSED = [
  { id: 1, at: Date.now() - 3_600_000, reason: "You can only read this project now.", project: PROJECT.name, item: "OB-7", title: "Drag cards between lanes", field: "notes", value: "First line of my notes\n\n" + "- a step that took a while to write\n".repeat(12) },
  { id: 2, at: Date.now() - 7_200_000, reason: "The work item was deleted.", project: PROJECT.name, item: "OB-9", title: "Search", field: "priority", value: "high" },
  { id: 3, at: Date.now() - 7_300_000, reason: "Only an admin can delete a project.", project: OTHER.name, item: "", title: OTHER.name, field: "", value: "" },
];

parts.push(
  part("sync states", { workspaces: [personal(), joined()], current: "here-w-design", team: synced() }, async (page, check, shoot) => {
    const board = page.locator(".lane").first();
    await check("synced and sending are one quiet line", async () => {
      await board.waitFor();
      await status(page).getByText("Synced").waitFor();
      await sync(page, { phase: "sending", pending: 1 });
      await sleep(200);
      expect((await status(page).innerText()).includes("Synced"), "a short sending flickers");
      await status(page).getByText("Sending 1 edit").waitFor();
      expect((await page.locator(".notice").count()) === 0, "a notice shows for nothing");
      await sync(page, { phase: "synced", pending: 0 });
      await status(page).click();
      await dialog(page, "Synced").getByRole("button", { name: "Sync now" }).click();
      await until(() => called(page, "sync_now"), (calls) => calls.length === 1, "sync_now");
      await shoot("sync-synced");
      await closeDialog(page);
    });
    await check("offline counts what waits, and the work goes on", async () => {
      await sync(page, { phase: "offline", pending: 3 });
      await status(page).getByText("Offline, 3 edits to send").waitFor();
      await shoot("offline");
      await status(page).click();
      await dialog(page, "Offline, 3 edits to send").getByText("They are kept on this computer.").waitFor();
      await shoot("sync-offline");
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await focusIn(page, ".sync-status");
      await page.getByRole("button", { name: "New work item", exact: true }).waitFor();
    });
    await check("with the sidebar hidden, the page's header has the line", async () => {
      await page.keyboard.press("Control+s");
      await page.locator(".page-header .sync-status").getByText("Offline, 3 edits to send").waitFor();
      await shoot("offline-no-sidebar");
      await page.keyboard.press("Control+s");
      await page.locator(".sidebar .sync-status").waitFor();
    });
    await check("signed out asks for the password of the same user", async () => {
      await sync(page, { phase: "signed_out" });
      await page.locator(".notice", { hasText: "Sign in again to sync Design." }).getByRole("button", { name: "Sign in…" }).click();
      const box = dialog(page, "Signed out: sign in again");
      await box.getByText("sam@example.com to sync again").waitFor();
      expect((await box.getByLabel("Email").count()) === 0, "another email can be typed");
      await shoot("sync-signed-out");
      await box.getByLabel("Password", { exact: true }).fill("wrong password");
      await page.keyboard.press("Enter");
      await box.getByRole("alert").getByText("isn't right").waitFor();
      await box.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.keyboard.press("Enter");
      await box.waitFor({ state: "detached" });
      await status(page).getByText("Synced").waitFor();
    });
    await check("an untrusted certificate is a clear warning without a way around it", async () => {
      await sync(page, { phase: "untrusted", message: "The server showed another certificate than the one this workspace was joined with." });
      await page.locator(".notice.warning").getByRole("button", { name: "Details…" }).click();
      const box = dialog(page, "Server not trusted");
      await box.getByRole("alert").getByText("another certificate").waitFor();
      const buttons = (await box.getByRole("button").allInnerTexts()).join();
      expect(buttons === "Leave server…,Try again,Done", `it offers ${buttons}`);
      await shoot("sync-untrusted");
      await closeDialog(page);
      await shoot("notice-untrusted");
      await page.getByRole("button", { name: /^Not now: The server of Design/ }).click();
      await page.locator(".notice").waitFor({ state: "detached" });
    });
    for (const [phase, title, message] of [
      ["incompatible", "Sync needs an update", "The server speaks sync version 3, and this app versions 1 to 1."],
      ["failed", "Sync stopped", "The data file couldn't be written: the disk is full."],
    ]) {
      await check(`${phase} says why`, async () => {
        await sync(page, { phase, message });
        await status(page).click();
        await dialog(page, title).getByText(message).waitFor();
        await shoot(`sync-${phase}`);
        await closeDialog(page);
      });
    }
    await check("refused changes are counted, listed, copied and cleared", async () => {
      await page.evaluate((refused) => (window.fake.refused = refused), REFUSED);
      await sync(page, { phase: "synced", message: null, refused: 3 });
      await status(page).getByText("3 refused").waitFor();
      await page.locator(".notice", { hasText: "The server didn't take 3 of your changes." }).getByRole("button", { name: "Show…" }).click();
      const box = dialog(page, "Changes the server didn't take");
      await box.getByText("You can only read this project now.").waitFor();
      await shoot("refused");
      await box.getByRole("button", { name: "Copy your value for OB-7, notes" }).click();
      await until(() => clipboard(page), (text) => text === REFUSED[0].value, "the clipboard");
      await box.getByRole("button", { name: "Clear OB-9, priority" }).click();
      await until(() => box.getByRole("listitem").count(), (count) => count === 2, "two are left");
      await box.getByRole("button", { name: "Clear all" }).click();
      await box.getByText("Nothing here.").waitFor();
      await closeDialog(page);
      await until(() => status(page).innerText(), (text) => text.trim() === "Synced", "the count is gone");
      expect((await page.locator(".notice").count()) === 0, "the notice stays");
    });
    await check("somebody no longer in the team keeps the copy or removes it", async () => {
      await page.evaluate((refused) => (window.fake.refused = refused.slice(0, 1)), REFUSED);
      await sync(page, { phase: "removed", pending: 2, refused: 1 });
      await page.locator(".notice", { hasText: "no longer a member of Design" }).getByRole("button", { name: "Keep or remove…" }).click();
      const box = dialog(page, "You're no longer in Design");
      await box.getByText("2 edits haven't been sent, and 1 change was refused.").waitFor();
      expect((await box.getByText("Also leave the team").count()) === 0, "it offers to leave the team");
      await shoot("removed");
      await box.getByLabel("Remove it from this computer").click();
      await box.getByText("They are gone when you remove the copy.").waitFor();
      await box.getByRole("button", { name: "Remove", exact: true }).click();
      await page.locator(".workspace-menu-name", { hasText: "Personal" }).waitFor();
      await board.waitFor();
      expect((await status(page).count()) === 0, "a local workspace shows a sync state");
      const [asked] = await called(page, "leave");
      expect(asked.keep === false && asked.leave_team === false, JSON.stringify(asked));
    });
  }),
);

// MARK: Sharing and leaving

const share = async (page) => {
  await page.locator(".lane").first().waitFor();
  await menu(page, "Share this workspace…");
  await heading(page, "Share Personal").waitFor();
};

parts.push(
  part("share on a server", { workspaces: [personal()], current: "personal" }, async (page, check, shoot) => {
    await check("sharing says what goes to the server", async () => {
      await share(page);
      await page.getByText("Connectors, repository folders and backups stay on this computer.").waitFor();
      await shoot("share");
    });
    await check("an account that may not create workspaces is told so", async () => {
      await press(page, "Use a team server…");
      await page.getByLabel("Server address or invite link").fill("members.example.com");
      await page.keyboard.press("Enter");
      await page.getByLabel("Email").fill("sam@example.com");
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.keyboard.press("Enter");
      await heading(page, "You can't create workspaces there").waitFor();
      await shoot("share-not-allowed");
      await press(page, "Back");
      await until(() => called(page, "leave_visit"), (calls) => calls.length === 1, "the sign-in is left");
    });
    await check("one that may shares it, and what failed can be tried again", async () => {
      await page.getByLabel("Server address or invite link").fill("tasks.example.com");
      await page.keyboard.press("Enter");
      await page.getByLabel("Email").fill("sam@example.com");
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.keyboard.press("Enter");
      await heading(page, "Share Personal").waitFor();
      await shoot("share-name");
      await page.getByLabel("Workspace name").fill("Together");
      await page.evaluate(() => (window.fake.fails.share = ["offline", "The connection was lost. Nothing was shared."]));
      await page.keyboard.press("Enter");
      await page.getByRole("alert").getByText("Nothing was shared.").waitFor();
      expect((await page.getByLabel("Workspace name").inputValue()) === "Together", "the name is gone");
      await press(page, "Share workspace");
      const box = dialog(page, "Together is on the server");
      expect((await box.getByLabel("Invite link").inputValue()).startsWith(`${TEAM}/#/join/`), "no browser link");
      await shoot("shared");
      await closeDialog(page);
      await status(page).getByText("Synced").waitFor();
      await page.locator(".lane").first().waitFor();
    });
    await check("leaving says what is unsent, and keeps the copy", async () => {
      await sync(page, { phase: "offline", pending: 4 });
      const box = await settings(page, "Workspace");
      await box.getByText("Offline, 4 edits to send").waitFor();
      await shoot("settings-workspace");
      await box.getByRole("button", { name: "Leave server…" }).click();
      const leave = dialog(page, "Stop syncing Together?");
      await leave.getByText("4 edits haven't been sent. What isn't sent stays in your copy.").waitFor();
      await shoot("leave");
      await leave.getByLabel(/^Also leave the team/).click();
      await page.evaluate(() => (window.fake.fails.leave = ["conflict", "The last owner can't leave. Make somebody else an owner first."]));
      await leave.getByRole("button", { name: "Keep and stop syncing" }).click();
      await leave.getByRole("alert").getByText("The last owner can't leave.").waitFor();
      await leave.getByLabel(/^Also leave the team/).click();
      await leave.getByRole("button", { name: "Keep and stop syncing" }).click();
      await leave.waitFor({ state: "detached" });
      await status(page).waitFor({ state: "detached" });
      await page.locator(".lane").first().waitFor();
      await page.locator(".workspace-menu-name", { hasText: "Together" }).waitFor();
    });
    await check("a local workspace has no team settings but the one to share it", async () => {
      const box = await settings(page);
      const panes = (await box.getByRole("navigation").getByRole("button").allInnerTexts()).map((each) => each.trim());
      expect(!panes.includes("Account") && panes.includes("Workspace") && panes.includes("Hosting"), `panes: ${panes}`);
      await box.getByRole("navigation").getByRole("button", { name: "Workspace", exact: true }).click();
      await box.getByRole("button", { name: "Share this workspace…" }).waitFor();
      await shoot("settings-workspace-local");
      await closeDialog(page);
      const items = await page.evaluate(() => Object.fromEntries(window.fake.menu.menus.flatMap((each) => each.items).filter((each) => each.kind === "item").map((each) => [each.id, each.enabled])));
      expect(items["share-workspace"] && !items.members && !items["leave-server"] && !items["sync-now"], JSON.stringify(items));
    });
  }),

  part("share from this computer", { workspaces: [personal()], current: "personal" }, async (page, check, shoot) => {
    await check("sharing here starts the server with the open workspace", async () => {
      await share(page);
      await press(page, "Host it here…");
      await heading(page, "Share Personal from this computer").waitFor();
      expect((await page.getByLabel("Workspace name").inputValue()) === "Personal", "the name isn't filled in");
      await fillPerson(page);
      await shoot("share-host");
      await press(page, "Create account and start hosting");
      await dialog(page, "Your server is running").getByLabel("Invite link").waitFor();
      const [asked] = await called(page, "host_start");
      expect(asked.share === true && asked.port === 7443, JSON.stringify(asked));
      await closeDialog(page);
      await page.locator(".lane").first().waitFor();
    });
    await check("the next one signs in to the server that runs", async () => {
      await menu(page, "Add workspace…");
      await page.getByLabel("Workspace name").fill("Second");
      await press(page, "Create workspace");
      await page.locator(".workspace-menu-name", { hasText: "Second" }).waitFor();
      await page.evaluate(() => (window.fake.servers[window.fake.host.server] = { can_create: true, workspaces: [] }));
      await menu(page, "Share this workspace…");
      await press(page, "Host it here…");
      await heading(page, "Sign in to your server").waitFor();
      await shoot("share-own-server");
      await page.getByLabel("Email").fill("sam@example.com");
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.keyboard.press("Enter");
      await press(page, "Share workspace");
      await dialog(page, "Your server is running").getByLabel("Invite link").waitFor();
    });
  }),
);

// MARK: What a member may do, and the desktop's own parts

const history = (task) => [
  { task_id: task.id, at: Date.now() - 5000, field: "title", old_value: "Before", new_value: task.title, actor: "ann", outcome: "", seq: 1 },
  { task_id: task.id, at: Date.now() - 4000, field: "priority", old_value: "none", new_value: "high", actor: "sam/claude", outcome: "", seq: 2 },
];
const TASK = sample.tasks.find((task) => task.project_id === PROJECT.id && task.status === "todo");

parts.push(
  part("working in a joined workspace", { workspaces: [personal(), joined({ data: { ...sample, history: history(TASK) } })], current: "here-w-design", team: synced() }, async (page, check, shoot) => {
    const openCard = async () => {
      await card(page, TASK.title).click();
      await panel(page).getByLabel("Title", { exact: true }).waitFor();
    };
    const title = panel(page).getByLabel("Title", { exact: true });
    const pulled = (patch) => page.evaluate(({ id, patch }) => window.fake.change((data) => Object.assign(data.tasks.find((each) => each.id === id), patch)), { id: TASK.id, patch });

    await check("typing stays while a pull changes the item under it, and is saved", async () => {
      await page.locator(".lane").first().waitFor();
      await openCard();
      await title.fill("Still typ");
      await pulled({ priority: "urgent", title: "Ann's title" });
      await until(() => panel(page).getByLabel("Priority").inputValue(), (value) => value === "urgent", "the pulled priority");
      expect((await title.inputValue()) === "Still typ", `the title is ${await title.inputValue()}`);
      await page.keyboard.type("ing");
      await page.keyboard.press("Enter");
      const saved = () => page.evaluate((id) => window.fake.workspaces.find((each) => each.id === window.fake.current).data.tasks.find((each) => each.id === id), TASK.id);
      await until(saved, (task) => task.title === "Still typing", "the title in the store");
      expect((await saved()).priority === "urgent", "the typed title undid the pulled priority");
    });
    await check("an item deleted by a pull keeps what is being typed into it", async () => {
      await title.fill("Not lost");
      await page.evaluate((id) => window.fake.change((data) => ((data.gone = data.tasks.find((each) => each.id === id)), (data.tasks = data.tasks.filter((each) => each.id !== id)))), TASK.id);
      await panel(page).getByText("archived or deleted elsewhere").waitFor();
      expect((await title.inputValue()) === "Not lost", "the title is gone");
      await page.evaluate(() => window.fake.change((data) => data.tasks.push(data.gone)));
      await panel(page).getByText("archived or deleted elsewhere").waitFor({ state: "detached" });
      await title.press("Enter");
    });
    await check("History names members, and the agent that worked for one", async () => {
      await panel(page).getByRole("tab", { name: "History" }).click();
      await panel(page).getByText("by Ann Lee").waitFor();
      await panel(page).getByText("by Sam Stone (claude)").waitFor();
      await panel(page).getByRole("button", { name: "Close", exact: true }).click();
    });
    await check("Account has the name, the password and the devices, and no sign-out of a browser", async () => {
      const box = await settings(page, "Account");
      await box.getByText("Studio PC (this computer)").waitFor();
      expect((await box.getByText("This browser").count()) === 0, "it offers to sign out of a browser");
      await shoot("settings-account");
      await box.getByLabel("Name", { exact: true }).fill("Sam S.");
      await page.keyboard.press("Enter");
      await box.getByText("shown in History as Sam S.").waitFor();
      await box.getByRole("button", { name: "Sign out Old laptop" }).click();
      await box.getByRole("button", { name: "Sign out now" }).click();
      await box.getByText("Old laptop").waitFor({ state: "detached" });
      await box.getByRole("searchbox", { name: "Search settings" }).fill("leave server");
      await page.keyboard.press("Enter");
      await box.locator('[data-setting="leaveServer"].revealed').waitFor();
      await closeDialog(page);
    });
    await check("a member's Data pane keeps the backups and leaves out what only admins do", async () => {
      const box = await settings(page, "Data");
      await box.getByRole("button", { name: "Back up now" }).click();
      await box.getByText("today.sqlite").waitFor();
      expect((await box.getByRole("button", { name: "Import…" }).count()) === 0, "a member can import");
      for (const pane of ["Connectors", "Agents", "Icon"]) await box.getByRole("navigation").getByRole("button", { name: pane, exact: true }).waitFor();
      await closeDialog(page);
    });
    await check("Members leads to leaving the server for the user's own row", async () => {
      await menu(page, "Members…");
      const box = dialog(page, "Members of Design");
      await box.getByText("Ann Lee").waitFor();
      await shoot("members");
      await box.getByRole("button", { name: "Leave the workspace" }).click();
      await dialog(page, "Stop syncing Design?").getByRole("button", { name: "Cancel" }).click();
    });
    await check("an admin imports by merging only", async () => {
      await page.evaluate(() => (window.fake.workspaces.find((each) => each.id === window.fake.current).role = "admin"));
      await sync(page, {});
      const box = await settings(page, "Data");
      await box.getByRole("button", { name: "Import…" }).click();
      const choice = dialog(page, "Import");
      await choice.getByRole("button", { name: "Merge" }).waitFor();
      expect((await choice.getByRole("button", { name: "Replace All" }).count()) === 0, "Replace is offered");
      await shoot("import");
      await choice.getByRole("button", { name: "Cancel" }).click();
    });
    await check("a project turned read-only can be read and not changed", async () => {
      await page.evaluate((id) => Object.assign(window.fake.workspaces.find((each) => each.id === window.fake.current), { role: "member", read_only: [id] }), PROJECT.id);
      await sync(page, {});
      const add = page.getByRole("button", { name: "New work item", exact: true });
      await add.waitFor({ state: "detached" });
      await page.locator(".sidebar-row", { hasText: OTHER.name }).click();
      await add.waitFor();
      await page.locator(".sidebar-row", { hasText: PROJECT.name }).click();
      await page.locator(".card").first().click();
      expect(await title.evaluate((field) => field.readOnly), "the title can be typed in");
      expect((await panel(page).locator(".commit-input").count()) === 0, "a commit can be typed in");
      await shoot("read-only");
      await panel(page).getByRole("button", { name: "Close", exact: true }).click();
    });
    await check("a viewer changes nothing", async () => {
      await page.evaluate(() => Object.assign(window.fake.workspaces.find((each) => each.id === window.fake.current), { role: "viewer", read_only: [] }));
      await sync(page, {});
      await page.getByRole("button", { name: "New project" }).waitFor({ state: "detached" });
      await page.locator(".sidebar-row", { hasText: OTHER.name }).click();
      expect((await page.getByRole("button", { name: /^New (work item|project)/ }).count()) === 0, "something new is offered");
    });
    await check("the palette has the team's commands", async () => {
      await page.keyboard.press("Control+k");
      await page.locator(".palette-input").fill("refused");
      await page.locator(".palette-row", { hasText: "Refused changes" }).first().click();
      await dialog(page, "Changes the server didn't take").waitFor();
      await closeDialog(page);
    });
    await check("another workspace has its own state, and back again", async () => {
      await page.locator(".workspace-menu button").first().click();
      await page.getByRole("menuitemradio", { name: "Personal" }).click();
      await status(page).waitFor({ state: "detached" });
      await page.getByRole("button", { name: "New work item", exact: true }).waitFor();
      await page.locator(".workspace-menu button").first().click();
      await page.getByRole("menuitemradio", { name: "Design" }).click();
      await status(page).getByText("Synced").waitFor();
    });
  }),

  part("a pinned store", { workspaces: [{ ...personal(), id: "pinned" }], current: "pinned", pinned: true }, async (page, check) => {
    await check("it offers no teams, and says why a link can't be used", async () => {
      await page.locator(".lane").first().waitFor();
      const box = await settings(page);
      const panes = (await box.getByRole("navigation").getByRole("button").allInnerTexts()).map((each) => each.trim());
      expect(!["Workspace", "Hosting", "Account"].some((each) => panes.includes(each)), `panes: ${panes}`);
      await closeDialog(page);
      await page.evaluate((link) => window.fake.emit("team_link", link), LINK);
      await dialog(page, "Can't join from this window").getByRole("button", { name: "OK" }).click();
    });
  }),
);

await Promise.all(parts);
await browser.close();
files.close();
if (complaints.length) {
  failures++;
  console.log(`FAIL the console said: ${[...new Set(complaints)].join(" | ")}`);
} else console.log("PASS the content security policy blocks nothing, and the console stays quiet");
console.log(failures ? `${failures} check(s) failed; screenshots in ${out}` : `all checks passed; screenshots in ${out}`);
process.exit(failures ? 1 : 0);
