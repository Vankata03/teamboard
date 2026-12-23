import { ConnectorInfo } from "../backend/types";

/** "5 minutes ago", "in 2 hours", in the person's language. */
export function relativeTime(millis: number): string {
  const seconds = Math.round((millis - Date.now()) / 1000);
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["day", 86_400],
    ["hour", 3600],
    ["minute", 60],
  ];
  const [unit, size] = units.find(([, each]) => Math.abs(seconds) >= each) ?? ["second", 1];
  return format.format(Math.round(seconds / size), unit);
}

/** On for itself or for a project. */
export const isOn = (connector: ConnectorInfo) => connector.enabled || connector.projects.length > 0;

/** What a row says under the name: running now, why it needs a look, or how the last run went. */
export function summary(connector: ConnectorInfo): string {
  if (connector.running) return connector.live_status || "Running…";
  if (connector.attention) return connector.attention;
  const run = connector.last_run;
  if (!run) return isOn(connector) ? "Not run yet" : "Off";
  const when = relativeTime(run.ended_at);
  return run.status ? `${run.status} · ${when}` : `Ran ${when}`;
}

export function modeTitle(connector: ConnectorInfo): string {
  const { mode, every } = connector;
  if (mode === "schedule") return !every ? "On a schedule" : every.includes(" ") || every.startsWith("@") ? `At ${every}` : `Every ${every}`;
  if (mode === "always") return "Always running";
  if (mode === "on-change") return "When the board changes";
  return "When you run it";
}
