/** @jsxImportSource preact */
/**
 * The node's sandbox in its settings (TASK-8K3T, `docs/sandbox.md`): the mode, the default image and the shared
 * folders as lines of the catalog (a mode the node does not allow is locked, with why behind its (i)); below them,
 * folded, what each mode isolates and whether it works here; then the engines, each signed in for the sandbox from
 * here, with no terminal.
 */
import type { EngineSignInView, NodeSandboxView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { CopyButton, copyText } from "./github-sign-in";
import {
  compareRows,
  engineLine,
  MODE_NAMES,
  MODES,
  pasted,
  signInWays,
} from "./sandbox-settings-model";
import { SettingsForm } from "./settings-form";
import { InfoTip } from "./settings-frame";
import { Fold, Modal } from "./ui";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SandboxSection() {
  const api = useClient();
  const [sandbox, setSandbox] = useState<NodeSandboxView | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [signing, setSigning] = useState<string | undefined>(undefined);
  const [flows, setFlows] = useState<Record<string, EngineSignInView>>({});
  const read = async () => {
    try {
      setSandbox(await api.sandbox());
      setError(undefined);
    } catch (e) {
      setError(messageOf(e));
    }
  };
  useEffect(() => {
    void read();
  }, []);
  return (
    <div id="ws-sandbox">
      <SettingsForm
        scope="node"
        section="sandbox"
        title="Sandbox"
        lead="What the agents of this node may touch on this machine."
      />
      {sandbox?.overridden !== undefined ? (
        <p class="ws-src-notice t-wait" id="ws-sandbox-overridden">
          <span>
            KODEL_SANDBOX={sandbox.overridden} in the node's environment runs it as{" "}
            {MODE_NAMES[sandbox.overridden]}, whatever is chosen here.
          </span>
        </p>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <Fold id="ws-sandbox-compare" folded title="Compare the modes">
        <table class="ws-sandbox-compare" id="ws-sandbox-compare">
          <thead>
            <tr>
              <th />
              {MODES.map((m) => (
                <th key={m} class={sandbox?.mode === m ? "on" : undefined}>
                  {MODE_NAMES[m]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {compareRows(sandbox).map((row) => (
              <tr key={row.label}>
                <th>{row.label}</th>
                {MODES.map((m) => (
                  <td key={m} class={row.bad?.[m] ? "ws-bad" : undefined}>
                    {row.cells[m]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </Fold>
      <section class="ws-set-sec" id="ws-sandbox-engines">
        <h3 class="ws-set-sub">
          Engines in the sandbox
          <InfoTip tip="A sandboxed agent cannot read your own sign-in: each engine is signed in for the sandbox once, on this node." />
        </h3>
        {sandbox === undefined ? (
          <p class="ws-faint">Reading…</p>
        ) : (
          sandbox.engines.map((e) => {
            const line = engineLine(e, flows[e.engine]);
            return (
              <div class="ws-srow ws-rd-row" key={e.engine} data-engine={e.engine}>
                <div class="ws-srow-name">
                  <span
                    class={`ws-dot d-${line.tone === "done" ? "done" : line.tone === "wait" ? "wait" : "fail"}`}
                  />
                  <span>{e.engine}</span>
                </div>
                <div class="ws-srow-val">
                  <span class="ws-rd-found">{line.text}</span>
                  <button
                    type="button"
                    class={`ws-btn${line.tone === "done" ? " quiet" : " primary"}`}
                    onClick={() => setSigning(e.engine)}
                  >
                    {line.action}
                  </button>
                </div>
              </div>
            );
          })
        )}
      </section>
      {signing !== undefined ? (
        <EngineSignInDialog
          engine={signing}
          onFlow={(flow) => setFlows({ ...flows, [flow.engine]: flow })}
          onClose={() => {
            setSigning(undefined);
            void read();
          }}
        />
      ) : null}
    </div>
  );
}

/** How one engine signs in: a device code, a pasted token, or a provider's key. */
function EngineSignInDialog(props: {
  engine: string;
  onFlow(flow: EngineSignInView): void;
  onClose(): void;
}) {
  const api = useClient();
  const ways = signInWays(props.engine);
  const [way, setWay] = useState(ways[0] ?? "device");
  const [flow, setFlow] = useState<EngineSignInView | undefined>(undefined);
  const [text, setText] = useState("");
  const [provider, setProvider] = useState("anthropic");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const take = (f: EngineSignInView) => {
    setFlow(f);
    props.onFlow(f);
  };
  // While a code waits, the node is asked every two seconds whether it was entered.
  useEffect(() => {
    if (flow?.state !== "waiting" && flow?.state !== "starting") return;
    const timer = setInterval(() => {
      void api.engineSignIn(props.engine).then(take, () => undefined);
    }, 2_000);
    return () => clearInterval(timer);
  }, [flow?.state]);
  const start = async () => {
    setBusy(true);
    setError(undefined);
    try {
      take(
        await api.startEngineSignIn(
          props.engine,
          way === "device"
            ? { method: "device" }
            : way === "token"
              ? { method: "token", token: pasted(text) }
              : { method: "key", provider: provider.trim(), key: pasted(text) },
        ),
      );
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const done = flow?.state === "done";
  return (
    <Modal
      usage="engine_sign_in"
      title={`Sign ${props.engine} in for the sandbox`}
      onClose={props.onClose}
      actions={
        <>
          <button type="button" class="ws-btn" onClick={props.onClose}>
            {done ? "Close" : "Cancel"}
          </button>
          {done || flow?.state === "waiting" ? null : (
            <button
              type="button"
              class="ws-btn primary"
              id="ws-engine-sign"
              disabled={busy || (way !== "device" && pasted(text) === "")}
              onClick={() => void start()}
            >
              {way === "device" ? "Get a code" : "Sign in"}
            </button>
          )}
        </>
      }
    >
      {ways.length > 1 && !done ? (
        <fieldset class="ws-seg" aria-label="How">
          <button type="button" aria-pressed={way === "device"} onClick={() => setWay("device")}>
            OpenAI, by a code
          </button>
          <button type="button" aria-pressed={way === "key"} onClick={() => setWay("key")}>
            Another provider, by a key
          </button>
        </fieldset>
      ) : null}
      {done ? (
        <p id="ws-engine-done">{props.engine} is signed in for the sandbox.</p>
      ) : flow?.state === "waiting" && flow.url !== undefined && flow.code !== undefined ? (
        <div class="ws-gh-flow" id="ws-engine-code">
          <p>
            Open{" "}
            <a href={flow.url} target="_blank" rel="noopener noreferrer">
              {flow.url.replace(/^https:\/\//, "")}
            </a>{" "}
            on any device, sign in and enter this code:
          </p>
          <div class="ws-gh-coderow">
            <code class="ws-gh-code ws-mono">{flow.code}</code>
            <CopyButton text={flow.code} id="ws-engine-copy" />
          </div>
          <p class="ws-faint">
            Waiting…
            {flow.expires_at === undefined
              ? ""
              : ` The code works until ${new Date(flow.expires_at).toLocaleTimeString([], { timeStyle: "short" })}.`}
          </p>
          <a
            class="ws-btn primary"
            href={flow.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => void copyText(flow.code ?? "")}
          >
            Open the page
          </a>
        </div>
      ) : way === "device" ? (
        <p class="ws-faint">
          The node runs{" "}
          {props.engine === "codex"
            ? "codex login --device-auth"
            : "opencode's sign-in with OpenAI"}{" "}
          and shows its link and one-time code here.
        </p>
      ) : way === "token" ? (
        <>
          <p class="ws-faint">
            Run <code>claude setup-token</code> on any computer and paste the token it prints (both
            lines if it wraps). It works for a year.
          </p>
          <textarea
            class="ws-ap-input ws-set-area"
            rows={3}
            aria-label="Token"
            placeholder="sk-ant-oat01-…"
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          />
        </>
      ) : (
        <>
          <label class="ws-src-field">
            <span class="ws-src-label">Provider</span>
            <input
              class="ws-ap-input"
              value={provider}
              onInput={(e) => setProvider((e.target as HTMLInputElement).value)}
            />
          </label>
          <label class="ws-src-field">
            <span class="ws-src-label">Key</span>
            <input
              class="ws-ap-input"
              type="password"
              autoComplete="off"
              value={text}
              onInput={(e) => setText((e.target as HTMLInputElement).value)}
            />
          </label>
        </>
      )}
      {flow?.state === "failed" || flow?.state === "expired" ? (
        <p class="ws-bad">{flow.message ?? "The sign-in did not finish."}</p>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
    </Modal>
  );
}
