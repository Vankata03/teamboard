import { useSyncExternalStore } from "react";
import { useModel } from "../model";
import { reducedTransparency, SurfaceStyle } from "../settings";
import { SettingRow } from "./SettingRow";

const STYLES: { value: SurfaceStyle; label: string }[] = [
  { value: "glass", label: "Glass" },
  { value: "solid", label: "Solid" },
];

const watchTransparency = (changed: () => void) => {
  reducedTransparency.addEventListener("change", changed);
  return () => reducedTransparency.removeEventListener("change", changed);
};

/** Glass or Solid, for the interface or the cards. Says so when the system's own setting overrules it. */
export function SurfaceStyleRow({ id, title, hint }: { id: "interfaceStyle" | "cardStyle"; title: string; hint: string }) {
  const { settings, setSettings } = useModel();
  const reduced = useSyncExternalStore(watchTransparency, () => reducedTransparency.matches);
  return (
    <SettingRow id={id}>
      <div className="field">
        <span>{title}</span>
        <div className="segmented" role="radiogroup" aria-label={title}>
          {STYLES.map((each) => (
            <button key={each.value} role="radio" aria-checked={settings[id] === each.value} className={`tab${settings[id] === each.value ? " current" : ""}`} onClick={() => setSettings({ ...settings, [id]: each.value })}>
              {each.label}
            </button>
          ))}
        </div>
      </div>
      <p className="settings-path">{reduced ? "Shown solid, because your system is set to reduce transparency." : hint}</p>
    </SettingRow>
  );
}
