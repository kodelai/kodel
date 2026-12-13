/** @jsxImportSource preact */
/**
 * The sign-in of a plugin to its own service, in the plugin's card (TASK-DRME, `docs/plugins.md`, "A sign-in of a
 * plugin's own"): whether you are signed in, and the action that changes it. Signing in opens the service in the
 * browser; the service sends the browser back to the node, which keeps the tokens. When the browser cannot reach the
 * node (a node on another machine), the address it shows is pasted here to finish.
 */
import type { PluginSignInView } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { signInLine } from "./plugins-model";
import { PLAIN_TEXT } from "./prompt";

export interface SignInActions {
  /** Starts a sign-in: the address to open, or the error to show. */
  start(name: string): Promise<{ url: string } | { error: string }>;
  /** Finishes one with the address the browser showed; the error, if any. */
  finish(name: string, address: string): Promise<string | undefined>;
  signOut(name: string): Promise<string | undefined>;
  /** Reads the card again: the browser may have finished the sign-in by itself. */
  refresh(): Promise<void>;
}

/** One row of a sign-in: a notice that asks to sign in, or the line that says you are. */
export function PluginSignIn(props: {
  sign: PluginSignInView;
  busy: boolean;
  actions: SignInActions;
  notice: (tone: "bad" | "wait", children: ComponentChildren) => ComponentChildren;
}) {
  const s = props.sign;
  const [url, setUrl] = useState<string | undefined>(undefined);
  const [pasted, setPasted] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [working, setWorking] = useState(false);
  const busy = props.busy || working;
  const line = signInLine(s);

  const act = async (work: () => Promise<string | undefined>) => {
    setWorking(true);
    setError(undefined);
    try {
      setError(await work());
    } finally {
      setWorking(false);
    }
  };

  if (s.connected && s.expired !== true) {
    return (
      <div class="ws-src-field" data-sign-in={s.name} data-signed-in="true">
        <div class="ws-src-label">
          <span>Sign-in</span>
        </div>
        <div class="ws-src-ctl ws-src-signin">
          <span>{line}</span>
          <button
            type="button"
            class="ws-btn quiet"
            disabled={busy}
            onClick={() => void act(() => props.actions.signOut(s.name))}
          >
            Sign out
          </button>
          {error ? <span class="ws-bad">{error}</span> : null}
        </div>
      </div>
    );
  }

  return (
    <div data-sign-in={s.name} data-signed-in="false">
      {props.notice(
        s.expired === true ? "bad" : "wait",
        <div class="ws-src-signin-ask">
          <span>{line}</span>
          {url === undefined ? (
            <button
              type="button"
              class="ws-btn primary"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const r = await props.actions.start(s.name);
                  if ("error" in r) return r.error;
                  setUrl(r.url);
                  return undefined;
                })
              }
            >
              {s.expired === true ? `Sign in to ${s.label} again` : `Sign in to ${s.label}`}
            </button>
          ) : (
            <div class="ws-src-signin-steps">
              <p>
                Open {s.label}, allow Kodel there, then come back. The browser returns to Kodel by
                itself.
              </p>
              <div class="ws-src-acts">
                <a class="ws-btn primary" href={url} target="_blank" rel="noopener noreferrer">
                  Open {s.label}
                </a>
                <button
                  type="button"
                  class="ws-btn"
                  disabled={busy}
                  onClick={() => void act(async () => (await props.actions.refresh(), undefined))}
                >
                  I allowed it
                </button>
              </div>
              <label class="ws-src-signin-paste">
                <span>
                  The browser shows an error page after you allowed Kodel? Paste its address here:
                </span>
                <input
                  class="ws-ap-input ws-src-input"
                  aria-label="The address the browser shows"
                  placeholder="http://127.0.0.1:4317/v1/oauth/callback?code=…"
                  value={pasted}
                  {...PLAIN_TEXT}
                  onInput={(e) => setPasted((e.target as HTMLInputElement).value)}
                />
              </label>
              <div class="ws-src-acts">
                <button
                  type="button"
                  class="ws-btn"
                  disabled={busy || pasted.trim() === ""}
                  title={pasted.trim() === "" ? "Paste the address first" : undefined}
                  onClick={() =>
                    void act(async () => {
                      const failed = await props.actions.finish(s.name, pasted.trim());
                      if (failed === undefined) {
                        setUrl(undefined);
                        setPasted("");
                      }
                      return failed;
                    })
                  }
                >
                  Finish signing in
                </button>
              </div>
            </div>
          )}
          {error ? <span class="ws-bad">{error}</span> : null}
        </div>,
      )}
    </div>
  );
}
