import { create } from "zustand";
import { Label, Module, Pin, Project, Task } from "./backend/types";
import { backend, DRAFT_ID, State, useModel } from "./model";
import { IS_MAC } from "./platform";

// Slides the sidebar from one project's page to the next, as the Mac app's `SpacePager`. A sideways
// swipe (or a sideways wheel) over the sidebar drags the pages and the theme colors along; past the
// last project comes a "+" page, which opens the New Project form. The mouse's back and forward
// buttons over the sidebar step through the projects. Anything else that opens another project (a
// row, a dot, a key, the menu) plays the same slide, because the pager follows the model.
//
// The model switches as soon as a slide starts; the pages keep their own `anchor` until it ends. The
// offset is written straight to the elements and animated by CSS, so nothing redraws while the pages
// move.

/** Home's page: no sections, before the first project. */
export const HOME_ID = "home";

/** What a project's sidebar page shows. */
export interface PageData {
  pins: Pin[];
  tasks: Task[];
  modules: Module[];
  labels: Label[];
}

interface Pager {
  /** The page at the offset while a swipe or slide is under way; null when the model's page rests there. */
  anchor: string | null;
  /** The page coming in beside it, on `side`: 1 right, -1 left. */
  neighbor: string | null;
  side: 1 | -1;
  /** The page whose light or dark look the sidebar takes: the neighbor once it's more than halfway in. */
  leading: string | null;
  /** Pages of projects that aren't the open one, as last read. */
  pages: Record<string, PageData>;
  /** The New Project form while it slides away. */
  leavingDraft: Project | null;
}

const AT_REST = { anchor: null, neighbor: null, leading: null, leavingDraft: null };
export const usePager = create<Pager>(() => ({ ...AT_REST, side: 1, pages: {} }));

/** The page the model asks for; null before a workspace has any. */
export const pageOf = (state: State): string | null => (state.projectDraft ? DRAFT_ID : state.home ? HOME_ID : state.projectId);

/** A page's project; none for Home and the "+" page. */
export const projectOfPage = (id: string | null, state: State, leavingDraft: Project | null): Project | undefined =>
  id === DRAFT_ID ? (state.projectDraft ?? leavingDraft ?? undefined) : state.projects.find((project) => project.id === id);

/** The model's sections belong to `id`: after a switch they are the last project's until it's read. */
export const isLoaded = (state: State, id: string) => state.projectId === id && state.lanes[0]?.project_id === id;

const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// MARK: The moving elements

const SLIDE_MS = 260;
const elements: { strip: HTMLElement | null; track: HTMLElement | null } = { strip: null, track: null };
/** The next theme's layers over the window and the page, which fade in with the slide. */
const blends = new Set<HTMLElement>();
let offset = 0;
let width = 240;
/** When the running slide ends, for a blend layer that joins it late. */
let ends = 0;

const motion = (property: string, ms: number) => (ms > 0 ? `${property} ${ms}ms cubic-bezier(0.3, 0.55, 0.25, 1)` : "none");

function paint(ms: number) {
  const { anchor, neighbor } = usePager.getState();
  // The New Project form covers the whole middle of the sidebar, so the project list moves with it.
  const whole = [anchor ?? pageOf(useModel.getState()), neighbor].includes(DRAFT_ID);
  for (const name of ["strip", "track"] as const) {
    const element = elements[name];
    if (!element) continue;
    const moves = (name === "track") === whole;
    element.style.transition = moves ? motion("transform", ms) : "none";
    element.style.transform = moves && offset !== 0 ? `translateX(${offset}px)` : "";
  }
  for (const blend of blends) paintBlend(blend, ms);
}

function paintBlend(element: HTMLElement, ms: number) {
  element.style.transition = motion("opacity", ms);
  element.style.opacity = String(Math.min(1, Math.abs(offset) / width));
}

export const stripRef = (element: HTMLElement | null) => void (elements.strip = element);
export const trackRef = (element: HTMLElement | null) => void (elements.track = element);
export const blendRef = (element: HTMLElement | null) => {
  if (!element) return;
  blends.add(element);
  const left = ends - performance.now();
  if (left > 0) {
    // Joins the slide that brought it: from nothing to where the slide ends.
    element.style.opacity = "0";
    element.getBoundingClientRect();
  }
  paintBlend(element, Math.max(0, left));
  return () => void blends.delete(element);
};

// MARK: Slides

/** Where the running slide ends. */
let pending: string | null = null;
let timer = 0;

/** Ends what is under way, with the pages at rest on the model's. */
function land() {
  window.clearTimeout(timer);
  pending = null;
  offset = 0;
  ends = 0;
  const { anchor, neighbor, leading, leavingDraft } = usePager.getState();
  if (anchor || neighbor || leading || leavingDraft) usePager.setState(AT_REST);
  paint(0);
}

/** Brings `target` in on `side` from wherever the pages are now. */
function slide(from: string, target: string, side: 1 | -1, ms: number, leavingDraft: Project | null = null) {
  window.clearTimeout(timer);
  pending = target;
  load(target);
  usePager.setState({ anchor: from, neighbor: target, side, leading: target, leavingDraft });
  offset = -side * width;
  ends = performance.now() + ms;
  paint(ms);
  timer = window.setTimeout(land, ms + 20);
}

function snapBack() {
  const ms = still() ? 0 : 200 + 120 * Math.min(1, Math.abs(offset) / width);
  offset = 0;
  usePager.setState({ leading: null });
  paint(ms);
  window.clearTimeout(timer);
  timer = window.setTimeout(land, ms + 20);
}

const measure = () => {
  width = elements.strip?.clientWidth || width;
  return Boolean(elements.strip?.clientWidth);
};

/** Reads the sections of a project that isn't the open one, for its page to show while it comes in. */
async function load(id: string) {
  const model = useModel.getState();
  if (!model.projects.some((project) => project.id === id) || isLoaded(model, id)) return;
  try {
    const [pins, modules, labels] = await Promise.all([backend.pins(id), backend.modules(id), backend.labels(id)]);
    // Work items only name the pinned ones.
    const tasks = pins.some((pin) => pin.kind === "task") ? await backend.tasks(id) : [];
    const inOrder = <T extends { sort_order: number }>(list: T[]) => [...list].sort((a, b) => a.sort_order - b.sort_order);
    keep(id, { pins: inOrder(pins), tasks, modules: inOrder(modules), labels: inOrder(labels) });
  } catch {
    // The page comes in empty; opening the project shows what went wrong.
  }
}

const keep = (id: string, page: PageData) => usePager.setState({ pages: { ...usePager.getState().pages, [id]: page } });

useModel.subscribe((state, before) => {
  const from = pageOf(before);
  const target = pageOf(state);
  if (from === target) return;
  if (before.projectId && isLoaded(before, before.projectId)) keep(before.projectId, { pins: before.pins, tasks: before.tasks, modules: before.modules, labels: before.labels });
  // A swipe that was let go: its slide already runs.
  if (pending === target) return;
  land();
  gesture.phase = gesture.phase === "idle" ? "idle" : "done";
  const order = [HOME_ID, ...state.projects.map((project) => project.id), DRAFT_ID];
  if (!from || !target || !order.includes(from) || !order.includes(target) || still() || !measure()) return;
  slide(from, target, order.indexOf(target) > order.indexOf(from) ? 1 : -1, SLIDE_MS, before.projectDraft);
});

/** The page `step` places from the model's: a project, or the "+" page past the last one. */
function adjacent(step: 1 | -1, allowsNew: boolean): string | null {
  const state = useModel.getState();
  const pages = [...state.projects.map((project) => project.id), ...((allowsNew && state.may("arrangeProjects")) || state.projectDraft ? [DRAFT_ID] : [])];
  const page = pageOf(state);
  // Home is before the first project, and nothing is before that.
  return pages[(page && page !== HOME_ID ? pages.indexOf(page) : -1) + step] ?? null;
}

function open(id: string) {
  const model = useModel.getState();
  if (id === DRAFT_ID) model.newProject();
  else void model.openProject(id);
}

// MARK: Swipes

/**
 * A web page sees a swipe as wheel events and never hears that the fingers left. So a swipe is let go
 * when the events stop, or when they fade the way the system's own momentum does; the rest of the
 * momentum is then swallowed.
 */
const QUIET_MS = 110;
const gesture = { phase: "idle" as "idle" | "undecided" | "horizontal" | "vertical" | "done", x: 0, y: 0, velocity: 0, last: 0, peak: 0, falling: 0, quiet: 0 };

/** One to one for the first part of the way, then the page gives way; tops out near two thirds. */
function resisted(distance: number) {
  const free = width * 0.45;
  const capped = Math.min(distance, width);
  return capped <= free ? capped : free + (capped - free) * 0.4;
}

/** Past the first or last page. */
function rubberBand(distance: number) {
  const limit = width * 0.12;
  return limit * (1 - 1 / ((distance / limit) * 0.55 + 1));
}

function drag() {
  const side = gesture.x < 0 ? 1 : -1;
  const neighbor = gesture.x === 0 ? null : adjacent(side, true);
  const distance = Math.abs(gesture.x);
  offset = -side * (neighbor ? resisted(distance) : rubberBand(distance));
  const leading = neighbor && Math.abs(offset) > width / 2 ? neighbor : null;
  const now = usePager.getState();
  if (now.neighbor !== neighbor || now.side !== side || now.leading !== leading) usePager.setState({ neighbor, side, leading });
  if (neighbor && neighbor !== now.neighbor) load(neighbor);
  // A short trail, so a fast swipe's large steps read as motion.
  paint(still() ? 0 : 80);
}

function letGo(flick: number) {
  gesture.phase = "done";
  const { neighbor, side } = usePager.getState();
  const flicked = Math.abs(gesture.velocity) > flick && gesture.velocity < 0 === offset < 0;
  const from = pageOf(useModel.getState());
  if (!neighbor || !from || !(Math.abs(offset) > width * 0.3 || flicked)) return snapBack();
  const left = 1 - Math.abs(offset) / width;
  slide(from, neighbor, side, still() ? 0 : 200 + 120 * left);
  open(neighbor);
}

function onWheel(event: WheelEvent) {
  // Ctrl and the wheel zoom.
  if (event.ctrlKey) return;
  window.clearTimeout(gesture.quiet);
  gesture.quiet = window.setTimeout(() => {
    if (gesture.phase === "horizontal") letGo(12);
    gesture.phase = "idle";
  }, QUIET_MS);
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? width : 1;
  // The way the fingers move, also with the Mac's natural scrolling turned off.
  const inverted = IS_MAC && (event as { webkitDirectionInvertedFromDevice?: boolean }).webkitDirectionInvertedFromDevice === false;
  const dx = event.deltaX * unit * (inverted ? 1 : -1);

  if (gesture.phase === "idle") {
    Object.assign(gesture, { phase: useModel.getState().settings.swipeProjects ? "undecided" : "vertical", x: 0, y: 0, velocity: 0, last: 0, peak: 0, falling: 0 });
  }
  if (gesture.phase === "vertical") return;
  if (gesture.phase === "undecided") {
    gesture.x += dx;
    gesture.y += event.deltaY * unit;
    if (Math.abs(gesture.x) + Math.abs(gesture.y) < 6) return;
    if (Math.abs(gesture.x) <= Math.abs(gesture.y) * 1.5) {
      gesture.phase = "vertical";
      return;
    }
    gesture.phase = "horizontal";
    // Lands a slide still under way, so a new swipe starts from a page at rest.
    land();
    measure();
  } else if (gesture.phase === "horizontal") {
    gesture.x += dx;
  }
  event.preventDefault();
  if (gesture.phase !== "horizontal") return;
  const speed = Math.abs(dx);
  gesture.velocity = gesture.velocity * 0.5 + dx * 0.5;
  gesture.peak = Math.max(gesture.peak, speed);
  gesture.falling = speed < gesture.last ? gesture.falling + 1 : 0;
  gesture.last = speed;
  drag();
  if (gesture.falling >= 4 && speed < gesture.peak * 0.6) letGo(4);
}

/** Buttons 3 and 4 are the mouse's back and forward: one project a press, not past either end. */
function onMouseButton(event: MouseEvent) {
  if (event.button !== 3 && event.button !== 4) return;
  // The web view would go back in its own history when the button comes up.
  event.preventDefault();
  if (event.type !== "mousedown" || !useModel.getState().settings.swipeProjects) return;
  const target = adjacent(event.button === 3 ? -1 : 1, false);
  if (target) open(target);
}

/** Listens for swipes and the back and forward buttons over the sidebar. Returns a cleanup. */
export function connectPager(sidebar: HTMLElement): () => void {
  sidebar.addEventListener("wheel", onWheel, { passive: false });
  sidebar.addEventListener("mousedown", onMouseButton);
  sidebar.addEventListener("mouseup", onMouseButton);
  return () => {
    sidebar.removeEventListener("wheel", onWheel);
    sidebar.removeEventListener("mousedown", onMouseButton);
    sidebar.removeEventListener("mouseup", onMouseButton);
    window.clearTimeout(gesture.quiet);
    gesture.phase = "idle";
    land();
  };
}
