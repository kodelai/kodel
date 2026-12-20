/** @jsxImportSource preact */
/**
 * Signing in to a Kodel Server: the person gives its address, the app opens the server's sign-in page in their
 * browser and waits for it to come back (Rust's `server_sign_in`); the server then is one more node of the app.
 */
import { useEffect, useState } from "preact/hooks";
import {
  type CommandError,
  isCommandError,
  type NodesAnswer,
  serverSignIn,
  serverSignInCancel,
} from "../bridge.ts";

/** What a failed sign-in tells the person. */
export function signInError(e: unknown): string | undefined {
  const error: CommandError = isCommandError(e) ? e : { code: "BRIDGE_ERROR", message: String(e) };
  switch (error.code) {
    case "DECLINED":
      return undefined;
    case "BAD_NODE_ADDRESS":
    case "SERVER_SIGN_IN_FAILED":
    case "SERVER_API_MISMATCH":
      return error.message;
    case "SERVER_SIGN_IN_REFUSED":
      return "The server did not let the app in. Sign in again and allow access.";
    case "NODE_UNREACHABLE":
    case "NODE_TIMEOUT":
      return `Nothing answers at that address: ${error.message}`;
    case "OPEN_FAILED":
      return `The browser could not be opened: ${error.message}`;
    default:
      return `${error.code}: ${error.message}`;
  }
}

export function ServerSignIn(props: {
  onSignedIn(list: NodesAnswer): void;
  onCancel(): void;
  /** An address to start with: a server signed in to before. */
  address?: string;
  /** Sign in through `signIn` instead of the shell (tests). */
  signIn?(address: string, name?: string): Promise<NodesAnswer>;
}) {
  const [address, setAddress] = useState(props.address ?? "");
  const [name, setName] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | undefined>();
  // A sign-in left behind (the screen closed) is stopped, so its loopback port does not wait for ten minutes.
  useEffect(() => () => void serverSignInCancel().catch(() => undefined), []);
  const submit = async (e: Event) => {
    e.preventDefault();
    setWaiting(true);
    setError(undefined);
    try {
      const signIn = props.signIn ?? serverSignIn;
      props.onSignedIn(await signIn(address.trim(), name.trim() || undefined));
    } catch (err) {
      setError(signInError(err));
    } finally {
      setWaiting(false);
    }
  };
  return (
    <form
      class="ws-ap node-pair server-sign-in"
      id="server-sign-in"
      onSubmit={(e) => void submit(e)}
    >
      <div class="ws-ap-top">
        <h1>Sign in to Kodel Server</h1>
      </div>
      <span class="ws-ap-lbl">
        Your team's projects and runs open here beside your own nodes. The sign-in happens in your
        browser.
      </span>
      <label class="ws-ap-field">
        <span class="ws-ap-lbl">Server address</span>
        <input
          id="server-sign-in-address"
          class="ws-ap-input"
          value={address}
          placeholder="https://kodel.example.com"
          autocomplete="off"
          spellcheck={false}
          disabled={waiting}
          onInput={(e) => setAddress((e.target as HTMLInputElement).value)}
        />
      </label>
      <label class="ws-ap-field">
        <span class="ws-ap-lbl">Name in this app</span>
        <input
          id="server-sign-in-name"
          class="ws-ap-input"
          value={name}
          placeholder="the organisation's name"
          disabled={waiting}
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
        />
      </label>
      {waiting ? (
        <p class="server-sign-in-wait" id="server-sign-in-wait">
          Finish signing in in your browser. This window opens the server when you are done.
        </p>
      ) : null}
      {error ? (
        <p class="bad" id="server-sign-in-error">
          {error}
        </p>
      ) : null}
      <div class="ws-ap-acts">
        <span class="ws-faint node-pair-hint">
          Signing out here ends this sign-in on the server.
        </span>
        <span class="node-pair-btns">
          <button
            type="button"
            class="ws-btn"
            id="server-sign-in-cancel"
            onClick={() => {
              if (waiting) void serverSignInCancel();
              else props.onCancel();
            }}
          >
            {waiting ? "Stop" : "Cancel"}
          </button>
          <button
            type="submit"
            class="ws-btn primary"
            id="server-sign-in-submit"
            disabled={waiting || address.trim() === ""}
            title={address.trim() === "" ? "Enter the server's address" : undefined}
          >
            {waiting ? "Waiting for the browser…" : "Sign in"}
          </button>
        </span>
      </div>
    </form>
  );
}
