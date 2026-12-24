/** @jsxImportSource preact */
/**
 * The skills of a project (`docs/skills.md`): what its agents may be given, by source, and the skills an agent proposed
 * that wait for the person. Accepting one writes it where its source keeps it; no agent is given a proposal before.
 */
import type { SkillProposalView, SkillsAnswer, SkillView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

const SOURCE: Record<SkillView["source"], string> = {
  project: "Project",
  node: "Node",
  kodel: "Kodel",
  plugin: "Plugin",
};

/** The project's skills and the proposals for it. */
export function ProjectSkillsSection(props: { project: string }) {
  const api = useClient();
  const [skills, setSkills] = useState<SkillView[] | undefined>(undefined);
  const [problems, setProblems] = useState<SkillsAnswer["problems"]>([]);
  const [open, setOpen] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const accept = async (p: SkillsAnswer["problems"][number]) => {
    if (p.pending === undefined) return;
    setBusy(true);
    try {
      await api.acceptCommittedSkill(p.ref.slice("project.".length), p.pending, props.project);
      setNotice(`Accepted: ${p.ref}.`);
      await read();
    } catch (e) {
      setNotice(`Not done: ${messageOf(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const [shadowed, setShadowed] = useState<{ ref: string; by: string }[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const read = () =>
    api.projectSkills(undefined, props.project).then(
      (r) => {
        setSkills(r.skills);
        setProblems(r.problems);
        setShadowed(r.shadowed);
        setError(undefined);
      },
      (e) => setError(messageOf(e)),
    );
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again for another project
  useEffect(() => {
    void read();
  }, [props.project]);
  return (
    <section class="ws-set-sec" id="ws-set-skills">
      <div class="ws-src-head">
        <p class="ws-src-lead">
          Instructions agents follow for a kind of work. A pipeline step names the ones it gives; a
          session lists them under /.
        </p>
      </div>
      <SkillProposalsList project={props.project} onAccepted={() => void read()} />
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      {skills === undefined ? (
        error === undefined ? (
          <p class="ws-faint">Reading the skills…</p>
        ) : null
      ) : (
        <div class="ws-src-list" id="ws-skills-list">
          {skills.length === 0 ? (
            <p class="ws-src-empty">No skills yet. Ask the manager to propose one.</p>
          ) : null}
          {skills.map((s) => (
            <article class="ws-src-card ws-skill-card" key={s.ref} data-skill={s.ref}>
              <div class="ws-src-top">
                <div class="ws-src-name">
                  <b>/{s.agent_name}</b>
                  <span class="ws-src-origin">{s.title ?? s.description}</span>
                </div>
                <div class="ws-skill-tags">
                  <span class="ws-src-badge">
                    {s.source === "plugin" ? (s.plugin ?? "Plugin") : SOURCE[s.source]}
                  </span>
                  {s.roles.map((r) => (
                    <span class="ws-src-badge" key={r}>
                      {r === "worker" ? "Worker" : "Manager"}
                    </span>
                  ))}
                  {s.explicit === true ? <span class="ws-src-badge">Only when named</span> : null}
                </div>
              </div>
              <div class="ws-skill-meta">
                <span class="ws-mono">{s.ref}</span>
                <span class="ws-mono">v {s.version}</span>
              </div>
            </article>
          ))}
          {shadowed.map((s) => (
            <p class="ws-faint" key={s.ref}>
              <span class="ws-mono">{s.ref}</span> is not given: <span class="ws-mono">{s.by}</span>{" "}
              has the same name and comes first.
            </p>
          ))}
          {notice !== undefined ? <p class="ws-faint">{notice}</p> : null}
          {problems.map((p) =>
            p.pending === undefined ? (
              <p class="ws-bad" key={p.ref}>
                <span class="ws-mono">{p.ref}</span> is left out: {p.problems.join("; ")}
              </p>
            ) : (
              <article class="ws-src-card ws-skill-card" key={p.ref} data-pending={p.ref}>
                <div class="ws-src-top">
                  <div class="ws-src-name">
                    <b>{p.ref}</b>
                    <span class="ws-src-origin">
                      A new version is committed in the repository. Agents get it once you accept
                      it.
                    </span>
                  </div>
                  <span class="ws-src-badge t-wait">Needs your review</span>
                </div>
                <button
                  type="button"
                  class="ws-linkish"
                  aria-expanded={open === p.ref}
                  onClick={() => setOpen(open === p.ref ? undefined : p.ref)}
                >
                  {open === p.ref ? "Hide the text" : "Read the text"}
                </button>
                {open === p.ref
                  ? (p.files ?? []).map((f) => (
                      <div class="ws-skill-file" key={f.path}>
                        <div class="ws-mono ws-faint">{f.path}</div>
                        <pre class="ws-skill-text">{f.text}</pre>
                      </div>
                    ))
                  : null}
                <div class="ws-skill-acts">
                  <button
                    type="button"
                    class="ws-btn primary"
                    disabled={busy || open !== p.ref}
                    title={open === p.ref ? undefined : "Read the text first"}
                    onClick={() => void accept(p)}
                  >
                    Accept
                  </button>
                </div>
              </article>
            ),
          )}
        </div>
      )}
    </section>
  );
}

/** The skills agents proposed: every one, or a project's and the node's. */
export function SkillProposalsList(props: { project?: string; onAccepted?: () => void }) {
  const api = useClient();
  const [list, setList] = useState<SkillProposalView[] | undefined>(undefined);
  const [open, setOpen] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const read = () =>
    api.skillProposals().then(
      (all) =>
        setList(
          props.project === undefined
            ? all
            : all.filter((p) => p.scope === "node" || p.project === props.project),
        ),
      () => setList([]),
    );
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again for another project
  useEffect(() => {
    void read();
  }, [props.project]);
  if (list === undefined || (list.length === 0 && notice === undefined)) return null;
  const act = async (p: SkillProposalView, accept: boolean) => {
    setBusy(true);
    try {
      if (accept) {
        const done = await api.acceptSkillProposal(p.id);
        setNotice(
          done.commit === undefined
            ? `Accepted: /${p.name}.`
            : `Accepted: written to ${done.commit}. Agents get it once you commit it.`,
        );
        props.onAccepted?.();
      } else {
        await api.discardSkillProposal(p.id);
        setNotice(`Dropped: ${p.name}.`);
      }
      await read();
    } catch (e) {
      setNotice(`Not done: ${messageOf(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="ws-skill-proposals" id="ws-skill-proposals">
      <h3 class="ws-skill-h">Proposed skills</h3>
      {notice !== undefined ? <p class="ws-faint">{notice}</p> : null}
      {list.map((p) => (
        <article class="ws-src-card ws-skill-card" key={p.id} data-proposal={p.id}>
          <div class="ws-src-top">
            <div class="ws-src-name">
              <b>/{p.name}</b>
              <span class="ws-src-origin">{p.why}</span>
            </div>
            <div class="ws-skill-tags">
              <span class="ws-src-badge">{p.change ? "Change" : "New"}</span>
              <span class="ws-src-badge">
                {p.scope === "node" ? "Node" : `Project ${p.project ?? ""}`}
              </span>
            </div>
          </div>
          <button
            type="button"
            class="ws-linkish"
            aria-expanded={open === p.id}
            onClick={() => setOpen(open === p.id ? undefined : p.id)}
          >
            {open === p.id
              ? "Hide the text"
              : `Read the text (${p.files.length} file${p.files.length === 1 ? "" : "s"})`}
          </button>
          {open === p.id
            ? p.files.map((f) => (
                <div class="ws-skill-file" key={f.path}>
                  <div class="ws-mono ws-faint">{f.path}</div>
                  <pre class="ws-skill-text">{f.text}</pre>
                </div>
              ))
            : null}
          <div class="ws-skill-acts">
            <button type="button" class="ws-btn" disabled={busy} onClick={() => void act(p, false)}>
              Drop
            </button>
            <button
              type="button"
              class="ws-btn primary"
              disabled={busy || open !== p.id}
              title={open === p.id ? undefined : "Read the text first"}
              onClick={() => void act(p, true)}
            >
              Accept
            </button>
          </div>
        </article>
      ))}
    </div>
  );
}
