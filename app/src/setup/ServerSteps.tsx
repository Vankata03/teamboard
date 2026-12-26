import { useEffect, useRef, useState } from "react";
import { Found, StoreError, Visit } from "../backend/types";
import { ROLE_NAMES } from "../components/MembersDialog";
import { desktop, useModel } from "../model";
import { openWorkspace } from "../permissions";
import { EntranceBox } from "./Entrance";
import { accountOf, NOBODY, PasswordField, PersonFields, TextField, useSubmit } from "./fields";
import { MAY } from "./Join";

// Getting into a team server from the desktop app, one question at a time: which server, who you are
// there, and which workspace. Joining ends in a copy of one of the server's workspaces, sharing in the
// open workspace being on the server.

const teams = () => desktop!.teams;

/** What an address or an invite link leads to, read here so that it shows before anything is sent. */
export function serverIn(text: string): { server: string; pinned: boolean; invite: boolean } | null {
  const typed = text.trim();
  // Some web views escape a space in a host instead of refusing it.
  if (/\s/.test(typed)) return null;
  try {
    const link = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
    const deep = link.protocol === "teamboard:";
    const server = deep ? new URL(link.searchParams.get("server") ?? "") : link;
    if (!/^https?:$/.test(server.protocol) || !server.host) return null;
    // The origin alone: a name put before an @ is part of no address.
    return { server: server.origin, pinned: deep && link.searchParams.has("cert"), invite: deep ? link.searchParams.has("invite") : link.hash.startsWith("#/join/") };
  } catch {
    return null;
  }
}

interface Props {
  purpose: "join" | "share";
  /** Fills in the address. */
  link?: string;
  /** A server known already, such as the one in this app: starts with signing in. */
  known?: Found;
  onBack(): void;
}

export function ServerSteps({ purpose, link = "", known, onBack }: Props) {
  const [address, setAddress] = useState(link);
  const [found, setFound] = useState<Found | null>(known ?? null);
  const [visit, setVisit] = useState<Visit | null>(null);
  const [trouble, setTrouble] = useState<StoreError | null>(null);

  // A sign-in nothing came of ends with the form; one that a workspace uses stays.
  const signedIn = useRef<string | null>(null);
  const leaveVisit = () => {
    if (signedIn.current) teams().leaveVisit(signedIn.current).catch(() => undefined);
    signedIn.current = null;
  };
  useEffect(() => leaveVisit, []);

  /** Runs a request. A server that can't be trusted or understood takes over the page; the rest shows in the form. */
  const ask = async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await work();
    } catch (failure) {
      if (!(failure instanceof StoreError) || !["untrusted", "incompatible"].includes(failure.kind)) throw failure;
      setTrouble(failure);
    }
  };

  const look = useSubmit(() =>
    ask(async () => {
      setFound(await teams().look(address.trim()));
    }),
  );
  const open = (at: Visit, id: string) => useModel.getState().enterWorkspace(() => teams().join(at.visit, id));
  const enter = (work: () => Promise<Visit>) =>
    ask(async () => {
      const at = await work();
      signedIn.current = at.visit;
      setVisit(at);
      if (purpose !== "join") return;
      // Straight in when there is nothing to choose. What fails now shows in the list of workspaces.
      const only = at.workspace_id ?? (at.workspaces.length === 1 ? at.workspaces[0].id : null);
      if (only && !copyOf(at.server, only)) await open(at, only);
    });
  const back = () => {
    leaveVisit();
    setTrouble(null);
    setVisit(null);
    if (known) return onBack();
    setFound(null);
  };

  if (trouble) return <ServerTrouble trouble={trouble} server={found?.server ?? serverIn(address)?.server ?? address} onBack={back} />;
  if (visit && purpose === "share") return <ShareForm visit={visit} onBack={back} />;
  if (visit) return <ChooseWorkspace visit={visit} onOpen={(id) => ask(() => open(visit, id))} onBack={back} />;
  if (found) return <WhoYouAre found={found} purpose={purpose} own={Boolean(known)} enter={enter} onBack={back} />;

  const leads = serverIn(address);
  return (
    <EntranceBox key="address" title={purpose === "join" ? "Join a team server" : "Share on a team server"} lead="Ask whoever runs the server for an invite link, or type its address if you have an account there.">
      <form className="setup-choice" onSubmit={look.submit}>
        <TextField label="Server address or invite link" placeholder="tasks.example.com" autoFocus value={address} onChange={setAddress} />
        <div className="server-shown" role="status">
          {leads ? (
            <>
              <p>
                {leads.invite ? "The invite leads to " : "Connects to "}
                <code>{leads.server}</code>
              </p>
              <small>{leads.pinned ? "The link says which certificate the server must have. No other is accepted." : "Nothing is sent before you continue."}</small>
            </>
          ) : (
            <small>{address.trim() ? "That isn't an address or an invite link." : "Nothing is sent before you continue."}</small>
          )}
        </div>
        {look.error}
        <button className="button prominent" disabled={look.busy || !leads}>
          {look.busy ? "Connecting…" : "Continue"}
        </button>
      </form>
      <Back onBack={onBack} />
    </EntranceBox>
  );
}

const Back = ({ onBack, label = "Back", autoFocus }: { onBack(): void; label?: string; autoFocus?: boolean }) => (
  <div className="entrance-buttons">
    <button className="button" autoFocus={autoFocus} onClick={onBack}>
      {label}
    </button>
  </div>
);

/** The server's address, on every form that sends something to it. */
const On = ({ server }: { server: string }) => (
  <p className="server-shown">
    Server: <code>{server}</code>
  </p>
);

/** Why the app won't talk to the server. There is no way past an untrusted one here, on purpose. */
function ServerTrouble({ trouble, server, onBack }: { trouble: StoreError; server: string; onBack(): void }) {
  const untrusted = trouble.kind === "untrusted";
  return (
    <EntranceBox key="trouble" title={untrusted ? "This server can't be trusted" : "This server speaks another version"}>
      <div className="error" role="alert">
        {trouble.message}
      </div>
      <On server={server} />
      <p className="setup-lead">
        {untrusted
          ? "Another computer may be answering in the server's place, or the server was set up anew. OpenBoard didn't connect. Ask whoever runs the server for a new invite link, over a channel you trust."
          : "Update OpenBoard on this computer, or ask whoever runs the server to update it."}
      </p>
      <Back onBack={onBack} autoFocus />
    </EntranceBox>
  );
}

interface WhoProps {
  found: Found;
  purpose: "join" | "share";
  /** The server in this app. */
  own: boolean;
  enter(work: () => Promise<Visit>): Promise<void>;
  onBack(): void;
}

function WhoYouAre({ found, purpose, own, enter, onBack }: WhoProps) {
  const { invite } = found;
  const [has, setHas] = useState(!invite);
  if (found.setup_needed) return <FirstAccount found={found} enter={enter} onBack={onBack} />;
  const title = invite && purpose === "join" ? `Join ${invite.workspace}` : own ? "Sign in to your server" : "Sign in to the server";
  const lead = invite
    ? `${invite.invited_by} invited you. ${MAY[invite.role]}`
    : own
      ? "Use the account you made when you started hosting."
      : "New here? Ask somebody on the team for an invite link.";
  return (
    <EntranceBox key="who" title={title} lead={lead}>
      <On server={found.server} />
      {invite && (
        <div className="segmented" role="radiogroup" aria-label="Your account">
          {[false, true].map((each) => (
            <button key={String(each)} role="radio" aria-checked={has === each} className={`tab${has === each ? " current" : ""}`} onClick={() => setHas(each)}>
              {each ? "I have an account" : "I'm new here"}
            </button>
          ))}
        </div>
      )}
      {has ? <SignIn found={found} enter={enter} /> : <NewAccount found={found} enter={enter} />}
      <Back onBack={onBack} />
    </EntranceBox>
  );
}

function SignIn({ found, enter }: Pick<WhoProps, "found" | "enter">) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // An invite can be refused after the sign-in, which then isn't asked for again.
  const visit = useRef<Visit | null>(null);
  const { busy, error, submit } = useSubmit(() =>
    enter(async () => {
      visit.current ??= await teams().signIn(found, email.trim(), password);
      return found.invite ? teams().acceptInvite(visit.current.visit, found.invite.token) : visit.current;
    }),
  );
  return (
    <form className="setup-choice" onSubmit={submit}>
      <TextField label="Email" type="email" autoComplete="username" autoFocus value={email} onChange={(value) => ((visit.current = null), setEmail(value))} />
      <PasswordField label="Password" autoComplete="current-password" value={password} onChange={(value) => ((visit.current = null), setPassword(value))} />
      {error}
      <button className="button prominent" disabled={busy}>
        {busy ? "Signing in…" : found.invite ? "Sign in and join" : "Sign in"}
      </button>
    </form>
  );
}

function NewAccount({ found, enter }: Pick<WhoProps, "found" | "enter">) {
  const [person, setPerson] = useState(NOBODY);
  const { busy, error, submit } = useSubmit(() => enter(() => teams().signUp(found, found.invite!.token, accountOf(person))));
  return (
    <form className="setup-choice" onSubmit={submit}>
      <PersonFields autoFocus person={person} onChange={setPerson} />
      {error}
      <button className="button prominent" disabled={busy}>
        {busy ? "Creating your account…" : "Create account and join"}
      </button>
    </form>
  );
}

/** A server nobody has set up yet. */
function FirstAccount({ found, enter, onBack }: Pick<WhoProps, "found" | "enter" | "onBack">) {
  const [code, setCode] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [person, setPerson] = useState(NOBODY);
  const { busy, error, submit } = useSubmit(() => enter(() => teams().setUp(found, { ...accountOf(person), code: code.trim(), workspace: workspace.trim() })));
  return (
    <EntranceBox key="first" title="Set up your server" lead="This server has no accounts yet. The first one owns the first workspace and can create more.">
      <On server={found.server} />
      <form className="setup-choice" onSubmit={submit}>
        <TextField label="Setup code" autoFocus hint="It is in the server's log, printed each time the server starts." value={code} onChange={setCode} />
        <PersonFields person={person} onChange={setPerson} />
        <TextField label="Workspace name" placeholder="Your team's name" value={workspace} onChange={setWorkspace} />
        {error}
        <button className="button prominent" disabled={busy}>
          {busy ? "Setting up…" : "Create account and workspace"}
        </button>
      </form>
      <Back onBack={onBack} />
    </EntranceBox>
  );
}

/** The workspace on this computer that is a copy of the server's, if there is one. */
const copyOf = (server: string, id: string) => useModel.getState().workspaces?.workspaces.find((each) => each.server === server && each.workspace_id === id);

function ChooseWorkspace({ visit, onOpen, onBack }: { visit: Visit; onOpen(id: string): Promise<unknown>; onBack(): void }) {
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const choose = async (id: string) => {
    setOpening(id);
    setError(null);
    const copy = copyOf(visit.server, id);
    try {
      if (copy) await useModel.getState().openWorkspace(copy.id);
      else await onOpen(id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
    setOpening(null);
  };
  const some = visit.workspaces.length > 0;
  return (
    <EntranceBox
      key="choose"
      title={some ? "Choose a workspace" : "No workspace yet"}
      lead={some ? "A copy of it is kept on this computer, so it works offline." : "You are signed in, but in no workspace. Ask an owner or admin of one for an invite link."}
    >
      <On server={visit.server} />
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      {some && (
        <ul className="workspace-choices" aria-label="Workspaces">
          {visit.workspaces.map((each, index) => (
            <li key={each.id}>
              <button className="button" autoFocus={index === 0} disabled={opening !== null} onClick={() => choose(each.id)}>
                <span>{each.name}</span>
                <small>{opening === each.id ? "Opening…" : copyOf(visit.server, each.id) ? "Already on this computer" : ROLE_NAMES[each.role]}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Back onBack={onBack} autoFocus={!some} />
      <p className="setup-lead entrance-who">Signed in as {visit.user.email}.</p>
    </EntranceBox>
  );
}

const count = (number: number, thing: string) => `${number} ${thing}${number === 1 ? "" : "s"}`;

/** What of a workspace goes to a server, before it goes. */
export function SharedFacts() {
  const projects = useModel((state) => state.projects.length);
  return (
    <ul className="facts">
      <li>{projects ? `Its ${count(projects, "project")}, archived ones too,` : "It"} and all their History go to the server.</li>
      <li>Everybody you invite can see them, and members can change them.</li>
      <li>Connectors, repository folders and backups stay on this computer.</li>
    </ul>
  );
}

function ShareForm({ visit, onBack }: { visit: Visit; onBack(): void }) {
  const current = useModel((state) => openWorkspace(state)?.name ?? "");
  const { enterWorkspace, present } = useModel.getState();
  const [name, setName] = useState(current);
  const { busy, error, submit } = useSubmit(async () => {
    await enterWorkspace(() => teams().share(visit.visit, name.trim()));
    present({ kind: "firstInvite" });
  });
  if (!visit.can_create) {
    return (
      <EntranceBox key="refused" title="You can't create workspaces there" lead="Only an administrator of the server can. Ask them to share it, or for an account that may.">
        <On server={visit.server} />
        <Back onBack={onBack} autoFocus />
        <p className="setup-lead entrance-who">Signed in as {visit.user.email}.</p>
      </EntranceBox>
    );
  }
  return (
    <EntranceBox key="share" title={`Share ${current}`} lead="It moves to the server, and a synced copy stays here.">
      <On server={visit.server} />
      <SharedFacts />
      <form className="setup-choice" onSubmit={submit}>
        <TextField label="Workspace name" autoFocus value={name} onChange={setName} />
        {error}
        <button className="button prominent" disabled={busy}>
          {busy ? "Uploading…" : "Share workspace"}
        </button>
      </form>
      {!busy && <Back onBack={onBack} />}
      <p className="setup-lead entrance-who">Signed in as {visit.user.email}.</p>
    </EntranceBox>
  );
}
