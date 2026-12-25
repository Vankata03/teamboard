import { useEffect, useRef, useState } from "react";
import { Grant, Invite, Member, ProjectRole, Role } from "../backend/types";
import { copyText } from "../clipboard";
import { server, useModel } from "../model";
import { roleOf } from "../permissions";
import { loadMembers, refreshAccess } from "../session";
import { Modal } from "./Dialogs";

export const ROLE_NAMES: Record<Role, string> = { owner: "Owner", admin: "Admin", member: "Member", viewer: "Viewer" };
const ROLES: Role[] = ["owner", "admin", "member", "viewer"];
const INVITE_DAYS = [1, 7, 14, 30];

/** Only an owner makes, changes or removes owners and admins. */
const mayGive = (mine: Role | undefined): Role[] => (mine === "owner" ? ROLES : mine === "admin" ? ["member", "viewer"] : []);

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/**
 * Who is in the workspace. Everybody sees the list and can leave; admins also change roles, narrow
 * somebody's access to single projects, remove members, and invite people with a link.
 */
export function MembersDialog() {
  const model = useModel();
  const { me, members, may, present, workspaces } = model;
  const workspace = workspaces?.workspaces.find((each) => each.id === workspaces.current);
  const manages = may("manageWorkspace");
  const [grants, setGrants] = useState<Grant[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = workspace?.id;

  /** Runs a change, then reads members and roles again: this user's own may be what changed. */
  const change = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await refreshAccess(false);
      await loadMembers();
      if (id && useModel.getState().may("manageWorkspace") && useModel.getState().workspaces?.current === id) setGrants(await server!.grants(id));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      await loadMembers();
    }
    setBusy(false);
  };
  useEffect(() => {
    void change(async () => undefined);
    // Once, when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!workspace || !me) return null;
  const ordered = [...members].sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role) || a.name.localeCompare(b.name));
  return (
    <Modal title={`Members of ${workspace.name}`} className="members-dialog">
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <ul className="manage-list" aria-label="Members">
        {ordered.map((member) => (
          <MemberRow key={member.user_id} member={member} own={member.user_id === me.user.id} mine={roleOf(model)} workspaceId={workspace.id} grants={grants.filter((grant) => grant.user_id === member.user_id)} busy={busy} change={change} />
        ))}
      </ul>
      {manages && <Invites workspaceId={workspace.id} />}
      <div className="dialog-buttons">
        <button className="button prominent" onClick={() => present(null)}>
          Done
        </button>
      </div>
    </Modal>
  );
}

interface RowProps {
  member: Member;
  /** The signed-in user's own row. */
  own: boolean;
  mine: Role | undefined;
  workspaceId: string;
  grants: Grant[];
  busy: boolean;
  change(work: () => Promise<unknown>): Promise<void>;
}

function MemberRow({ member, own, mine, workspaceId, grants, busy, change }: RowProps) {
  const [asking, setAsking] = useState(false);
  const [showing, setShowing] = useState(false);
  const gives = mayGive(mine);
  const manages = gives.includes(member.role);
  const narrowed = member.role === "member" || member.role === "viewer";
  return (
    <li className="member" aria-label={member.name}>
      <div className="manage-row">
        <span className="manage-name member-name">
          {member.name}
          {own && " (you)"}
          <small>
            {member.email} · {member.handle}
          </small>
        </span>
        {asking ? (
          <>
            <small>{own ? "Leave this workspace?" : `Remove ${member.name}?`}</small>
            <button className="button small destructive" autoFocus disabled={busy} onClick={() => change(() => server!.removeMember(workspaceId, member.user_id))}>
              {own ? "Leave now" : "Remove now"}
            </button>
            <button className="button small" onClick={() => setAsking(false)}>
              Keep
            </button>
          </>
        ) : (
          <>
            {manages && narrowed && (
              <button className="button small" aria-expanded={showing} aria-label={`Project access of ${member.name}`} onClick={() => setShowing(!showing)}>
                Projects{grants.length > 0 && ` · ${grants.length}`}
              </button>
            )}
            {manages ? (
              <select aria-label={`Role of ${member.name}`} value={member.role} disabled={busy} onChange={(event) => change(() => server!.setRole(workspaceId, member.user_id, event.target.value as Role))}>
                {gives.map((role) => (
                  <option key={role} value={role}>
                    {ROLE_NAMES[role]}
                  </option>
                ))}
              </select>
            ) : (
              <span className="member-role">{ROLE_NAMES[member.role]}</span>
            )}
            {(own || manages) && (
              <button className="button small" aria-label={own ? "Leave the workspace" : `Remove ${member.name}`} onClick={() => setAsking(true)}>
                {own ? "Leave…" : "Remove…"}
              </button>
            )}
          </>
        )}
      </div>
      {showing && manages && narrowed && <ProjectAccess member={member} workspaceId={workspaceId} grants={grants} busy={busy} change={change} />}
    </li>
  );
}

const ACCESS: Record<ProjectRole, string> = { member: "Can edit", viewer: "Can view", none: "No access" };

/** A grant narrows the role in one project and never widens it, so only narrower choices show. */
function ProjectAccess({ member, workspaceId, grants, busy, change }: Omit<RowProps, "own" | "mine">) {
  const projects = useModel((state) => state.projects);
  const own = member.role === "viewer" ? "viewer" : "member";
  const narrower: ProjectRole[] = own === "viewer" ? ["none"] : ["viewer", "none"];
  return (
    <ul className="member-projects" aria-label={`Project access of ${member.name}`}>
      {projects.map((project) => {
        const granted = grants.find((grant) => grant.project_id === project.id)?.role;
        return (
          <li key={project.id}>
            <span>{project.name}</span>
            <select
              aria-label={`${member.name} in ${project.name}`}
              value={granted && narrower.includes(granted) ? granted : ""}
              disabled={busy}
              onChange={(event) => change(() => server!.setGrant(workspaceId, member.user_id, project.id, (event.target.value || null) as ProjectRole | null))}
            >
              <option value="">
                {ACCESS[own]} (as {ROLE_NAMES[member.role].toLowerCase()})
              </option>
              {narrower.map((role) => (
                <option key={role} value={role}>
                  {ACCESS[role]}
                </option>
              ))}
            </select>
          </li>
        );
      })}
      {projects.length === 0 && <li className="empty">No projects yet.</li>}
    </ul>
  );
}

/** Invite links: make one and copy it, and take back those nobody has used yet. */
function Invites({ workspaceId }: { workspaceId: string }) {
  const mine = useModel(roleOf);
  const members = useModel((state) => state.members);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [role, setRole] = useState<Role>("member");
  const [days, setDays] = useState(7);
  const [made, setMade] = useState<{ id: string; link: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const link = useRef<HTMLInputElement>(null);

  const attempt = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      setInvites(await server!.invites(workspaceId));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
    setBusy(false);
  };
  useEffect(() => {
    void attempt(async () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);
  // The link is what comes next: ready to copy with the keys too.
  useEffect(() => link.current?.select(), [made]);

  const create = () =>
    attempt(async () => {
      const { invite, link } = await server!.createInvite(workspaceId, role, days);
      setCopied(false);
      setMade({ id: invite.id, link });
    });
  const copy = () =>
    attempt(async () => {
      await copyText(made!.link);
      setCopied(true);
    });
  const revoke = (id: string) =>
    attempt(async () => {
      await server!.revokeInvite(workspaceId, id);
      if (made?.id === id) setMade(null);
    });
  /** Who made it, however the server names them. */
  const maker = (by: string) => members.find((member) => member.user_id === by || member.handle === by)?.name ?? by;

  return (
    <section className="invites" aria-label="Invites">
      <h3>Invite somebody</h3>
      <div className="invite-form">
        <label className="field">
          <span>Role</span>
          <select value={role} onChange={(event) => setRole(event.target.value as Role)}>
            {mayGive(mine).map((each) => (
              <option key={each} value={each}>
                {ROLE_NAMES[each]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Works for</span>
          <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
            {INVITE_DAYS.map((each) => (
              <option key={each} value={each}>
                {each} day{each === 1 ? "" : "s"}
              </option>
            ))}
          </select>
        </label>
        <button className="button" disabled={busy} onClick={create}>
          Create link
        </button>
      </div>
      {made && (
        <div className="field">
          <label htmlFor="invite-link">Invite link</label>
          <span className="field-with-button">
            <input id="invite-link" ref={link} readOnly value={made.link} aria-describedby="invite-link-hint" onFocus={(event) => event.target.select()} />
            <button className="button small" onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </button>
          </span>
          <small id="invite-link-hint">Send it to one person. It works once, and it isn't shown again.</small>
        </div>
      )}
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      {invites.length > 0 && (
        <ul className="manage-list" aria-label="Open invites">
          {invites.map((invite) => (
            <li key={invite.id} className="manage-row">
              <span className="manage-name member-name">
                {ROLE_NAMES[invite.role]}
                <small>
                  From {maker(invite.created_by)}, works until {day(invite.expires_at)}
                </small>
              </span>
              <button className="button small" aria-label={`Revoke the ${ROLE_NAMES[invite.role].toLowerCase()} invite that works until ${day(invite.expires_at)}`} disabled={busy} onClick={() => revoke(invite.id)}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
