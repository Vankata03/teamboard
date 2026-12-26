import { FormEvent, useId, useState } from "react";

// What the account forms share.

const intoView = (element: HTMLElement | null) => element?.scrollIntoView({ block: "nearest" });

/** Runs a form: busy while it works, and what went wrong as an element to show, read out at once. */
export function useSubmit(work: () => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await work();
    } catch (failure) {
      setMessage(failure instanceof Error ? failure.message : String(failure));
    }
    setBusy(false);
  };
  const error = message && (
    <div ref={intoView} className="error" role="alert">
      {message}
    </div>
  );
  return { busy, error, submit };
}

interface PasswordProps {
  label: string;
  autoComplete?: "current-password" | "new-password";
  value: string;
  minLength?: number;
  hint?: string;
  autoFocus?: boolean;
  onChange(value: string): void;
}

/** A password, with a button that shows it: nobody can check what they typed otherwise. */
export function PasswordField({ label, autoComplete, value, minLength, hint, autoFocus, onChange }: PasswordProps) {
  const id = useId();
  const [shown, setShown] = useState(false);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <span className="field-with-button">
        <input
          id={id}
          type={shown ? "text" : "password"}
          required
          autoFocus={autoFocus}
          autoComplete={autoComplete}
          minLength={minLength}
          aria-describedby={hint ? `${id}-hint` : undefined}
          spellCheck={false}
          autoCapitalize="none"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        <button type="button" className="button small" aria-pressed={shown} aria-label={`Show the ${label.toLowerCase()}`} onClick={() => setShown(!shown)}>
          {shown ? "Hide" : "Show"}
        </button>
      </span>
      {hint && <small id={`${id}-hint`}>{hint}</small>}
    </div>
  );
}

export const NewPasswordField = (props: Omit<PasswordProps, "autoComplete" | "minLength" | "hint">) => (
  <PasswordField {...props} autoComplete="new-password" minLength={10} hint="At least 10 characters." />
);

interface TextProps {
  label: string;
  value: string;
  type?: "text" | "email";
  autoComplete?: string;
  hint?: string;
  placeholder?: string;
  optional?: boolean;
  autoFocus?: boolean;
  onChange(value: string): void;
}

export function TextField({ label, value, type = "text", autoComplete = "off", hint, placeholder, optional, autoFocus, onChange }: TextProps) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type={type}
        required={!optional}
        autoFocus={autoFocus}
        autoComplete={autoComplete}
        aria-describedby={hint ? `${id}-hint` : undefined}
        placeholder={placeholder}
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint && <small id={`${id}-hint`}>{hint}</small>}
    </div>
  );
}

/** Who a new account is for. */
export interface Person {
  email: string;
  name: string;
  handle: string;
  password: string;
}
export const NOBODY: Person = { email: "", name: "", handle: "", password: "" };
/** What the server takes: an empty handle is left out, and the server makes one from the name. */
export const accountOf = ({ handle, ...person }: Person) => ({ ...person, ...(handle.trim() ? { handle: handle.trim() } : {}) });

/** The fields of a new account, the same for the first one and for one made with an invite. */
export function PersonFields({ person, autoFocus, onChange }: { person: Person; autoFocus?: boolean; onChange(person: Person): void }) {
  const set = (field: keyof Person) => (value: string) => onChange({ ...person, [field]: value });
  return (
    <>
      <TextField label="Your name" autoComplete="name" autoFocus={autoFocus} value={person.name} onChange={set("name")} />
      <TextField label="Email" type="email" autoComplete="username" value={person.email} onChange={set("email")} />
      <NewPasswordField label="Password" value={person.password} onChange={set("password")} />
      <TextField
        label="Handle (optional)"
        optional
        value={person.handle}
        placeholder="Made from your name"
        hint="The short name History keeps for your changes. It can't be changed later."
        onChange={(handle) => set("handle")(handle.toLowerCase())}
      />
    </>
  );
}
