import { useEffect, useRef, useState } from "react";
import { addDays, addMonths, monthWeeks, parseDay, weekStart } from "../dates";
import { shortDate, today } from "../display";
import { Popover } from "./Popover";

/** The due date as a button that opens a calendar, with Today and No due date under it. */
export function DueDatePicker({ value, onChange }: { value: string | null; onChange(day: string | null): void }) {
  return (
    <Popover label={value ? shortDate(value) : "None"} title="Due date" name={`Due date: ${value ? shortDate(value) : "none"}`} fromLeft>
      {(close) => {
        const pick = (day: string | null) => {
          close();
          if (day !== value) onChange(day);
        };
        return (
          <>
            <Calendar value={value} onPick={pick} />
            <div className="calendar-foot">
              <button className="button small" onClick={() => pick(today())}>
                Today
              </button>
              {value && (
                <button className="button small" onClick={() => pick(null)}>
                  No due date
                </button>
              )}
            </div>
          </>
        );
      }}
    </Popover>
  );
}

/**
 * One month. The arrow keys move by day and week, Home and End to the ends of the week, Page Up and
 * Page Down by month; Enter picks.
 */
function Calendar({ value, onPick }: { value: string | null; onPick(day: string): void }) {
  const [at, setAt] = useState(value ?? today());
  const grid = useRef<HTMLTableElement>(null);
  // Keys take the focus along; the month buttons keep it.
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current) grid.current?.querySelector<HTMLElement>(`[data-day="${at}"]`)?.focus();
    follow.current = false;
  }, [at]);

  const start = weekStart();
  const weeks = monthWeeks(at, start);
  const month = parseDay(at).getMonth();
  const name = (day: string, options: Intl.DateTimeFormatOptions) => parseDay(day).toLocaleDateString(undefined, options);
  const onKey = (event: React.KeyboardEvent) => {
    const weekday = (parseDay(at).getDay() - start + 7) % 7;
    const to = {
      ArrowLeft: () => addDays(at, -1),
      ArrowRight: () => addDays(at, 1),
      ArrowUp: () => addDays(at, -7),
      ArrowDown: () => addDays(at, 7),
      Home: () => addDays(at, -weekday),
      End: () => addDays(at, 6 - weekday),
      PageUp: () => addMonths(at, -1),
      PageDown: () => addMonths(at, 1),
    }[event.key];
    if (!to || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    follow.current = true;
    setAt(to());
  };

  return (
    <div className="calendar">
      <div className="calendar-head">
        <span aria-live="polite">{name(at, { month: "long", year: "numeric" })}</span>
        <button className="button icon small" aria-label="Previous month" title="Previous month" onClick={() => setAt(addMonths(at, -1))}>
          ‹
        </button>
        <button className="button icon small" aria-label="Next month" title="Next month" onClick={() => setAt(addMonths(at, 1))}>
          ›
        </button>
      </div>
      <table ref={grid} role="grid" aria-label="Due date" onKeyDown={onKey}>
        <thead>
          <tr>
            {weeks[0].map((day) => (
              <th key={day} scope="col" abbr={name(day, { weekday: "long" })}>
                {name(day, { weekday: "short" }).slice(0, 2)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week) => (
            <tr key={week[0]}>
              {week.map((day) => (
                <td key={day} role="gridcell" aria-selected={day === value}>
                  <button
                    data-day={day}
                    tabIndex={day === at ? 0 : -1}
                    aria-label={name(day, { dateStyle: "full" })}
                    aria-current={day === today() ? "date" : undefined}
                    className={`calendar-day${day === value ? " picked" : ""}${parseDay(day).getMonth() === month ? "" : " outside"}`}
                    onClick={() => onPick(day)}
                  >
                    {parseDay(day).getDate()}
                  </button>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
