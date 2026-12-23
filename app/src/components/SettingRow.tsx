import { createContext, useContext, useEffect, useRef } from "react";

/** The setting search is pointing out; `at` tells two picks of the same one apart. */
export const RevealedSetting = createContext<{ id: string; at: number } | null>(null);

/**
 * One control of Settings, under its id in `settingsCatalog.ts`: when search points it out, it
 * scrolls into view and is highlighted for a moment. Anywhere else (the Display menu) it's a plain box.
 */
export function SettingRow({ id, children }: { id: string; children: React.ReactNode }) {
  const revealed = useContext(RevealedSetting);
  const row = useRef<HTMLDivElement>(null);
  const on = revealed?.id === id;
  useEffect(() => {
    if (on) row.current?.scrollIntoView({ block: "center" });
  }, [on, revealed?.at]);
  return (
    <div ref={row} className={`setting-row${on ? " revealed" : ""}`} data-setting={id}>
      {children}
    </div>
  );
}
