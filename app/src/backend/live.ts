import { LiveEvents } from "./backend";

// A workspace's live connection to the team server (docs/architecture/SERVER-API.md, "Live
// updates"). It carries only revision numbers, so a missed message costs nothing: after a break the
// client reads everything it shows again.

const FIRST_WAIT_MS = 500;
const LONGEST_WAIT_MS = 30_000;
/** A connection that takes longer to open won't. */
const OPENING_MS = 15_000;

/** Half of the wait is random, so the clients of a restarted server don't all come back at once. */
const waitBefore = (attempt: number) => Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** attempt) * (0.5 + Math.random() / 2);

/** Keeps a connection to `address` open until `stop`; it tries again by itself after a break. */
export function listen(address: string, heard: (revision: number) => void, events: LiveEvents): { stop(): void; retryNow(): void } {
  let socket: WebSocket | null = null;
  let timer = 0;
  let attempt = 0;
  let stopped = false;
  let before = false;
  /** The last try never opened. A browser doesn't say why, so the reason is asked for before the next. */
  let refused = false;

  const connect = async () => {
    window.clearTimeout(timer);
    if (stopped || socket) return;
    if (refused) {
      refused = false;
      const may = await events.mayRetry().catch(() => true);
      if (stopped || socket) return;
      if (!may) return stop();
    }
    const opening = new WebSocket(address);
    socket = opening;
    let opened = false;
    const tooLong = window.setTimeout(() => !opened && drop(opening), OPENING_MS);
    opening.onopen = () => {
      opened = true;
      window.clearTimeout(tooLong);
      if (opening !== socket) return;
      events.connected(before);
      before = true;
    };
    opening.onmessage = (message) => {
      if (opening !== socket) return;
      attempt = 0;
      try {
        heard(Number(JSON.parse(message.data).revision) || 0);
      } catch {
        // Something newer than this client; what it can do is look again.
      }
      events.changed();
    };
    opening.onclose = ({ code }) => {
      window.clearTimeout(tooLong);
      if (opening !== socket) return;
      if (code === 4401 || code === 4403) {
        stop();
        events.ended(code === 4401 ? "signed_out" : "not_a_member");
        return;
      }
      refused = !opened;
      lost();
    };
  };

  function lost() {
    socket = null;
    events.disconnected();
    window.clearTimeout(timer);
    timer = window.setTimeout(connect, waitBefore(attempt++));
  }

  /** Gives up on a connection without waiting for its own close, which can take minutes. */
  function drop(which: WebSocket) {
    if (which !== socket) return;
    refused = true;
    lost();
    which.close();
  }

  const online = () => {
    attempt = 0;
    void connect();
  };
  const offline = () => socket && drop(socket);
  window.addEventListener("online", online);
  window.addEventListener("offline", offline);

  function stop() {
    stopped = true;
    window.clearTimeout(timer);
    window.removeEventListener("online", online);
    window.removeEventListener("offline", offline);
    const last = socket;
    socket = null;
    last?.close();
  }

  void connect();
  return { stop, retryNow: online };
}
