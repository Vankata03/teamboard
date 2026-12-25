// End-to-end checks of what the browser client does with edits when something goes wrong: a save that
// fails or takes its time, a session that ends, another user in the same browser, another workspace.
// Starts the real team server on a free port with its data in a temporary folder and drives a headless
// Chromium (Playwright), which holds back or fails single requests. Prints PASS and FAIL lines and
// exits 1 on any failure.
//
//   pnpm build && cargo build -p openboard-server
//   node tests/web-edits.mjs [output folder]
//
// OPENBOARD_E2E_ONLY runs only the checks whose names match it. OPENBOARD_E2E_BROWSER chooses the
// browser, as for `web.mjs`.

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startBrowser, teamServer } from "./team-server.mjs";

const out = resolve(process.argv[2] ?? join(tmpdir(), `openboard-web-edits-${process.pid}`));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const only = process.env.OPENBOARD_E2E_ONLY ? new RegExp(process.env.OPENBOARD_E2E_ONLY, "i") : null;
const PASSWORD = "a long password";
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};
/** Waits until `work` answers something true. */
async function until(work, message, ms = 9000) {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const found = await work();
    if (found) return found;
    if (Date.now() > end) throw new Error(message);
  }
}

const server = await teamServer(join(out, "data"), "setup-code");
const base = server.origin;

/** Somebody at the API with a session of their own, beside the browser. */
function client() {
  let cookie = "";
  const ask = async (method, path, body) => {
    const answer = await fetch(`${base}/api/v1${path}`, {
      method,
      headers: { origin: base, "content-type": "application/json", cookie },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
    cookie = answer.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    const { ok, error } = await answer.json();
    if (error) throw new Error(`${method} ${path}: ${error.kind}: ${error.message}`);
    return ok;
  };
  ask.call = (workspace, method, args) => ask("POST", `/workspaces/${workspace}/call/${method}`, args);
  return ask;
}

const AT_ONCE = 5;
let failures = 0;
let total = 0;
let browser;
let ana;
let bob;
let team;
let second;
let count = 0;

/** A project of the check's own with work items in it, by title. */
async function project(titles, workspace = team) {
  count++;
  const made = await ana.call(workspace, "create_project_from", { project: { name: `Check ${count}`, key: `C${count}`, icon: "", color: "teal", theme_colors: [], theme_mode: "auto", theme_intensity: 50, theme_grain: 0 } }).catch(async () =>
    ana.call(workspace, "create_project", { name: `Check ${count}` }),
  );
  const lanes = await ana.call(workspace, "lanes", { project_id: made.id });
  const lane = (status) => lanes.find((each) => each.status === status);
  const tasks = [];
  for (const title of titles) tasks.push(await ana.call(workspace, "create_task", { lane_id: lane("todo").id, title, at_top: false }));
  return { ...made, workspace, lanes, lane, tasks };
}
const taskNow = (task, workspace = team) => ana.call(workspace, "task", { id: task.id });
const history = (task) => ana.call(team, "task_history", { task_id: task.id });

/** A browser of its own, signed in as `email`, with the project open. */
async function open(email, at, { page: startsAt = "/", signedIn = true } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  context.setDefaultTimeout(8000);
  opened.getStore().push(context);
  if (signedIn) {
    const answer = await context.request.post(`${base}/api/v1/session`, { headers: { origin: base }, data: { email, password: PASSWORD } });
    expect(answer.ok(), `${email} couldn't sign in`);
  }
  if (at)
    await context.addInitScript(
      ([workspace, project]) => {
        if (sessionStorage.getItem("started")) return;
        sessionStorage.setItem("started", "yes");
        localStorage.setItem("openboard.workspace", workspace);
        localStorage.setItem("openboard.project", project);
        localStorage.setItem("openboard.place", "project");
      },
      [at.workspace, at.id],
    );
  const page = await context.newPage();
  page.asked = [];
  page.problems = [];
  page.on("pageerror", (error) => page.problems.push(error.stack ?? error.message));
  for (const event of ["request", "requestfinished", "requestfailed"]) page.on(event, (request) => page.problems.push(`${(performance.now() / 1000).toFixed(2)} ${event} ${request.method()} ${request.url().slice(base.length)} ${event === "requestfailed" ? request.failure()?.errorText : ""}`));
  page.on("dialog", (dialog) => {
    page.asked.push(dialog.type());
    void dialog.accept().catch(() => {});
  });
  await page.goto(base + startsAt);
  if (at && signedIn) await page.locator(".card").first().waitFor();
  return { context, page };
}

/**
 * Stops the calls of one store method on their way to the server. `next()` waits for one and answers
 * what to do with it: `pass()`, or `fail()`, as when the connection breaks.
 */
async function hold(page, method) {
  const waiting = [];
  let open = false;
  const control = {
    seen: 0,
    async next() {
      const route = await until(() => waiting.shift(), `no ${method} was sent`);
      return { route, body: route.request().postDataJSON(), headers: route.request().headers(), pass: () => route.continue(), fail: () => route.abort() };
    },
    async let() {
      open = true;
      // One the page left behind has nowhere to go.
      for (const route of waiting.splice(0)) await route.continue().catch(() => {});
    },
  };
  // The route stays when it lets everything through: taking one away can leave a request hanging that
  // is just on its way.
  await page.route(`**/call/${method}`, (route) => {
    control.seen++;
    if (open) return route.continue();
    waiting.push(route);
  });
  return control;
}
/** Requests to `path` fail until the answer is called; without an `answer` of the server's, the connection breaks. */
async function failing(page, path, answer) {
  let fails = true;
  await page.route(path, (route) => (!fails ? route.continue() : answer ? route.fulfill({ contentType: "application/json", ...answer }) : route.abort()));
  return () => (fails = false);
}
const cutOff = (page) => failing(page, "**/api/v1/**");

const card = (page, title) => page.locator(".card", { hasText: title });
const panel = (page) => page.locator(".panel");
const titleOf = (page) => panel(page).getByLabel("Title", { exact: true });
const notesOf = (page) => panel(page).locator(".cm-content");
const focused = (page) => page.evaluate(() => (document.activeElement === document.body ? "nothing" : `${document.activeElement.tagName} ${document.activeElement.getAttribute("aria-label") ?? document.activeElement.textContent}`.trim()));
/** Ends the browser's session behind its back. */
const endSession = async (context) => {
  const cookie = (await context.cookies()).find((each) => each.name === "openboard_session");
  await fetch(`${base}/api/v1/session`, { method: "DELETE", headers: { origin: base, "content-type": "application/json", cookie: `openboard_session=${cookie.value}` }, body: "{}" });
};
async function signInForm(page, email, password = PASSWORD) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: /^Sign in/ }).click();
}

/** The checks, each in browsers and with work items of its own, so a few run at the same time. */
const queue = [];
const check = (name, work) => (!only || only.test(name)) && queue.push({ name, work });
/** The browsers the running check has opened. */
const opened = new AsyncLocalStorage();

async function run({ name, work }) {
  const contexts = [];
  try {
    await opened.run(contexts, work);
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${error.message.split("\n")[0]}`);
    const file = join(out, `failed-${name.replace(/[^a-z0-9]+/gi, "-").slice(0, 80)}`);
    for (const [index, page] of contexts.flatMap((context) => context.pages()).entries()) {
      await page.screenshot({ path: `${file}-${index}.jpg`, type: "jpeg", quality: 60 }).catch(() => {});
      writeFileSync(`${file}-${index}.txt`, `${page.url()}\n${(page.problems ?? []).slice(-120).join("\n")}\n\n${await page.locator("body").innerHTML().catch(() => "")}`);
    }
  }
  for (const context of contexts) await context.close();
}

function addChecks() {
  // MARK: Text that isn't saved

  check("a title stays typed when its save fails after the field was left, and is sent again", async () => {
    const at = await project(["Old title"]);
    const { page } = await open("ana@example.com", at);
    await card(page, "Old title").click();
    const save = await hold(page, "update_task_from");
    await titleOf(page).fill("New title");
    await titleOf(page).press("Enter");
    const sent = await save.next();
    await titleOf(page).press("Tab");
    await sent.fail();
    await page.locator(".error").first().waitFor();
    expect((await titleOf(page).inputValue()) === "New title", `the field holds ${await titleOf(page).inputValue()}`);
    await page.getByRole("button", { name: "Save the title" }).waitFor();
    await page.getByText("isn't saved yet").waitFor();
    expect((await taskNow(at.tasks[0])).title === "Old title", "the store has it already");
    await save.let();
    await until(async () => (await taskNow(at.tasks[0])).title === "New title", "it wasn't sent again");
    await page.getByRole("button", { name: "Save the title" }).waitFor({ state: "detached" });
    await page.getByText("isn't saved yet").waitFor({ state: "detached" });
  });

  check("notes stay typed when their autosave fails after the editor was left", async () => {
    const at = await project(["Notes"]);
    const { page } = await open("ana@example.com", at);
    await card(page, "Notes").click();
    const save = await hold(page, "update_task_from");
    await notesOf(page).click();
    await page.keyboard.type("Written before the wifi went");
    const sent = await save.next();
    await titleOf(page).focus();
    await sleep(100);
    await sent.fail();
    await page.locator(".error").first().waitFor();
    expect((await notesOf(page).innerText()).includes("before the wifi"), "the notes are gone");
    await page.getByRole("button", { name: "Save the notes" }).waitFor();
    await save.let();
    await page.getByRole("button", { name: "Save the notes" }).click();
    await until(async () => (await taskNow(at.tasks[0])).notes === "Written before the wifi went", "the ✓ didn't save them");
  });

  check("what is typed while a save runs is saved after it", async () => {
    const at = await project(["First"]);
    const { page } = await open("ana@example.com", at);
    await card(page, "First").click();
    const save = await hold(page, "update_task_from");
    await titleOf(page).fill("Second");
    await titleOf(page).press("Enter");
    const sent = await save.next();
    await titleOf(page).fill("Third");
    await titleOf(page).press("Enter");
    await sent.pass();
    await (await save.next()).pass();
    await until(async () => (await taskNow(at.tasks[0])).title === "Third", "the later title was lost");
    await page.getByRole("button", { name: "Save the title" }).waitFor({ state: "detached" });
    expect((await titleOf(page).inputValue()) === "Third", "the field shows another title");
  });

  check("typing that finds the session ended is saved once the same user signs in again", async () => {
    const at = await project(["Before"]);
    const { context, page } = await open("ana@example.com", at);
    await card(page, "Before").click();
    const save = await hold(page, "update_task_from");
    await titleOf(page).fill("After");
    await titleOf(page).press("Enter");
    const sent = await save.next();
    await endSession(context);
    await sent.pass();
    await page.getByRole("heading", { name: "Sign in again" }).waitFor();
    await save.let();
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await until(async () => (await taskNow(at.tasks[0])).title === "After", "it wasn't sent after signing in");
  });

  check("an edit made offline survives its panel being closed, shows, and is sent on reconnect", async () => {
    const at = await project(["Offline item", "Other"]);
    const { page } = await open("ana@example.com", at);
    await card(page, "Offline item").click();
    const back = await cutOff(page);
    await titleOf(page).fill("Typed offline");
    await panel(page).getByRole("button", { name: "Close" }).click();
    await page.getByText(/Your change to the title of .* isn't saved yet/).waitFor();
    await page.getByRole("button", { name: /^Open / }).click();
    await until(async () => (await titleOf(page).inputValue()) === "Typed offline", "the panel opened without the typed title");
    await panel(page).getByRole("button", { name: "Close" }).click();
    back();
    await until(async () => (await taskNow(at.tasks[0])).title === "Typed offline", "it was never sent");
    await page.getByText(/isn't saved yet/).waitFor({ state: "detached" });
  });

  check("leaving the page asks first while something is unsaved, and not otherwise", async () => {
    const at = await project(["Leave me"]);
    const { page } = await open("ana@example.com", at);
    await card(page, "Leave me").click();
    const back = await cutOff(page);
    await titleOf(page).fill("Unsaved");
    await panel(page).getByRole("button", { name: "Close" }).click();
    await page.getByText(/isn't saved yet/).waitFor();
    // The page itself must still load.
    back();
    const save = await hold(page, "update_task_from");
    await page.reload();
    expect(page.asked.includes("beforeunload"), "the page went without asking");
    await save.let();
    page.asked.length = 0;
    await card(page, /Leave me|Unsaved/).waitFor();
    await card(page, /Leave me|Unsaved/).click();
    await page.reload();
    expect(page.asked.length === 0, "it asked with nothing unsaved");
  });

  check("an unsaved title goes to its own workspace after another one opens", async () => {
    const at = await project(["Here"]);
    const { page } = await open("ana@example.com", at);
    await card(page, "Here").click();
    const works = await failing(page, "**/call/update_task_from");
    await titleOf(page).fill("Still here");
    await page.locator(".workspace-menu button").first().click();
    await page.locator(".workspace-menu .menu-item", { hasText: "Second" }).click();
    await until(() => page.evaluate((id) => localStorage.getItem("openboard.workspace") === id, second), "the other workspace didn't open");
    await page.getByText(/Your change to the title of .* isn't saved yet/).waitFor();
    const path = page.waitForRequest((request) => request.url().endsWith("/call/update_task_from"));
    works();
    expect((await path).url().includes(team), "it was sent to the other workspace");
    await until(async () => (await taskNow(at.tasks[0])).title === "Still here", "it was dropped at the switch");
  });

  check("a rename on the card that fails keeps the typed title", async () => {
    const at = await project(["Card title"]);
    const { page } = await open("ana@example.com", at);
    await card(page, "Card title").click();
    const works = await failing(page, "**/call/update_task_from", { status: 500, body: '{"error":{"kind":"storage","message":"The disk is full."}}' });
    await page.locator(".card-title").click();
    await page.getByLabel("Rename").fill("Better title");
    await page.getByLabel("Rename").press("Enter");
    await page.getByText(/Your change to the title of/).waitFor();
    await page.locator(".card-title").click();
    expect((await page.getByLabel("Rename").inputValue()) === "Better title", "the field opened without it");
    works();
    await page.getByLabel("Rename").press("Enter");
    await until(async () => (await taskNow(at.tasks[0])).title === "Better title", "it wasn't saved");
  });

  // MARK: Another user

  check("a second user signing in on the form gets a fresh page, and the first one's typing isn't saved as theirs", async () => {
    const at = await project(["Ana's item"]);
    const { context, page } = await open("ana@example.com", at);
    await card(page, "Ana's item").click();
    const save = await hold(page, "update_task_from");
    await titleOf(page).fill("Ana was typing");
    await endSession(context);
    await page.getByRole("heading", { name: "Sign in again" }).waitFor({ timeout: 12000 });
    await save.let();
    await signInForm(page, "bob@example.com");
    await page.locator(".card").first().waitFor();
    await sleep(1500);
    expect((await panel(page).count()) === 0, "Ana's panel is open for Bob");
    expect((await taskNow(at.tasks[0])).title === "Ana's item", "Ana's typing was saved");
    expect(!(await history(at.tasks[0])).some((change) => change.actor === "bob"), "Bob is in the item's History");
  });

  check("a tab without a live connection does nothing as the user who signed in in another tab", async () => {
    const at = await project(["Shared cookie"]);
    const { context, page } = await open("ana@example.com", null);
    await page.close();
    await context.routeWebSocket(/\/events$/, (socket) => socket.close());
    const first = await context.newPage();
    await first.goto(base);
    await first.evaluate(([w, p]) => Object.entries({ workspace: w, project: p, place: "project" }).forEach(([key, value]) => localStorage.setItem(`openboard.${key}`, value)), [team, at.id]);
    await first.reload();
    await card(first, "Shared cookie").click();
    const other = await context.newPage();
    await other.goto(base);
    await other.locator(".sidebar").waitFor();
    // Bob signs in there: the browser's one cookie is his now.
    const { id } = (await other.evaluate(async ([password]) => {
      const headers = { "Content-Type": "application/json" };
      await fetch("/api/v1/session", { method: "DELETE", headers, body: "{}" });
      return (await fetch("/api/v1/session", { method: "POST", headers, body: JSON.stringify({ email: "bob@example.com", password }) })).json();
    }, [PASSWORD])).ok.user;
    const refused = first.waitForResponse((answer) => answer.url().endsWith("/call/update_task_from"));
    await panel(first).getByLabel("Priority").selectOption("urgent");
    const answer = await refused;
    expect(answer.status() === 401, `the server answered ${answer.status()}`);
    expect(answer.request().headers()["x-openboard-user"] !== id, "the change was sent as Bob's");
    await until(async () => (await panel(first).count()) === 0 && (await first.locator(".sidebar").count()) === 1, "the page didn't start anew for Bob");
    expect((await taskNow(at.tasks[0])).priority === "none", "the change was made");
  });

  check("an invite opened after the session ended keeps nothing of the first user, and survives", async () => {
    const at = await project(["Private to Ana"]);
    const { context, page } = await open("ana@example.com", at);
    await card(page, "Private to Ana").click();
    const works = await failing(page, "**/call/update_task_from");
    await titleOf(page).fill("Ana's unsaved title");
    await endSession(context);
    await page.getByRole("heading", { name: "Sign in again" }).waitFor({ timeout: 12000 });
    works();
    const { token } = await ana("POST", `/workspaces/${second}/invites`, { role: "viewer" });
    await page.evaluate((token) => (window.location.hash = `#/join/${token}`), token);
    await page.getByRole("heading", { name: "Join Second" }).waitFor();
    const account = page.getByRole("radio", { name: "I have an account" });
    if (await account.count()) await account.click();
    if (await page.getByLabel("Email").count()) await signInForm(page, "bob@example.com");
    await page.getByRole("button", { name: /Join as bob/i }).waitFor();
    expect(!page.url().includes(token), "the invite's token stayed in the address");
    await page.getByRole("button", { name: "Not now" }).click();
    await page.locator(".sidebar").waitFor();
    await sleep(500);
    expect((await panel(page).count()) === 0, "Ana's panel is open for Bob");
    expect(!(await page.locator("body").innerText()).includes("Ana's unsaved title"), "Ana's typing shows");
    expect((await taskNow(at.tasks[0])).title === "Private to Ana", "Ana's typing was saved");
  });

  check("a new account made with an invite in a used page starts afresh, in its workspace", async () => {
    const at = await project(["Not for Eve"]);
    const { context, page } = await open("ana@example.com", at);
    await card(page, "Not for Eve").click();
    await endSession(context);
    await page.getByRole("heading", { name: "Sign in again" }).waitFor({ timeout: 12000 });
    const { token } = await ana("POST", `/workspaces/${second}/invites`, { role: "viewer" });
    await page.evaluate((token) => (window.location.hash = `#/join/${token}`), token);
    await page.getByLabel("Your name").fill("Eve");
    await page.getByLabel("Email").fill("eve@example.com");
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Create account and join" }).click();
    await page.locator(".sidebar").waitFor();
    expect((await panel(page).count()) === 0, "Ana's panel is open for Eve");
    expect((await page.locator("body").innerText()).includes("Second"), "the workspace of the invite isn't open");
  });

  check("a mangled invite link says so", async () => {
    const { page } = await open("ana@example.com", null, { page: "/#/join/%", signedIn: false });
    await page.getByRole("heading", { name: "This invite doesn't work" }).waitFor();
  });

  // MARK: Order, and whose changes

  check("two quick label clicks and two quick moves arrive in order", async () => {
    const at = await project(["Ordered"]);
    const [red, blue] = [await ana.call(team, "create_label", { project_id: at.id, name: "Red", color: "red" }), await ana.call(team, "create_label", { project_id: at.id, name: "Blue", color: "blue" })];
    const { page } = await open("ana@example.com", at);
    await card(page, "Ordered").click();
    const labels = await hold(page, "set_task_labels");
    await panel(page).getByRole("button", { name: "Add or remove labels" }).click();
    await page.getByRole("checkbox", { name: "Red" }).click();
    await page.getByRole("checkbox", { name: "Blue" }).click();
    const one = await labels.next();
    await sleep(400);
    expect(labels.seen === 1, "the second change overtook the first");
    await one.pass();
    await (await labels.next()).pass();
    await until(async () => (await taskNow(at.tasks[0])).label_ids.length === 2, "a label was lost");
    expect([red.id, blue.id].every((id) => page && id), "no labels");

    const moves = await hold(page, "move_task");
    const status = panel(page).getByLabel("Status");
    await status.selectOption(at.lane("doing").id);
    await status.selectOption(at.lane("done").id);
    const first = await moves.next();
    await sleep(400);
    expect(moves.seen === 1, "the second move overtook the first");
    await first.pass();
    await (await moves.next()).pass();
    await until(async () => (await taskNow(at.tasks[0])).lane_id === at.lane("done").id, "the item isn't where it was put last");
  });

  check("two failed edits of one field show what the store has, not the first of them", async () => {
    const at = await project(["Undone"]);
    const { page } = await open("ana@example.com", at);
    await card(page, "Undone").click();
    const save = await hold(page, "update_task_from");
    const priority = panel(page).getByLabel("Priority");
    await priority.selectOption("high");
    await priority.selectOption("urgent");
    // Nothing else may be read meanwhile that would put it right.
    await page.route("**/call/tasks", (route) => route.abort());
    await (await save.next()).fail();
    await (await save.next()).fail();
    await until(async () => (await priority.inputValue()) === "none", `it shows ${await priority.inputValue()}`);
  });

  check("the edit sheet keeps a label somebody else added meanwhile", async () => {
    const at = await project(["Sheet"]);
    const [mine, theirs, old] = await Promise.all(["Mine", "Theirs", "Old"].map((name) => ana.call(team, "create_label", { project_id: at.id, name, color: "blue" })));
    await ana.call(team, "set_task_labels", { task_id: at.tasks[0].id, label_ids: [old.id] });
    const { page } = await open("ana@example.com", at);
    await card(page, "Sheet").click();
    await panel(page).getByRole("button", { name: "Expand" }).click();
    const sheet = page.getByRole("dialog", { name: "Edit work item" });
    await sheet.getByRole("button", { name: "Mine" }).click();
    await sheet.getByRole("button", { name: "Old" }).click();
    await bob.call(team, "set_task_labels", { task_id: at.tasks[0].id, label_ids: [old.id, theirs.id] });
    await sheet.getByRole("button", { name: "Save" }).click();
    await sheet.waitFor({ state: "detached" });
    const { label_ids } = await taskNow(at.tasks[0]);
    expect(label_ids.length === 2 && label_ids.includes(mine.id) && label_ids.includes(theirs.id), `labels: ${label_ids.length}, theirs ${label_ids.includes(theirs.id)}, old ${label_ids.includes(old.id)}`);
  });

  // MARK: Actions of several steps

  const fillSheet = async (page, title) => {
    await page.getByRole("button", { name: "New work item", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "New work item" });
    await sheet.getByLabel("Title").fill(title);
    await sheet.locator(".cm-content").click();
    await page.keyboard.type("Its notes");
    return sheet;
  };
  const named = async (at, title) => (await ana.call(at.workspace, "tasks", { project_id: at.id })).filter((task) => task.title === title);

  check("Create after a half-failed Create finishes the same item", async () => {
    const at = await project(["Seed"]);
    const { page } = await open("ana@example.com", at);
    const second = await hold(page, "update_task_from");
    const sheet = await fillSheet(page, "Only once");
    await sheet.getByRole("button", { name: "Create", exact: true }).click();
    await (await second.next()).fail();
    await sheet.getByText("The work item was created, but not everything in it was saved.").waitFor();
    await second.let();
    await sheet.getByRole("button", { name: "Create", exact: true }).click();
    await sheet.waitFor({ state: "detached" });
    const made = await named(at, "Only once");
    expect(made.length === 1, `${made.length} items were made`);
    expect(made[0].notes === "Its notes", "its notes are missing");
  });

  check("a slow Create stays in its workspace when another one opens", async () => {
    const at = await project(["Seed"]);
    const { page } = await open("ana@example.com", at);
    const create = await hold(page, "create_task");
    const calls = [];
    page.on("request", (request) => /call\/(create_task|update_task)/.test(request.url()) && calls.push(request.url()));
    const sheet = await fillSheet(page, "Slow one");
    await sheet.getByRole("button", { name: "Create", exact: true }).click();
    const sent = await create.next();
    await page.keyboard.press("Escape");
    await page.locator(".workspace-menu button").first().click();
    await page.locator(".workspace-menu .menu-item", { hasText: "Second" }).click();
    await sleep(300);
    await sent.pass();
    await until(async () => (await named(at, "Slow one"))[0]?.notes === "Its notes", "the item has no notes");
    expect(calls.every((url) => url.includes(team)), "a step went to the other workspace");
    await until(() => page.evaluate((id) => localStorage.getItem("openboard.workspace") === id, second), "the other workspace didn't open");
  });

  check("Sign out waits for a running save, and stops when it fails", async () => {
    const at = await project(["Signing out"]);
    const { page } = await open("ana@example.com", at);
    const signOut = async () => {
      await page.keyboard.press("Control+Comma");
      const settings = page.getByRole("dialog", { name: "Settings" });
      await settings.waitFor();
      await settings.getByRole("navigation").getByRole("button", { name: "Account" }).click();
      await settings.getByRole("button", { name: "Sign out" }).click();
      return settings;
    };
    await card(page, "Signing out").click();
    const save = await hold(page, "update_task_from");
    await panel(page).getByLabel("Priority").selectOption("high");
    const failing = await save.next();
    const settings = await signOut();
    await sleep(400);
    await failing.fail();
    await settings.getByText(/You are still signed in/).waitFor();
    expect((await ana("GET", "/me")).user.email === "ana@example.com" && (await page.evaluate(() => fetch("/api/v1/me").then((answer) => answer.status))) === 200, "signed out all the same");
    await page.keyboard.press("Escape");
    await panel(page).getByLabel("Priority").selectOption("urgent");
    const slow = await save.next();
    await signOut();
    await sleep(400);
    expect(await page.getByRole("dialog", { name: "Settings" }).isVisible(), "it didn't wait");
    await slow.pass();
    await page.getByRole("heading", { name: "Sign in to OpenBoard" }).waitFor();
    expect((await taskNow(at.tasks[0])).priority === "urgent", "the change was lost");
  });

  // MARK: Focus, contrast, start

  check("dialogs take the focus, keep it after Revoke, and give it back", async () => {
    const at = await project(["Focus"]);
    for (let made = 0; made < 2; made++) await ana("POST", `/workspaces/${team}/invites`, { role: "member" });
    const { page } = await open("ana@example.com", at);
    const inDialog = () => page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
    await page.keyboard.press("Control+Comma");
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("navigation").getByRole("button", { name: "Workspace" }).click();
    await settings.getByRole("button", { name: /^Members and invites/ }).click();
    const members = page.getByRole("dialog", { name: /^Members of/ });
    await members.waitFor();
    await until(inDialog, `the focus is on ${await focused(page)}`);
    const revoke = members.getByRole("button", { name: /^Revoke/ });
    await until(async () => (await revoke.count()) >= 2, "no invites listed");
    const before = await revoke.count();
    for (let left = before; left > 0; left--) {
      await revoke.first().click();
      await until(async () => (await revoke.count()) === left - 1, "the invite stayed");
      await until(inDialog, `after Revoke the focus is on ${await focused(page)}`, 2000);
    }
    await page.keyboard.press("Escape");
    await members.waitFor({ state: "detached" });
    const opener = page.getByRole("button", { name: "New work item", exact: true });
    await opener.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "New work item" }).waitFor();
    await until(inDialog, "the sheet has no focus");
    await page.keyboard.press("Escape");
    await until(async () => (await focused(page)).includes("New work item"), `the focus went to ${await focused(page)}`);
  });

  check("a form keeps the focus when it's refused", async () => {
    const { page } = await open("", null, { signedIn: false });
    await signInForm(page, "ana@example.com", "not the password");
    await page.locator(".error").waitFor();
    await until(async () => (await focused(page)) !== "nothing", "the sign-in form lost it", 2000);
    const at = await project(["Form"]);
    const { page: inside } = await open("ana@example.com", at);
    await inside.keyboard.press("Control+Comma");
    const settings = inside.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("navigation").getByRole("button", { name: "Account" }).click();
    await settings.getByLabel("Current password", { exact: true }).fill("not the password");
    await settings.getByLabel("New password", { exact: true }).fill("another long one");
    await settings.getByRole("button", { name: "Change password" }).click();
    await settings.locator(".error").waitFor();
    await until(async () => (await focused(inside)).includes("Change password"), "the password form lost it", 2000);
  });

  check("errors and prominent buttons have a contrast of 4.5:1 or more, in every accent", async () => {
    const at = await project(["Contrast"]);
    const { page } = await open("ana@example.com", at);
    const found = await page.evaluate(() => {
      const accents = [["#4f5bd5", "#8b93f5"], ["#0b7ad8", "#5eb1ff"], ["#0f8f80", "#3fd0bd"], ["#2b8a57", "#5bd394"], ["#d35a0c", "#ff9a56"], ["#c43a91", "#f17cc6"], ["#7d43b5", "#b88ae6"], ["#d23b40", "#ff7a7e"]];
      const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
      /** What the colors come to, painted over each other. */
      const painted = (colors) => {
        for (const color of colors) {
          canvas.fillStyle = color;
          canvas.fillRect(0, 0, 1, 1);
        }
        return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
      };
      const light = (rgb) => rgb.map((value) => value / 255).map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
      const ratio = (a, b) => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05);
      const root = document.documentElement;
      const low = [];
      let least = 99;
      for (const theme of ["light", "dark"])
        for (const [index, [lightAccent, darkAccent]] of accents.entries()) {
          root.dataset.theme = theme;
          root.style.setProperty("--accent-light", lightAccent);
          root.style.setProperty("--accent-dark", darkAccent);
          for (const [tag, name] of [["div", "error"], ["button", "button prominent"]])
            for (const behind of ["--bg", "--surface", "--surface-2"]) {
              const box = document.createElement("div");
              box.style.background = `var(${behind})`;
              const sample = Object.assign(document.createElement(tag), { className: name, textContent: "Sample" });
              sample.style.transition = "none";
              box.append(sample);
              document.body.append(box);
              const under = [getComputedStyle(box).backgroundColor, getComputedStyle(sample).backgroundColor];
              const value = ratio(painted(under), painted([...under, getComputedStyle(sample).color]));
              least = Math.min(least, value);
              if (value < 4.5) low.push(`${theme} ${name} ${index} on ${behind}: ${value.toFixed(2)}`);
              box.remove();
            }
        }
      return { low, least };
    });
    expect(found.low.length === 0, found.low.join("; "));
  });

  check("a start whose second question fails says that the server can't be reached", async () => {
    const at = await project(["Start"]);
    const { context, page } = await open("ana@example.com", null);
    await page.close();
    const fresh = await context.newPage();
    let asked = 0;
    let failing = true;
    await fresh.route("**/api/v1/me", (route) => (failing && ++asked > 1 ? route.abort() : route.continue()));
    await fresh.goto(base);
    await fresh.getByRole("heading", { name: "Can't reach the server" }).waitFor();
    expect((await fresh.getByText("Can't open your data").count()) === 0, "the desktop's screen shows");
    failing = false;
    await fresh.getByRole("button", { name: "Try again" }).click();
    await fresh.locator(".sidebar").waitFor();
    expect(at.id, "no project");
  });
}

// However this ends, the server ends with it.
process.on("exit", () => server.running?.kill("SIGKILL"));

try {
  await server.start();
  ana = client();
  bob = client();
  team = (await ana("POST", "/setup", { code: "setup-code", email: "ana@example.com", name: "Ana", password: PASSWORD, workspace: "Team" })).workspaces[0].id;
  second = (await ana("POST", "/workspaces", { name: "Second" })).id;
  const { token } = await ana("POST", `/workspaces/${team}/invites`, { role: "member" });
  await bob("POST", "/invites/join", { token, email: "bob@example.com", name: "Bob", handle: "bob", password: PASSWORD });
  browser = await startBrowser();
  addChecks();
  if (queue.length === 0) throw new Error("no check has that name");
  total = queue.length;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await run(next);
  }));
} catch (error) {
  failures++;
  console.log(`FAIL ${error.message.split("\n")[0]}`);
} finally {
  await browser?.close().catch(() => {});
  await server.stop();
  // What a failed check left stays to be looked at.
  rmSync(join(out, "data"), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  if (failures === 0) rmSync(out, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed. See ${out}` : `All ${total} checks passed.`);
process.exit(failures ? 1 : 0);
