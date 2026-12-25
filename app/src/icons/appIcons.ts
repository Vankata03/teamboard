// The app icons Settings › Icon offers. The shell draws the picked one (`src-tauri/src/icon.rs`)
// from the same files these thumbnails show.
import bundled from "../../src-tauri/icons/icon.svg";

export type AppIconLook = "light" | "dark";

/** What the app ships with; the others come in two looks. */
export const DEFAULT_APP_ICON = "default";

export const APP_ICON_STYLES = [
  { style: "default", title: "OpenBoard" },
  { style: "columns", title: "Columns" },
  { style: "roadmap", title: "Roadmap" },
  { style: "checkmark", title: "Check" },
  { style: "stack", title: "Stack" },
  { style: "cycle", title: "Cycle" },
  { style: "forward", title: "Forward" },
  { style: "modules", title: "Modules" },
  { style: "progress", title: "Progress" },
  { style: "checklist", title: "Checklist" },
  { style: "focus", title: "Focus" },
];

const files = import.meta.glob<string>("../../src-tauri/icons/styles/*.png", { eager: true, query: "?url", import: "default" });

/** The id the shell knows an icon by: `default`, or `columns-dark`. */
export const appIconId = (style: string, look: AppIconLook) => (style === DEFAULT_APP_ICON ? DEFAULT_APP_ICON : `${style}-${look}`);

export const appIconImage = (id: string) => (id === DEFAULT_APP_ICON ? bundled : files[`../../src-tauri/icons/styles/${id}.png`]);
