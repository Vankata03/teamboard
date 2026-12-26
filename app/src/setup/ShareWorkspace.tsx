import { useState } from "react";
import { useModel } from "../model";
import { openWorkspace } from "../permissions";
import { EntranceBox } from "./Entrance";
import { HostServer } from "./HostServer";
import { ServerSteps, SharedFacts } from "./ServerSteps";

/** Puts the open local workspace on a server: one the team runs, or the one in this app. */
export function ShareWorkspace() {
  const name = useModel((state) => openWorkspace(state)?.name ?? "");
  const present = useModel((state) => state.present);
  const [way, setWay] = useState<"server" | "here" | null>(null);
  const back = () => setWay(null);
  if (way === "server") return <ServerSteps purpose="share" onBack={back} />;
  if (way === "here") return <HostServer share onBack={back} />;
  return (
    <EntranceBox title={`Share ${name}`} lead="Work on it together. Where should the team's copy be?">
      <SharedFacts />
      <section className="setup-choice">
        <h2>On a team server</h2>
        <p>One your team runs, reachable whether or not your computer is on. You need an account there that may create workspaces.</p>
        <button className="button" autoFocus onClick={() => setWay("server")}>
          Use a team server…
        </button>
      </section>
      <section className="setup-choice">
        <h2>On this computer</h2>
        <p>This app becomes the server, for teammates on your network, while it is open.</p>
        <button className="button" onClick={() => setWay("here")}>
          Host it here…
        </button>
      </section>
      <div className="entrance-buttons">
        <button className="button" onClick={() => present(null)}>
          Cancel
        </button>
      </div>
    </EntranceBox>
  );
}
