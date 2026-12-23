import { memo, useMemo, useRef, useState } from "react";
import { EMOJI } from "../icons/emoji";
import { findSymbol, PICKER_SYMBOLS, ProjectSymbol } from "../icons/symbols";

/** True for an emoji; the other icons are symbol names (`hammer.fill`), plain ASCII. */
const isEmoji = (icon: string) => /[^\x00-\x7F]/.test(icon);

function SymbolShape({ symbol }: { symbol: ProjectSymbol }) {
  return (
    <svg className="symbol" viewBox="0 0 256 256" aria-hidden>
      <path d={symbol.path} />
    </svg>
  );
}

/**
 * A project's icon: its emoji, its symbol in the project's color, or a dot of that color when it has
 * none (or a name this app can't draw).
 */
export function ProjectIcon({ icon }: { icon: string }) {
  if (isEmoji(icon)) return icon;
  const symbol = findSymbol(icon);
  return symbol ? <SymbolShape symbol={symbol} /> : <span className="swatch" />;
}

interface Choice {
  icon: string;
  name: string;
  /** What the search looks in, lowercase. */
  words: string;
}

interface Group {
  id: string;
  name: string;
  /** Its button in the category bar; the symbols have no categories. */
  symbol?: string;
  choices: Choice[];
}

const EMOJI_GROUPS: Group[] = EMOJI.map(({ id, name, symbol, emoji }) => ({
  id,
  name,
  symbol,
  choices: emoji.map((each) => ({ icon: each.emoji, name: each.name, words: each.name.toLowerCase() })),
}));

const SYMBOL_GROUPS: Group[] = [
  {
    id: "symbols",
    name: "Symbols",
    choices: PICKER_SYMBOLS.map(({ id, name }) => ({ icon: id, name, words: `${name} ${id.replace(/\./g, " ")}` })),
  },
];

/** The groups with the choices whose words include every word typed; groups with none are left out. */
function search(groups: Group[], query: string): Group[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return groups;
  return groups
    .map((group) => ({ ...group, choices: group.choices.filter((choice) => words.every((word) => choice.words.includes(word))) }))
    .filter((group) => group.choices.length > 0);
}

/** Arrow keys move the focus over the grid; the whole grid is one Tab stop. */
function moveFocus(event: React.KeyboardEvent<HTMLElement>) {
  const by = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
  if (!by) return;
  const all = [...event.currentTarget.querySelectorAll<HTMLElement>("[role=radio]")];
  const at = all.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  event.preventDefault();
  let next = at + by;
  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    // The nearest row above or below, which can be in another group, then its closest column.
    const { offsetTop: top, offsetLeft: left } = all[at];
    while (all[next]?.offsetTop === top) next += by;
    const row = all[next]?.offsetTop;
    const distance = (index: number) => Math.abs(all[index].offsetLeft - left);
    while (all[next + by]?.offsetTop === row && distance(next + by) < distance(next)) next += by;
  }
  all[next]?.focus();
}

/** Kept from drawing again while its props stay: there are 1,900 emoji. */
const IconGrid = memo(function IconGrid({ groups, icon, onPick }: { groups: Group[]; icon: string; onPick(icon: string): void }) {
  const choices = groups.flatMap((group) => group.choices);
  const tabStop = choices.some((choice) => choice.icon === icon) ? icon : choices[0]?.icon;
  return groups.map((group) => (
    <section key={group.id} data-group={group.id} className="icon-group">
      {groups.length > 1 && <h3>{group.name}</h3>}
      <div className="icon-row">
        {group.choices.map((choice) => {
          const symbol = findSymbol(choice.icon);
          return (
            <button
              key={choice.icon}
              role="radio"
              aria-checked={icon === choice.icon}
              aria-label={choice.name}
              title={choice.name}
              tabIndex={choice.icon === tabStop ? 0 : -1}
              className={`emoji${icon === choice.icon ? " current" : ""}`}
              onClick={() => onPick(choice.icon)}
            >
              {symbol ? <SymbolShape symbol={symbol} /> : choice.icon}
            </button>
          );
        })}
      </div>
    </section>
  ));
});

/**
 * Picks a project's icon: emoji by category or drawn symbols, each with a search by name, or none.
 * `icon` is what the store keeps: an emoji, a symbol's name, or "".
 */
export function IconPicker({ icon, onPick }: { icon: string; onPick(icon: string): void }) {
  const [tab, setTab] = useState<"emoji" | "symbols">(isEmoji(icon) ? "emoji" : "symbols");
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  // The grid is drawn once: what a pick does may change with every render around it.
  const latest = useRef(onPick);
  latest.current = onPick;
  const [pick] = useState(() => (picked: string) => latest.current(picked));
  const groups = useMemo(() => search(tab === "emoji" ? EMOJI_GROUPS : SYMBOL_GROUPS, query), [tab, query]);

  return (
    <div className="icon-picker">
      <div className="icon-picker-top">
        <div className="tabs" role="tablist" aria-label="Kind of icon">
          {(["emoji", "symbols"] as const).map((each) => (
            <button key={each} role="tab" aria-selected={tab === each} className={`tab${tab === each ? " current" : ""}`} onClick={() => setTab(each)}>
              {each === "emoji" ? "Emoji" : "Symbols"}
            </button>
          ))}
        </div>
        <input type="search" autoFocus aria-label="Search icons" placeholder="Search" spellCheck={false} value={query} onChange={(event) => setQuery(event.target.value)} />
        <button className="button small" aria-pressed={icon === ""} onClick={() => onPick("")}>
          No icon
        </button>
      </div>
      <div ref={list} className="icon-list" role="radiogroup" aria-label="Icon" onKeyDown={moveFocus}>
        <IconGrid groups={groups} icon={icon} onPick={pick} />
        {groups.length === 0 && <div className="empty">No {tab === "emoji" ? "emoji" : "symbol"} matches “{query.trim()}”.</div>}
      </div>
      {tab === "emoji" && !query.trim() && (
        <div className="icon-categories" role="group" aria-label="Categories">
          {EMOJI_GROUPS.map((group) => (
            <button key={group.id} className="icon-category" aria-label={group.name} title={group.name} onClick={() => list.current?.querySelector(`[data-group=${group.id}]`)?.scrollIntoView({ block: "start" })}>
              <SymbolShape symbol={findSymbol(group.symbol!)!} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
