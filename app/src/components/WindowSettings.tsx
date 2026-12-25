import { desktop, useModel } from "../model";
import { FRAME_WIDTHS, FullScreenFrame, PAGE_CORNERS } from "../settings";
import { SettingRow } from "./SettingRow";

/** The sidebar's own settings, in the General pane. */
export function SidebarSettings() {
  const { settings, setSettings } = useModel();
  return (
    <>
      <h4>Sidebar</h4>
      <SettingRow id="sidebarPeeks">
        <label className="choice">
          <input type="checkbox" checked={settings.sidebarPeeks} onChange={() => setSettings({ ...settings, sidebarPeeks: !settings.sidebarPeeks })} />
          Show the hidden sidebar when pointing at the left edge
        </label>
      </SettingRow>
      <SettingRow id="swipeProjects">
        <label className="choice">
          <input type="checkbox" checked={settings.swipeProjects} onChange={() => setSettings({ ...settings, swipeProjects: !settings.swipeProjects })} />
          Switch projects with a sideways swipe or the mouse's back and forward buttons
        </label>
      </SettingRow>
    </>
  );
}

function PixelSlider({ label, value, limits, disabled, onChange }: { label: string; value: number; limits: { min: number; max: number }; disabled: boolean; onChange(value: number): void }) {
  return (
    <label className="field">
      <span>{label}</span>
      <span className="pixel-slider">
        <input type="range" min={limits.min} max={limits.max} step={1} value={value} disabled={disabled} aria-valuetext={`${value} pixels`} onChange={(event) => onChange(Number(event.target.value))} />
        <output>{value} px</output>
      </span>
    </label>
  );
}

/** The frame around the page, in the Appearance pane: on or off, its width and corners, and full screen. */
export function PageFrameSettings() {
  const { settings, setSettings } = useModel();
  const off = !settings.pageFrame;
  return (
    <>
      <h4>Page frame</h4>
      <SettingRow id="pageFrame">
        <label className="choice">
          <input type="checkbox" checked={settings.pageFrame} onChange={() => setSettings({ ...settings, pageFrame: !settings.pageFrame })} />
          Frame around the page
        </label>
      </SettingRow>
      <SettingRow id="pageFrameWidth">
        <PixelSlider label="Frame width" value={settings.pageFrameWidth} limits={FRAME_WIDTHS} disabled={off} onChange={(pageFrameWidth) => setSettings({ ...settings, pageFrameWidth })} />
      </SettingRow>
      <SettingRow id="pageCorners">
        <PixelSlider label="Page corners" value={settings.pageCorners} limits={PAGE_CORNERS} disabled={off} onChange={(pageCorners) => setSettings({ ...settings, pageCorners })} />
      </SettingRow>
      {/* The browser fills the screen by itself. */}
      {desktop && (
        <SettingRow id="pageFrameInFullScreen">
          <label className="field">
            <span>In full screen</span>
            <select value={settings.pageFrameInFullScreen} disabled={off} onChange={(event) => setSettings({ ...settings, pageFrameInFullScreen: event.target.value as FullScreenFrame })}>
              <option value="keep">Keep frame</option>
              <option value="hide">Hide frame</option>
            </select>
          </label>
        </SettingRow>
      )}
    </>
  );
}
