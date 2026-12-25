import { useEffect, useState } from "react";
import { InviteOffer, StoreError } from "../backend/types";
import { ROLE_NAMES } from "../components/MembersDialog";
import { server, useModel } from "../model";
import { enter, join, leaveInvite } from "../session";
import { EntranceBox, SignInForm } from "./Entrance";
import { accountOf, NOBODY, PersonFields, useSubmit } from "./fields";

const MAY: Record<InviteOffer["role"], string> = {
  owner: "You'll be an owner: you can do everything, and manage admins and other owners.",
  admin: "You'll be an admin: you can change everything and manage members.",
  member: "You'll be a member: you can change projects and work items.",
  viewer: "You'll be a viewer: you can read everything and change nothing.",
};

/** An invite link: what it's for, then a new account, a sign-in, or one button for a signed-in user. */
export function Join({ token }: { token: string }) {
  const me = useModel((state) => state.me);
  const [offer, setOffer] = useState<InviteOffer | null>(null);
  const [failure, setFailure] = useState<StoreError | null>(null);
  const [has, setHas] = useState(false);
  const [person, setPerson] = useState(NOBODY);

  const look = () => {
    setFailure(null);
    server!.lookAtInvite(token).then(setOffer, setFailure);
  };
  useEffect(look, [token]);

  const accept = useSubmit(async () => {
    try {
      await join(await server!.acceptInvite(token));
    } catch (failure) {
      // The session ended meanwhile: the sign-in form comes back, with the invite kept.
      if (failure instanceof StoreError && failure.kind === "signed_out") return enter();
      throw failure;
    }
  });
  const create = useSubmit(async () => join(await server!.joinWithInvite({ ...accountOf(person), token })));

  if (failure) {
    const offline = failure.kind === "offline";
    return (
      <EntranceBox title={offline ? "Can't reach the server" : "This invite doesn't work"} lead={offline ? "It may be restarting, or this computer may be offline." : `${failure.message} Ask for a new link: each one works once and only for a time.`}>
        <div className="entrance-buttons">
          {offline && (
            <button className="button prominent" autoFocus onClick={look}>
              Try again
            </button>
          )}
          <button className="button" autoFocus={!offline} onClick={leaveInvite}>
            {me ? "Back to your workspaces" : "Sign in instead"}
          </button>
        </div>
      </EntranceBox>
    );
  }
  if (!offer) return <div className="window" />;
  const title = `Join ${offer.workspace}`;
  const lead = `${offer.invited_by} invited you. ${MAY[offer.role] ?? ROLE_NAMES[offer.role] ?? ""}`;

  if (me) {
    return (
      <EntranceBox title={title} lead={lead}>
        <form className="setup-choice" onSubmit={accept.submit}>
          <p>
            You are signed in as {me.user.name} ({me.user.email}).
          </p>
          {accept.error}
          <button className="button prominent" autoFocus disabled={accept.busy}>
            Join as {me.user.name}
          </button>
        </form>
        <div className="entrance-buttons">
          <button className="button" onClick={leaveInvite}>
            Not now
          </button>
        </div>
      </EntranceBox>
    );
  }
  return (
    <EntranceBox title={title} lead={lead}>
      <div className="segmented" role="radiogroup" aria-label="Your account">
        {[false, true].map((each) => (
          <button key={String(each)} role="radio" aria-checked={has === each} className={`tab${has === each ? " current" : ""}`} onClick={() => setHas(each)}>
            {each ? "I have an account" : "I'm new here"}
          </button>
        ))}
      </div>
      {has ? (
        <SignInForm submit="Sign in and continue" />
      ) : (
        <form className="setup-choice" onSubmit={create.submit}>
          <PersonFields autoFocus person={person} onChange={setPerson} />
          {create.error}
          <button className="button prominent" disabled={create.busy}>
            Create account and join
          </button>
        </form>
      )}
    </EntranceBox>
  );
}
