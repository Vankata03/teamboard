// App settings, kept on this computer (the web view's storage): how the app looks and asks.
// Data settings live in the store; these never sync.

export type Appearance = "system" | "light" | "dark";
/** Where the open project's theme tints the window. */
export type ThemeTint = "window" | "sidebar" | "off";

/** See-through surfaces that let the project's theme show, or opaque ones. */
export type SurfaceStyle = "glass" | "solid";

/** Where Open Commit shows a commit. GitNav runs on macOS only, so only there it's offered. */
export type CommitDestination = "openboard" | "github" | "gitnav";

/** In full screen the page frame stays, or the page fills the screen. */
export type FullScreenFrame = "keep" | "hide";
/** The page frame's limits, in pixels, as in the Mac app. */
export const FRAME_WIDTHS = { min: 2, max: 16 };
export const PAGE_CORNERS = { min: 0, max: 20 };

export interface Settings {
  appearance: Appearance;
  /** A color token; the default is the app's indigo. */
  accent: string;
  /** Ask before deleting a work item for good (archived items always ask). */
  confirmDelete: boolean;
  /** What the window shows when the app starts: Home, or the project open last. */
  openAt: "home" | "last";
  /** Back up the open workspace once a day while the app runs. */
  automaticBackups: boolean;
  /** Where the project theme tints: sidebar and window, the sidebar only, or nowhere. */
  themeTint: ThemeTint;
  /** Buttons, menus, dialogs and panels everywhere. */
  interfaceStyle: SurfaceStyle;
  /** The board's cards, whatever the rest of the app wears. */
  cardStyle: SurfaceStyle;
  commitDestination: CommitDestination;
  /** The task panel shows when a commit was made. */
  showCommitDate: boolean;
  /** Where a new work item lands in its lane. */
  newTaskPosition: "top" | "bottom";
  /** The page sits on a rounded card with the project's theme around it. */
  pageFrame: boolean;
  pageFrameWidth: number;
  pageCorners: number;
  pageFrameInFullScreen: FullScreenFrame;
  /** The hidden sidebar slides in while the pointer is at the window's left edge. */
  sidebarPeeks: boolean;
  /** A sideways swipe, or the mouse's back and forward buttons, over the sidebar switch projects. */
  swipeProjects: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  appearance: "system",
  accent: "indigo",
  confirmDelete: true,
  openAt: "last",
  automaticBackups: true,
  themeTint: "window",
  interfaceStyle: "glass",
  cardStyle: "glass",
  commitDestination: "openboard",
  showCommitDate: true,
  newTaskPosition: "bottom",
  pageFrame: true,
  pageFrameWidth: 8,
  pageCorners: 12,
  pageFrameInFullScreen: "keep",
  sidebarPeeks: true,
  swipeProjects: true,
};

export const ACCENTS: { token: string; light: string; dark: string }[] = [
  { token: "indigo", light: "#4f5bd5", dark: "#8b93f5" },
  { token: "blue", light: "#0b7ad8", dark: "#5eb1ff" },
  { token: "teal", light: "#0f8f80", dark: "#3fd0bd" },
  { token: "green", light: "#2b8a57", dark: "#5bd394" },
  { token: "orange", light: "#d35a0c", dark: "#ff9a56" },
  { token: "pink", light: "#c43a91", dark: "#f17cc6" },
  { token: "purple", light: "#7d43b5", dark: "#b88ae6" },
  { token: "red", light: "#d23b40", dark: "#ff7a7e" },
];

export function loadSettings(): Settings {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem("openboard.settings") ?? "{}") };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: Settings) {
  try {
    localStorage.setItem("openboard.settings", JSON.stringify(settings));
  } catch {
    // A setting that isn't kept is no reason to fail.
  }
}

/** The system's Reduce transparency setting. Web views that don't know the query never match it. */
export const reducedTransparency = window.matchMedia("(prefers-reduced-transparency: reduce)");

/**
 * Puts the look on the page: `data-theme`, the accent variables, and `data-interface` and
 * `data-cards` (`glass` or `solid`). With Reduce transparency on, everything is solid.
 */
export function applySettings(settings: Settings) {
  const root = document.documentElement;
  if (settings.appearance === "system") delete root.dataset.theme;
  else root.dataset.theme = settings.appearance;
  const accent = ACCENTS.find((each) => each.token === settings.accent) ?? ACCENTS[0];
  root.style.setProperty("--accent-light", accent.light);
  root.style.setProperty("--accent-dark", accent.dark);
  root.dataset.interface = reducedTransparency.matches ? "solid" : settings.interfaceStyle;
  root.dataset.cards = reducedTransparency.matches ? "solid" : settings.cardStyle;
}
