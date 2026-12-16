// A project's window theme, as the Mac app draws it (`SpaceTheme.swift`): a gradient of up to three
// colors, an Auto, Light, or Dark sidebar, how strongly it tints, and grain. The theme lives on the
// project in the store (`theme_colors`, `theme_mode`, `theme_intensity`, `theme_grain`), so a theme
// set in the Mac or Linux app shows here and the other way round.

import { CSSProperties, useEffect, useState } from "react";
import { create } from "zustand";
import { Project, ThemeMode } from "./backend/types";
import { Settings, ThemeTint } from "./settings";

/** A color as hue, saturation and brightness, each 0 to 1; stored as `#RRGGBB`. */
export interface HSB {
  hue: number;
  saturation: number;
  brightness: number;
}

const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));

export function hexToRgb(hex: string): [number, number, number] | null {
  const digits = hex.startsWith("#") ? hex.slice(1) : hex;
  if (!/^[0-9a-f]{6}$/i.test(digits)) return null;
  const value = parseInt(digits, 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

export function hexToHsb(hex: string): HSB | null {
  const rgb = hexToRgb(hex);
  if (!rgb) return null;
  const [r, g, b] = rgb.map((each) => each / 255);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let hue = 0;
  if (delta > 0) {
    if (max === r) hue = ((g - b) / delta + 6) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
  }
  return { hue: hue / 6, saturation: max === 0 ? 0 : delta / max, brightness: max };
}

export function hsbToHex({ hue, saturation, brightness }: HSB): string {
  const h = (((hue % 1) + 1) % 1) * 6;
  const s = clamp(saturation);
  const v = clamp(brightness);
  const f = (n: number) => {
    const k = (n + h) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  const byte = (x: number) => Math.round(clamp(x) * 255).toString(16).padStart(2, "0").toUpperCase();
  return `#${byte(f(5))}${byte(f(3))}${byte(f(1))}`;
}

/** The project color tokens as the app draws them (`.color-*` in styles.css). */
const PROJECT_COLORS: Record<string, string> = {
  red: "#E5484D",
  orange: "#F76B15",
  yellow: "#E0A20B",
  green: "#30A46C",
  mint: "#3DD6B5",
  teal: "#12A594",
  cyan: "#05A2C2",
  blue: "#0090FF",
  indigo: "#3E63DD",
  purple: "#8E4EC6",
  pink: "#D6409F",
  brown: "#AD7F58",
  gray: "#8B8D98",
  graphite: "#8B8D98",
};

/** The theme colors, or the project color when none are set (as on the Mac). */
export function themeColors(project: Project): string[] {
  const colors = (project.theme_colors ?? []).filter((hex) => hexToRgb(hex));
  return colors.length ? colors : [PROJECT_COLORS[project.color] ?? PROJECT_COLORS.indigo];
}

export interface Theme {
  /** Always three stops, so one, two, or three colors draw the same way. */
  stops: [string, string, string];
  mode: ThemeMode;
  /** 0 to 1. */
  intensity: number;
  /** 0 to 1. */
  grain: number;
}

function mix(a: string, b: string): string {
  const [x, y] = [hexToRgb(a)!, hexToRgb(b)!];
  return "#" + x.map((each, i) => Math.round((each + y[i]) / 2).toString(16).padStart(2, "0")).join("");
}

export function themeOf(project: Project): Theme {
  const colors = themeColors(project);
  const stops: [string, string, string] =
    colors.length === 1 ? [colors[0], colors[0], colors[0]] : colors.length === 2 ? [colors[0], mix(colors[0], colors[1]), colors[1]] : [colors[0], colors[1], colors[2]];
  const mode = project.theme_mode === "light" || project.theme_mode === "dark" ? project.theme_mode : "auto";
  return {
    stops,
    mode,
    intensity: clamp((project.theme_intensity ?? 50) / 100),
    grain: clamp((project.theme_grain ?? 0) / 100),
  };
}

const rgba = (hex: string, alpha: number) => {
  const [r, g, b] = hexToRgb(hex)!;
  return `rgba(${r}, ${g}, ${b}, ${Math.round(clamp(alpha) * 1000) / 1000})`;
};

const grainTiles = new Map<string, string>();

/**
 * A 128-pixel tile of fixed noise, shown at 64 CSS pixels. Seeded like the Mac app's, so screenshots
 * stay the same between runs. Light themes darken (the Mac multiplies), dark ones lighten.
 */
function grainTile(opacity: number, dark: boolean): string {
  const key = `${dark}-${Math.round(opacity * 500)}`;
  const cached = grainTiles.get(key);
  if (cached) return cached;
  const side = 128;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = side;
  const context = canvas.getContext("2d");
  if (!context) return "";
  const image = context.createImageData(side, side);
  let state = 0x9e3779b97f4a7c15n;
  for (let index = 0; index < side * side; index++) {
    state = (state * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
    const noise = Number(state >> 56n) / 255;
    const tone = dark ? 255 : 0;
    image.data.set([tone, tone, tone, Math.round(255 * opacity * (dark ? noise : 1 - noise))], index * 4);
  }
  context.putImageData(image, 0, 0);
  const url = `url("${canvas.toDataURL()}")`;
  grainTiles.set(key, url);
  return url;
}

/** The light and dark backgrounds of the app (`--bg` in styles.css), under a Light or Dark theme. */
const SCHEME_BG = { light: "#f4f4f6", dark: "#16161a" };
/** The opaque base of a Light or Dark theme (the Mac's white 0.965 and 0.13). */
const BASE = { light: "#F6F6F6", dark: "#212121" };

/**
 * The background of the window (sidebar and the frame round the page): a base that grows solid with
 * the intensity, the gradient over it, and grain. `dark` is the look the sidebar ends up in.
 */
export function windowBackground(theme: Theme, dark: boolean): string {
  // No intensity is no tint: there is no desktop to show through here, as there is on the Mac. A
  // Light or Dark sidebar keeps that look's background, so its text stays readable.
  if (theme.intensity === 0) return theme.mode === "auto" ? "" : SCHEME_BG[theme.mode];
  const strength = (0.25 + 0.55 * theme.intensity) * (dark ? 0.8 : 1);
  const base = BASE[dark ? "dark" : "light"];
  const layers = [
    `linear-gradient(to bottom right, ${theme.stops.map((stop) => rgba(stop, strength)).join(", ")})`,
    `linear-gradient(${rgba(base, 0.92 * theme.intensity)}, ${rgba(base, 0.92 * theme.intensity)})`,
  ];
  if (theme.grain > 0) layers.unshift(`${grainTile(theme.grain * (dark ? 0.08 : 0.14), dark)} 0 0 / 64px 64px`);
  return `${layers.join(", ")}, ${theme.mode === "auto" ? "var(--bg)" : SCHEME_BG[theme.mode]}`;
}

/** The lighter wash over the page card, in the app's own light or dark look. */
export function washBackground(theme: Theme, dark: boolean): string {
  const strength = theme.intensity * (dark ? 0.55 : 0.7) * 0.22;
  if (strength === 0) return "";
  const layers = [`linear-gradient(to bottom right, ${theme.stops.map((stop) => rgba(stop, strength)).join(", ")})`];
  if (theme.grain > 0) layers.unshift(`${grainTile(theme.grain * (dark ? 0.08 : 0.14) * 0.5, dark)} 0 0 / 64px 64px`);
  return `${layers.join(", ")}, var(--surface)`;
}

/** Edits the theme editor shows before they are saved; the window draws these instead. */
export const useThemePreview = create<{ project: Project | null }>(() => ({ project: null }));

/** Whether the app itself looks dark: its appearance setting, or the system's. */
export function useAppDark(appearance: Settings["appearance"]): boolean {
  const query = "(prefers-color-scheme: dark)";
  const [systemDark, setSystemDark] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const changed = () => setSystemDark(media.matches);
    media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, []);
  return appearance === "dark" || (appearance === "system" && systemDark);
}

export interface WindowTint {
  window?: CSSProperties;
  page?: CSSProperties;
  /** `scheme-light` or `scheme-dark` for the sidebar of a Light or Dark theme. */
  sidebarClass: string;
}

/**
 * How the open project's theme tints the window, by the Project theme setting: sidebar and window
 * (the page gets a light wash), sidebar only (the sidebar and the frame), or off. Home has no theme.
 */
export function useWindowTint(project: Project | undefined, tint: ThemeTint, appearance: Settings["appearance"]): WindowTint {
  const appDark = useAppDark(appearance);
  const preview = useThemePreview((state) => state.project);
  if (!project || tint === "off") return { sidebarClass: "" };
  const theme = themeOf(preview?.id === project.id ? preview : project);
  const sidebarDark = theme.mode === "auto" ? appDark : theme.mode === "dark";
  const window = windowBackground(theme, sidebarDark);
  const page = tint === "window" ? washBackground(theme, appDark) : "";
  return {
    window: window ? { background: window } : undefined,
    page: page ? { background: page } : undefined,
    sidebarClass: theme.mode === "auto" ? "" : ` scheme-${theme.mode}`,
  };
}
