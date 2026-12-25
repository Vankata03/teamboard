import { today } from "./display";

// Days as the store writes them, `YYYY-MM-DD`, in local time.

export function parseDay(day: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date);
}

/** By the calendar, not in steps of 24 hours, which go wrong when the clocks change. */
export function addDays(day: string, count: number): string {
  const date = parseDay(day);
  date.setDate(date.getDate() + count);
  return today(date);
}

/** The same date `count` months on, or that month's last day when it is shorter. */
export function addMonths(day: string, count: number): string {
  const date = parseDay(day);
  const last = new Date(date.getFullYear(), date.getMonth() + count + 1, 0);
  return today(new Date(last.getFullYear(), last.getMonth(), Math.min(date.getDate(), last.getDate())));
}

/** The day a week starts on where the user lives: 0 for Sunday, 1 for Monday. */
export function weekStart(locale = navigator.language): number {
  type WithWeek = Intl.Locale & { weekInfo?: { firstDay: number }; getWeekInfo?(): { firstDay: number } };
  const info = new Intl.Locale(locale) as WithWeek;
  return ((info.getWeekInfo?.() ?? info.weekInfo)?.firstDay ?? 1) % 7;
}

/** The weeks that cover the month of `day`, whole weeks, neighbouring months' days included. */
export function monthWeeks(day: string, start = weekStart()): string[][] {
  const date = parseDay(day);
  const first = new Date(date.getFullYear(), date.getMonth(), 1);
  const month = date.getMonth();
  let at = addDays(today(first), -((first.getDay() - start + 7) % 7));
  const weeks: string[][] = [];
  do {
    weeks.push(Array.from({ length: 7 }, (_, index) => addDays(at, index)));
    at = addDays(at, 7);
  } while (parseDay(at).getMonth() === month);
  return weeks;
}
