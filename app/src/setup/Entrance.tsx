import { useState } from "react";
import { useKeptFocus } from "../components/focus";
import { DRAG_REGION } from "../window";
import { AppMark } from "../icons/AppMark";
import { Gate, useModel } from "../model";
import { enter, refreshAccess, setUp, signIn, signOut } from "../session";
import { accountOf, NOBODY, PasswordField, PersonFields, TextField, useSubmit } from "./fields";
import { Join } from "./Join";

// What a browser shows before the app: sign-in, the first account of a fresh server, an invite, and
// a user without a workspace. They stand where the desktop app's first-run setup does.

export function Entrance({ gate }: { gate: Gate }) {
  if (gate.kind === "starting") return <div className="window" />;
  if (gate.kind === "unreachable") return <Unreachable />;
  if (gate.kind === "setUp") return <FirstAccount />;
  if (gate.kind === "join") return <Join key={gate.token} token={gate.token} />;
  return <SignIn ended={gate.ended} />;
}

/** The app's mark, a heading, and one form or question under it. */
export function EntranceBox({ title, lead, children }: { title: string; lead?: React.ReactNode; children: React.ReactNode }) {
  const main = useKeptFocus<HTMLElement>();
  return (
    <main ref={main} tabIndex={-1} className="setup entrance" {...DRAG_REGION}>
      <div className="setup-box">
        <AppMark />
        <h1>{title}</h1>
        {lead && <p className="setup-lead">{lead}</p>}
        {children}
      </div>
    </main>
  );
}

export function SignInForm({ email: known = "", submit: label = "Sign in" }: { email?: string; submit?: string }) {
  const [email, setEmail] = useState(known);
  const [password, setPassword] = useState("");
  const { busy, error, submit } = useSubmit(() => signIn(email.trim(), password));
  return (
    <form className="setup-choice" onSubmit={submit}>
      <TextField label="Email" type="email" autoComplete="username" autoFocus={!known} value={email} onChange={setEmail} />
      <PasswordField label="Password" autoComplete="current-password" autoFocus={Boolean(known)} value={password} onChange={setPassword} />
      {error}
      <button className="button prominent" disabled={busy}>
        {label}
      </button>
    </form>
  );
}

function SignIn({ ended }: { ended?: boolean }) {
  const me = useModel((state) => state.me);
  return (
    <EntranceBox
      title={ended ? "Sign in again" : "Sign in to OpenBoard"}
      lead={ended ? "Your session ended. What you had open is still here." : "New here? Ask somebody on the team for an invite link."}
    >
      <SignInForm email={ended ? me?.user.email : undefined} />
    </EntranceBox>
  );
}

function FirstAccount() {
  const [code, setCode] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [person, setPerson] = useState(NOBODY);
  const { busy, error, submit } = useSubmit(() => setUp({ ...accountOf(person), code: code.trim(), workspace: workspace.trim() }));
  return (
    <EntranceBox title="Set up your server" lead="This server has no accounts yet. The first one owns the first workspace and can create more.">
      <form className="setup-choice" onSubmit={submit}>
        <TextField label="Setup code" autoFocus hint="It is in the server's log, printed each time the server starts." value={code} onChange={setCode} />
        <PersonFields person={person} onChange={setPerson} />
        <TextField label="Workspace name" placeholder="Your team's name" value={workspace} onChange={setWorkspace} />
        {error}
        <button className="button prominent" disabled={busy}>
          Create account and workspace
        </button>
      </form>
    </EntranceBox>
  );
}

function Unreachable() {
  const { busy, submit } = useSubmit(enter);
  return (
    <EntranceBox title="Can't reach the server" lead="It may be restarting, or this computer may be offline.">
      <form onSubmit={submit}>
        <button className="button prominent" autoFocus disabled={busy}>
          Try again
        </button>
      </form>
    </EntranceBox>
  );
}

/** Signed in, but in no workspace: a new account's last invite was revoked, or they were removed. */
export function NoWorkspace() {
  const { me, error, may, createWorkspace, start } = useModel();
  const [name, setName] = useState("");
  const create = useSubmit(() => createWorkspace(name.trim()));
  const look = useSubmit(async () => {
    await refreshAccess();
    await start();
  });
  const leave = useSubmit(signOut);
  const creates = may("createWorkspace");
  return (
    <EntranceBox title="No workspace yet" lead={creates ? "Create one, or open an invite link to join one." : "Ask an owner or admin of a workspace for an invite link, then open it in this browser."}>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      {creates && (
        <form className="setup-choice" onSubmit={create.submit}>
          <TextField label="Workspace name" autoFocus placeholder="Your team's name" value={name} onChange={setName} />
          <button className="button prominent" disabled={create.busy}>
            Create workspace
          </button>
        </form>
      )}
      <div className="entrance-buttons">
        <button className="button" autoFocus={!creates} disabled={look.busy} onClick={look.submit}>
          Check again
        </button>
        <button className="button" disabled={leave.busy} onClick={leave.submit}>
          Sign out
        </button>
      </div>
      {look.error || leave.error}
      {me && <p className="setup-lead entrance-who">Signed in as {me.user.email}.</p>}
    </EntranceBox>
  );
}
