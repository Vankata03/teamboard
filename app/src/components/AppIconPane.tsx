import { useEffect, useState } from "react";
import { APP_ICON_STYLES, AppIconLook, appIconId, appIconImage, DEFAULT_APP_ICON } from "../icons/appIcons";
import { desktop } from "../model";
import { IS_MAC } from "../platform";
import { SettingRow } from "./SettingRow";

const LOOKS: { value: AppIconLook; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/** The app's icon on this device: a style, on a light or a dark tile. The shell keeps the choice. */
export function AppIconPane() {
  const [current, setCurrent] = useState<string | null>(null);
  const [look, setLook] = useState<AppIconLook>("light");
  const [error, setError] = useState("");

  useEffect(() => {
    desktop!.appIcons.current().then(
      (id) => {
        setCurrent(id);
        if (id.endsWith("-dark")) setLook("dark");
      },
      (failure) => setError(String(failure)),
    );
  }, []);

  const pick = async (id: string) => {
    setError("");
    try {
      await desktop!.appIcons.set(id);
      setCurrent(id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  /** The picked style changes its tile with the look; the default has one look only. */
  const turn = (next: AppIconLook) => {
    setLook(next);
    if (current && current !== DEFAULT_APP_ICON) void pick(appIconId(current.replace(/-(light|dark)$/, ""), next));
  };

  return (
    <>
      <SettingRow id="appIconLook">
        <div className="field">
          <span>Look</span>
          <div className="segmented" role="radiogroup" aria-label="Look">
            {LOOKS.map((each) => (
              <button key={each.value} role="radio" aria-checked={look === each.value} className={`tab${look === each.value ? " current" : ""}`} onClick={() => turn(each.value)}>
                {each.label}
              </button>
            ))}
          </div>
        </div>
      </SettingRow>
      <SettingRow id="appIcon">
        <div className="app-icons" role="radiogroup" aria-label="App icon">
          {APP_ICON_STYLES.map(({ style, title }) => {
            const id = appIconId(style, look);
            return (
              <button key={style} role="radio" aria-checked={current === id} className={`app-icon${current === id ? " current" : ""}`} onClick={() => pick(id)}>
                <img src={appIconImage(id)} alt="" width={64} height={64} draggable={false} />
                {title}
              </button>
            );
          })}
        </div>
      </SettingRow>
      <p className="settings-path">
        Shown in the {IS_MAC ? "Dock" : "taskbar"} on this computer. A style keeps its light or dark tile whatever the app's theme is; OpenBoard comes in one look.
      </p>
      {error && (
        <p className="settings-path" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
