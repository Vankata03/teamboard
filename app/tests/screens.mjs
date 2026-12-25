// What both end-to-end runs (`e2e.mjs`, `web.mjs`) save of a screen. Screenshots are small JPEGs at CSS
// pixel size. Each screen also gets a text summary (`<name>.txt`, all of them in `screens.txt`): read
// that first, and open an image only when the layout itself is in question.

import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const image = { type: "jpeg", quality: 60, scale: "css" };

/** Visible headings, controls and labels, plus element counts. Runs in the page. */
function describePage() {
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const texts = (query) => {
    const all = [
      ...new Set(
        [...document.querySelectorAll(query)]
          .filter(visible)
          .map((el) => (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 60))
          .filter(Boolean),
      ),
    ];
    return all.length > 40 ? [...all.slice(0, 40), `... ${all.length - 40} more`] : all;
  };
  const count = (query) => [...document.querySelectorAll(query)].filter(visible).length;
  return {
    headings: texts("h1, h2, h3, h4, [role=heading]"),
    controls: texts("button, a[href], [role=button], [role=tab], [role=menuitem], [role=menuitemradio], select"),
    labels: texts("label, .lane-name, .property"),
    counts: {
      cards: count(".card"),
      lanes: count(".lane"),
      listRows: count(".list-row"),
      sidebarRows: count(".sidebar-row"),
      dialogs: count("[role=dialog], dialog[open]"),
    },
  };
}

/** Saves screens into `out`. `takeProblems` answers the console errors since it was last asked. */
export function screens(out, takeProblems) {
  /** Writes the text summary of what `page` shows as `<name>.txt` and appends it to `screens.txt`. */
  async function summarize(page, name) {
    const summary = { screen: name, ...(await page.evaluate(describePage)), problems: takeProblems() };
    const text = JSON.stringify(summary, null, 2);
    writeFileSync(join(out, `${name}.txt`), text);
    appendFileSync(join(out, "screens.txt"), `${text}\n`);
  }

  /** The summary, and a screenshot in light and in dark. */
  async function shoot(page, name) {
    await summarize(page, name);
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await sleep(150);
      await page.screenshot({ path: join(out, `${name}-${scheme}.jpg`), ...image });
    }
    await page.emulateMedia({ colorScheme: null });
  }

  /** What a failed check saw: `failed-<check>.jpg` and `.txt`. */
  async function shootFailure(page, check) {
    const name = `failed-${check.replace(/[^a-z0-9]+/gi, "-")}`;
    await page.screenshot({ path: join(out, `${name}.jpg`), ...image }).catch(() => {});
    await summarize(page, name).catch(() => {});
  }
  return { shoot, shootFailure };
}
