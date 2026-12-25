import { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Project, ThemeMode } from "../backend/types";
import { backend, DRAFT_ID, useModel } from "../model";
import { HSB, hexToHsb, hsbToHex, themeColors, useThemePreview } from "../theme";

// The Arc-style theme editor of the Mac app (`ThemeEditor.swift`), in a panel beside the sidebar.
// Nothing dims: every change shows on the sidebar and window at once, and closing the panel (Escape,
// a click outside) saves.
//
// - Top: Auto, Light, or Dark sidebar.
// - Field: drag up to three color handles. The angle around the center picks the hue, the distance
//   from it the saturation. The big handle turns the whole set; the small ones move alone.
//   Plus adds a matching color, minus removes the selected one.
// - Swatches: vivid, pastel, and neutral pages. A swatch recolors every handle and keeps their
//   spacing. The empty ring (neutral page) turns the tint off.
// - Wave slider: how strongly the theme tints. Dial: grain.
// - The panel itself turns light or dark with the chosen mode.

const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
const wrap = (value: number) => ((value % 1) + 1) % 1;

interface Draft {
  handles: HSB[];
  /** The colors were edited; until then a project without theme colors keeps none. */
  colorsEdited: boolean;
  mode: ThemeMode;
  intensity: number;
  grain: number;
}

function draftOf(project: Project): Draft {
  return {
    handles: themeColors(project).map((hex) => hexToHsb(hex)!),
    colorsEdited: false,
    mode: project.theme_mode ?? "auto",
    intensity: project.theme_intensity ?? 50,
    grain: project.theme_grain ?? 0,
  };
}

function themed(project: Project, draft: Draft): Project {
  return {
    ...project,
    theme_colors: draft.colorsEdited ? draft.handles.map(hsbToHex) : project.theme_colors ?? [],
    theme_mode: draft.mode,
    theme_intensity: Math.round(draft.intensity),
    theme_grain: Math.round(draft.grain),
  };
}

const sameTheme = (a: Project, b: Project) =>
  (a.theme_colors ?? []).join() === (b.theme_colors ?? []).join() &&
  (a.theme_mode ?? "auto") === (b.theme_mode ?? "auto") &&
  (a.theme_intensity ?? 50) === (b.theme_intensity ?? 50) &&
  (a.theme_grain ?? 0) === (b.theme_grain ?? 0);

/** Saves the previewed theme onto the newest copy of the project, then drops the preview. */
async function saveTheme(original: Project, edited: Project) {
  if (sameTheme(original, edited)) {
    useThemePreview.setState({ project: null });
    return;
  }
  if (edited.id === DRAFT_ID) {
    // Nothing in the store yet: the New Project form keeps the theme until Create.
    useModel.getState().editProjectDraft({ theme_colors: edited.theme_colors, theme_mode: edited.theme_mode, theme_intensity: edited.theme_intensity, theme_grain: edited.theme_grain });
    useThemePreview.setState({ project: null });
    return;
  }
  const latest = useModel.getState().projects.find((each) => each.id === edited.id) ?? original;
  try {
    await backend.updateProject({ ...latest, theme_colors: edited.theme_colors, theme_mode: edited.theme_mode, theme_intensity: edited.theme_intensity, theme_grain: edited.theme_grain });
    await useModel.getState().reload();
  } catch (failure) {
    useModel.setState({ error: failure instanceof Error ? failure.message : String(failure) });
    useModel.getState().noteRefusal(failure, edited.id);
  }
  useThemePreview.setState({ project: null });
}

/** The editor for the open project, or for the New Project form's `draft`. */
export function ThemeEditor({ draft }: { draft?: boolean }) {
  const project = useModel((state) => (draft ? state.projectDraft : state.home ? undefined : state.projects.find((each) => each.id === state.projectId)));
  return project ? <ThemeEditorPanel key={project.id} project={project} /> : null;
}

function ThemeEditorPanel({ project }: { project: Project }) {
  const present = useModel((state) => state.present);
  const sidebarHidden = useModel((state) => state.sidebarHidden);
  const sidebarWidth = useModel((state) => state.sidebarWidth);
  const [original] = useState(project);
  const [draft, setDraft] = useState(() => draftOf(project));
  const [selected, setSelected] = useState(0);
  const [page, setPage] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const edited = useRef(original);

  // Live preview: the window draws the draft; closing the panel saves it.
  useEffect(() => {
    edited.current = themed(original, draft);
    useThemePreview.setState({ project: edited.current });
  }, [draft, original]);
  useEffect(() => () => void saveTheme(original, edited.current), [original]);

  useEffect(() => {
    const outside = (event: MouseEvent) => {
      if (!panel.current?.contains(event.target as Node)) present(null);
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [present]);

  const update = (change: Partial<Draft>) => setDraft((current) => ({ ...current, ...change }));
  const setHandles = (handles: HSB[]) => setDraft((current) => ({ ...current, handles, colorsEdited: true }));

  const recolor = (swatch: HSB) =>
    setDraft((current) => {
      const first = current.handles[0];
      const handles = current.handles.map((handle, index) => {
        if (index === 0) return swatch;
        if (swatch.saturation < 0.05) return { hue: handle.hue, saturation: 0, brightness: swatch.brightness };
        return { hue: wrap(swatch.hue + handle.hue - first.hue), saturation: clamp(swatch.saturation + handle.saturation - first.saturation, 0.15, 1), brightness: swatch.brightness };
      });
      return { ...current, handles, colorsEdited: true, intensity: current.intensity === 0 ? 50 : current.intensity };
    });

  const addHandle = () => {
    if (draft.handles.length >= 3) return;
    const last = draft.handles[draft.handles.length - 1];
    setHandles([...draft.handles, { hue: wrap(last.hue + 0.18), saturation: Math.max(0.35, last.saturation), brightness: last.brightness }]);
    setSelected(draft.handles.length);
  };
  const removeHandle = () => {
    if (draft.handles.length <= 1) return;
    const at = selected < draft.handles.length ? selected : draft.handles.length - 1;
    setHandles(draft.handles.filter((_, index) => index !== at));
    setSelected(Math.min(selected, draft.handles.length - 2));
  };

  const scheme = draft.mode === "auto" ? "" : ` scheme-${draft.mode}`;
  return (
    <div ref={panel} className={`theme-editor${scheme}`} role="dialog" aria-label="Project theme" style={{ left: sidebarHidden ? 12 : sidebarWidth + 10 }}>
      <div className="theme-well">
        <ModePicker mode={draft.mode} onChange={(mode) => update({ mode })} />
        <ColorField handles={draft.handles} selected={selected} onSelect={setSelected} onChange={setHandles} />
        <div className="theme-add-remove">
          <button className="theme-icon-button" aria-label="Remove the selected color" title="Remove the selected color" disabled={draft.handles.length <= 1} onClick={removeHandle}>
            −
          </button>
          <button className="theme-icon-button" aria-label="Add a color" title="Add a color (up to three)" disabled={draft.handles.length >= 3} onClick={addHandle}>
            +
          </button>
        </div>
      </div>
      <SwatchRow page={page} onPage={setPage} current={draft.intensity === 0 ? null : hsbToHex(draft.handles[0])} noColor={draft.intensity === 0} onPick={recolor} onNoColor={() => update({ intensity: 0 })} />
      <div className="theme-sliders">
        <WaveSlider value={draft.intensity / 100} onChange={(value) => update({ intensity: Math.round(value * 100) })} />
        <GrainDial value={draft.grain / 100} onChange={(value) => update({ grain: Math.round(value * 100) })} />
      </div>
    </div>
  );
}

const MODES: { mode: ThemeMode; label: string; icon: ReactNode }[] = [
  {
    mode: "auto",
    label: "Follow the system",
    icon: <path d="M9 2.5l1.4 4.1L14.5 8l-4.1 1.4L9 13.5 7.6 9.4 3.5 8l4.1-1.4zM15 12.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" fill="currentColor" />,
  },
  {
    mode: "light",
    label: "Light sidebar",
    icon: (
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none">
        <circle cx="10" cy="10" r="3.2" />
        <path d="M10 2.5v1.6M10 15.9v1.6M2.5 10h1.6M15.9 10h1.6M4.7 4.7l1.1 1.1M14.2 14.2l1.1 1.1M4.7 15.3l1.1-1.1M14.2 5.8l1.1-1.1" />
      </g>
    ),
  },
  {
    mode: "dark",
    label: "Dark sidebar",
    icon: <path d="M15.5 12.2A6.5 6.5 0 0 1 7.8 4.5a6.5 6.5 0 1 0 7.7 7.7z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" fill="none" />,
  },
];

function ModePicker({ mode, onChange }: { mode: ThemeMode; onChange(mode: ThemeMode): void }) {
  return (
    <div className="theme-modes" role="radiogroup" aria-label="Sidebar look">
      {MODES.map((each) => (
        <button key={each.mode} role="radio" aria-checked={mode === each.mode} aria-label={each.label} title={each.label} className={`theme-mode${mode === each.mode ? " current" : ""}`} onClick={() => onChange(each.mode)}>
          <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
            {each.icon}
          </svg>
        </button>
      ))}
    </div>
  );
}

const FIELD_HEIGHT = 230;

/** The dotted color field with draggable handles. Each dot shows the color under it, faintly. */
function ColorField({ handles, selected, onSelect, onChange }: { handles: HSB[]; selected: number; onSelect(index: number): void; onChange(handles: HSB[]): void }) {
  const field = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(312);
  const dragging = useRef<number | null>(null);
  const center = { x: width / 2, y: FIELD_HEIGHT / 2 };
  const radius = Math.min(width, FIELD_HEIGHT) / 2 - 18;

  useLayoutEffect(() => {
    if (field.current) setWidth(field.current.clientWidth);
  }, []);

  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    const scale = window.devicePixelRatio || 1;
    canvas.current!.width = width * scale;
    canvas.current!.height = FIELD_HEIGHT * scale;
    context.scale(scale, scale);
    const step = 11;
    for (let y = step / 2; y < FIELD_HEIGHT; y += step) {
      for (let x = step / 2; x < width; x += step) {
        const { hue, saturation } = hueAndSaturation(x, y);
        context.fillStyle = hsbToHex({ hue, saturation, brightness: 0.9 }) + "8C";
        context.beginPath();
        context.arc(x, y, 1, 0, Math.PI * 2);
        context.fill();
      }
    }
  }, [width]);

  function hueAndSaturation(x: number, y: number) {
    const dx = x - center.x;
    const dy = center.y - y;
    return { hue: wrap(Math.atan2(dy, dx) / (2 * Math.PI)), saturation: Math.min(1, Math.hypot(dx, dy) / radius) };
  }
  const point = (handle: HSB) => ({
    x: center.x + Math.cos(handle.hue * 2 * Math.PI) * handle.saturation * radius,
    y: center.y - Math.sin(handle.hue * 2 * Math.PI) * handle.saturation * radius,
  });

  /** Moves handle `index`; the big one turns the whole set by the same hue and saturation. */
  const move = (index: number, hue: number, saturation: number) => {
    if (index === 0) {
      const old = handles[0];
      onChange(
        handles.map((handle, other) =>
          other === 0 ? { ...handle, hue, saturation } : { ...handle, hue: wrap(handle.hue + hue - old.hue), saturation: clamp(handle.saturation + saturation - old.saturation) },
        ),
      );
    } else {
      onChange(handles.map((handle, other) => (other === index ? { ...handle, hue, saturation } : handle)));
    }
  };

  const local = (event: ReactPointerEvent) => {
    const box = field.current!.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    const at = local(event);
    const nearest = handles
      .map((handle, index) => ({ index, distance: Math.hypot(point(handle).x - at.x, point(handle).y - at.y) }))
      .filter((each) => each.distance < 28)
      .sort((a, b) => a.distance - b.distance)[0];
    dragging.current = nearest?.index ?? selected;
    onSelect(dragging.current);
    event.currentTarget.setPointerCapture(event.pointerId);
    const { hue, saturation } = hueAndSaturation(at.x, at.y);
    move(dragging.current, hue, saturation);
  };
  const drag = (event: ReactPointerEvent) => {
    if (dragging.current === null || dragging.current >= handles.length) return;
    const at = local(event);
    const { hue, saturation } = hueAndSaturation(at.x, at.y);
    move(dragging.current, hue, saturation);
  };
  // Arrow keys: left and right turn the hue, up and down change the saturation.
  const key = (index: number) => (event: ReactKeyboardEvent) => {
    const handle = handles[index];
    const turn = { ArrowLeft: -0.02, ArrowRight: 0.02 }[event.key] ?? 0;
    const reach = { ArrowDown: -0.05, ArrowUp: 0.05 }[event.key] ?? 0;
    if (!turn && !reach) return;
    event.preventDefault();
    move(index, wrap(handle.hue + turn), clamp(handle.saturation + reach));
  };

  return (
    <div ref={field} className="theme-field" style={{ height: FIELD_HEIGHT }} onPointerDown={down} onPointerMove={drag} onPointerUp={() => (dragging.current = null)}>
      <canvas ref={canvas} style={{ width, height: FIELD_HEIGHT }} aria-hidden="true" />
      {handles.map((handle, index) => {
        const size = index === 0 ? 42 : 30;
        const at = point(handle);
        return (
          <button
            key={index}
            className={`theme-handle${index === selected ? " current" : ""}`}
            aria-label={`Color ${index + 1}, ${hsbToHex(handle)}`}
            style={{ width: size, height: size, left: at.x - size / 2, top: at.y - size / 2, background: hsbToHex(handle) }}
            onFocus={() => onSelect(index)}
            onKeyDown={key(index)}
          />
        );
      })}
    </div>
  );
}

const PRESETS = [
  ["#E5484D", "#F76B15", "#FFC53D", "#46A758", "#12A594", "#0090FF", "#3E63DD", "#8E4EC6", "#D6409F"],
  ["#F4C2C2", "#F8D5B5", "#F6E7A8", "#C8E6C0", "#B8E3DC", "#BBD8F2", "#C9C8F2", "#DCC6EE", "#F1C4DD"],
  ["#FFFFFF", "#E4E4E4", "#C4C4C4", "#9C9C9C", "#747474", "#4E4E4E", "#2C2C2C", "#000000"],
];
const PAGE_NAMES = ["Vivid", "Pastel", "Neutral"];
const NEUTRAL_PAGE = 2;

/** Preset colors, nine at a time. The neutral page starts with an empty ring, which turns the tint off. */
function SwatchRow({ page, onPage, current, noColor, onPick, onNoColor }: { page: number; onPage(page: number): void; current: string | null; noColor: boolean; onPick(swatch: HSB): void; onNoColor(): void }) {
  return (
    <div className="theme-swatches">
      <div className="theme-swatch-row" role="group" aria-label={`${PAGE_NAMES[page]} colors, page ${page + 1} of ${PRESETS.length}`}>
        <button className="theme-chevron" aria-label="Previous colors" title="Previous colors" disabled={page === 0} onClick={() => onPage(page - 1)}>
          ‹
        </button>
        {page === NEUTRAL_PAGE && <button className={`theme-swatch none${noColor ? " current" : ""}`} aria-label="No color" aria-pressed={noColor} title="No color" onClick={onNoColor} />}
        {PRESETS[page].map((hex) => (
          <button key={hex} className={`theme-swatch${current === hex ? " current" : ""}`} aria-label={hex} aria-pressed={current === hex} title={hex} style={{ background: hex }} onClick={() => onPick(hexToHsb(hex)!)} />
        ))}
        <button className="theme-chevron" aria-label="More colors" title="More colors" disabled={page === PRESETS.length - 1} onClick={() => onPage(page + 1)}>
          ›
        </button>
      </div>
      <div className="theme-pages" aria-hidden="true">
        {PRESETS.map((_, index) => (
          <span key={index} className={index === page ? "current" : ""} />
        ))}
      </div>
    </div>
  );
}

/** Arrow keys step by a tenth (Shift: a hundredth), Home and End go to the ends. */
function sliderKey(value: number, onChange: (value: number) => void) {
  return (event: ReactKeyboardEvent) => {
    const step = event.shiftKey ? 0.01 : 0.1;
    const next = { ArrowRight: value + step, ArrowUp: value + step, ArrowLeft: value - step, ArrowDown: value - step, Home: 0, End: 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onChange(clamp(Math.round(next * 100) / 100));
  };
}

const THUMB = { width: 22, height: 50 };

/** How strongly the theme tints, drawn as a wave that grows with it; left of the thumb is bright. */
function WaveSlider({ value, onChange }: { value: number; onChange(value: number): void }) {
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(220);
  useLayoutEffect(() => {
    if (root.current) setWidth(root.current.clientWidth);
  }, []);
  const height = 56;
  const travel = width - THUMB.width;
  const x = travel * clamp(value) + THUMB.width / 2;
  const amplitude = 11 * clamp(value);
  let wave = `M12 ${height / 2}`;
  for (let at = 12; at <= width - 12; at += 2) wave += ` L${at} ${height / 2 + Math.sin(((at - 12) / 26) * 2 * Math.PI) * amplitude}`;
  const set = (event: ReactPointerEvent) => {
    const box = root.current!.getBoundingClientRect();
    onChange(Math.round(clamp((event.clientX - box.left - THUMB.width / 2) / Math.max(1, travel)) * 100) / 100);
  };
  return (
    <div
      ref={root}
      className="theme-wave"
      role="slider"
      tabIndex={0}
      aria-label="Intensity"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
      aria-valuetext={`${Math.round(value * 100)} percent`}
      title="Intensity: how strongly the theme tints the sidebar and window"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        set(event);
      }}
      onPointerMove={(event) => event.buttons === 1 && set(event)}
      onKeyDown={sliderKey(value, onChange)}
    >
      <svg width={width} height={height} aria-hidden="true">
        <defs>
          <clipPath id="theme-wave-lit">
            <rect x="0" y="0" width={x} height={height} />
          </clipPath>
        </defs>
        <rect className="theme-track" x="0" y={(height - 30) / 2} width={width} height="30" rx="15" />
        <path className="theme-wave-dim" d={wave} />
        <path className="theme-wave-lit" d={wave} clipPath="url(#theme-wave-lit)" />
        <rect className="theme-thumb" x={x - THUMB.width / 2} y={(height - THUMB.height) / 2} width={THUMB.width} height={THUMB.height} rx={THUMB.width / 2} />
      </svg>
    </div>
  );
}

const DIAL = 76;
const SWEEP = 150;

/** Grain: a knob ringed with dots; the dots up to the indicator light up. */
function GrainDial({ value, onChange }: { value: number; onChange(value: number): void }) {
  const angle = (clamp(value) * 2 - 1) * SWEEP;
  const set = (event: ReactPointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const dx = event.clientX - box.left - DIAL / 2;
    const dy = DIAL / 2 - (event.clientY - box.top);
    const degrees = (Math.atan2(dx, dy) * 180) / Math.PI;
    onChange(Math.round(((clamp(degrees, -SWEEP, SWEEP) / SWEEP + 1) / 2) * 100) / 100);
  };
  const dots = Array.from({ length: 24 }, (_, index) => (index / 24) * 360 - 180);
  return (
    <div
      className="theme-dial"
      role="slider"
      tabIndex={0}
      aria-label="Grain"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
      aria-valuetext={`${Math.round(value * 100)} percent`}
      title="Grain"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        set(event);
      }}
      onPointerMove={(event) => event.buttons === 1 && set(event)}
      onKeyDown={sliderKey(value, onChange)}
    >
      <svg width={DIAL} height={DIAL} viewBox={`${-DIAL / 2} ${-DIAL / 2} ${DIAL} ${DIAL}`} aria-hidden="true">
        {dots.map((dot) => (
          <circle key={dot} className={dot >= -SWEEP && dot <= angle ? "lit" : ""} cx="0" cy={-DIAL / 2 + 3} r="2" transform={`rotate(${dot})`} />
        ))}
        <circle className="theme-dial-ring" cx="0" cy="0" r={DIAL * 0.28} />
        <rect className="theme-thumb" x="-3.5" y={-DIAL / 2} width="7" height="16" rx="3.5" transform={`rotate(${angle})`} />
      </svg>
    </div>
  );
}
