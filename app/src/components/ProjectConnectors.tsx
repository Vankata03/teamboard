import { useEffect, useState } from "react";
import { ConnectorInfo, ConnectorProject } from "../backend/types";
import { desktop, useModel } from "../model";
import { ConnectorFieldRow, SavedCheckbox } from "./ConnectorFields";
import { summary } from "./connectorText";

/** Only the desktop app runs connectors, and only there does this show. */
const hub = () => desktop!.connectors;

/**
 * Project settings › Connectors: each connector that works per project, with a switch and its
 * settings for this one. These save at once, not with the dialog's Save.
 */
export function ProjectConnectors({ projectId }: { projectId: string }) {
  const connectors = useModel((state) => state.connectors).filter((connector) => connector.project_settings.length > 0);
  if (connectors.length === 0) return null;
  return (
    <div className="field">
      <span>Connectors (saved as you change them)</span>
      <ul className="connector-list">
        {connectors.map((connector) => (
          <ProjectConnector key={connector.id} connector={connector} projectId={projectId} />
        ))}
      </ul>
    </div>
  );
}

function ProjectConnector({ connector, projectId }: { connector: ConnectorInfo; projectId: string }) {
  const loadConnectors = useModel((state) => state.loadConnectors);
  const [chosen, setChosen] = useState<ConnectorProject | null>(null);
  const [error, setError] = useState("");
  // `connector` is a new object after every change, this project's settings included.
  useEffect(() => {
    let current = true;
    hub().project(connector.id, projectId).then((found) => current && setChosen(found), (failure) => current && setError(String(failure.message ?? failure)));
    return () => {
      current = false;
    };
  }, [connector, projectId]);
  if (!chosen) return null;

  const turn = async (on: boolean) => {
    setError("");
    await hub().setEnabled(connector.id, on, projectId).catch((failure) => setError(String(failure.message ?? failure)));
    await loadConnectors();
    await hub().project(connector.id, projectId).then(setChosen, () => undefined);
  };
  return (
    <li className="connector" aria-label={connector.name}>
      <label className="choice">
        <SavedCheckbox checked={chosen.enabled} save={turn} />
        Use {connector.name} for this project
      </label>
      {chosen.enabled && (
        <div className="connector-body">
          <small>{connector.enabled ? summary(connector) : `${connector.name} itself is off. Turn it on in Settings, under Connectors.`}</small>
          {connector.project_settings.map((field) => (
            <ConnectorFieldRow
              key={field.key}
              connector={connector}
              field={field}
              projectId={projectId}
              value={chosen.values.find((value) => value.key === field.key)}
              error={connector.last_run?.setting === field.key ? connector.last_run.error : undefined}
            />
          ))}
        </div>
      )}
      {error && (
        <small className="connector-error" role="alert">
          {error}
        </small>
      )}
    </li>
  );
}
