/** @jsxImportSource preact */
/**
 * The skills of a project (`docs/skills.md`): what its agents may be given, by source, and the skills an agent proposed
 * that wait for the person. Accepting one writes it where its source keeps it; no agent is given a proposal before.
 */
import type {
  SkillEditView,
  SkillProposalView,
  SkillSaveBody,
  SkillsAnswer,
  SkillView,
} from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { PLAIN_TEXT } from "./prompt";
import { InfoTip } from "./settings-frame";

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
  // The form: a new skill, or the one being changed.
  const [form, setForm] = useState<"new" | SkillEditView | undefined>(undefined);
  const edit = async (s: SkillView) => {
    setNotice(undefined);
    try {
      const scope = s.source === "node" ? "node" : "project";
      setForm(await api.editableSkill(scope, s.ref.slice(scope.length + 1), props.project));
    } catch (e) {
      setNotice(`Cannot open it: ${messageOf(e)}`);
    }
  };
  const saved = (done: { ref: string; commit?: string }) => {
    setForm(undefined);
    setNotice(
      done.commit === undefined
        ? `Saved: ${done.ref}. New runs and sessions get it.`
        : `Saved to ${done.commit}. Agents get it once you commit it.`,
    );
    void read();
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
        {form === undefined ? (
          <button
            type="button"
            class="ws-btn"
            id="ws-skill-new"
            onClick={() => {
              setNotice(undefined);
              setForm("new");
            }}
          >
            New skill
          </button>
        ) : null}
      </div>
      {form === "new" ? (
        <SkillForm project={props.project} onCancel={() => setForm(undefined)} onSaved={saved} />
      ) : null}
      <SkillProposalsList project={props.project} onAccepted={() => void read()} />
      {notice !== undefined ? (
        <p class="ws-faint" id="ws-skill-notice">
          {notice}
        </p>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      {skills === undefined ? (
        error === undefined ? (
          <p class="ws-faint">Reading the skills…</p>
        ) : null
      ) : (
        <div class="ws-src-list" id="ws-skills-list">
          {skills.length === 0 ? (
            <p class="ws-src-empty">No skills yet. Write one, or ask the manager to propose one.</p>
          ) : null}
          {skills.map((s) =>
            form !== undefined && form !== "new" && form.ref === s.ref ? (
              <SkillForm
                key={s.ref}
                project={props.project}
                skill={form}
                onCancel={() => setForm(undefined)}
                onSaved={saved}
              />
            ) : (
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
                  {(s.source === "project" || s.source === "node") && form === undefined ? (
                    <button
                      type="button"
                      class="ws-linkish ws-skill-edit"
                      aria-label={`Edit /${s.agent_name}`}
                      onClick={() => void edit(s)}
                    >
                      Edit
                    </button>
                  ) : null}
                </div>
              </article>
            ),
          )}
          {shadowed.map((s) => (
            <p class="ws-faint" key={s.ref}>
              <span class="ws-mono">{s.ref}</span> is not given: <span class="ws-mono">{s.by}</span>{" "}
              has the same name and comes first.
            </p>
          ))}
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

function Field(props: { label: string; help?: string; children: ComponentChildren }) {
  return (
    <div class="ws-src-field">
      <div class="ws-src-label">
        <span>{props.label}</span>
        {props.help ? <InfoTip tip={props.help} /> : null}
      </div>
      <div class="ws-src-ctl">{props.children}</div>
    </div>
  );
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * The form a person writes a skill in: a new one of the project or the node, or a change of one (its name and place
 * stay). What it saves is given as it is, with no acceptance: the words are the person's.
 */
function SkillForm(props: {
  project: string;
  skill?: SkillEditView;
  onCancel: () => void;
  onSaved: (done: { ref: string; commit?: string }) => void;
}) {
  const api = useClient();
  const was = props.skill;
  const [scope, setScope] = useState<"project" | "node">(was?.scope ?? "project");
  const [name, setName] = useState(was?.name ?? "");
  const [description, setDescription] = useState(was?.description ?? "");
  const [roles, setRoles] = useState<("worker" | "manager")[]>(was?.roles ?? ["worker"]);
  const [explicit, setExplicit] = useState(was?.explicit ?? false);
  const [body, setBody] = useState(was?.body ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const toggle = (role: "worker" | "manager") =>
    setRoles(roles.includes(role) ? roles.filter((r) => r !== role) : [...roles, role]);
  const nameProblem =
    name === "" || NAME.test(name) ? undefined : "Lowercase letters, digits and dashes.";
  const ready =
    NAME.test(name) && description.trim() !== "" && roles.length > 0 && body.trim() !== "";
  const save = async () => {
    setBusy(true);
    setError(undefined);
    const ask: SkillSaveBody = {
      scope,
      name,
      description: description.trim(),
      roles,
      explicit,
      body,
      ...(was === undefined ? {} : { version: was.version }),
    };
    try {
      props.onSaved(await api.saveSkill(ask, props.project));
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <article class="ws-src-card ws-skill-card ws-skill-form" id="ws-skill-form">
      <h3 class="ws-skill-h">{was === undefined ? "New skill" : `Edit ${was.ref}`}</h3>
      {was === undefined ? (
        <>
          <Field
            label="Where"
            help="A project's skill is given to its agents; a node's to every project's."
          >
            <fieldset class="ws-seg" aria-label="Where the skill is kept">
              <button
                type="button"
                aria-pressed={scope === "project"}
                onClick={() => setScope("project")}
              >
                This project
              </button>
              <button
                type="button"
                aria-pressed={scope === "node"}
                onClick={() => setScope("node")}
              >
                Node
              </button>
            </fieldset>
          </Field>
          <Field label="Name" help="Agents call it as /name.">
            <input
              class="ws-ap-input ws-src-input"
              id="ws-skill-name"
              aria-label="Name"
              placeholder="release-notes"
              maxLength={64}
              value={name}
              {...PLAIN_TEXT}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
            />
            {nameProblem === undefined ? null : <span class="ws-bad">{nameProblem}</span>}
          </Field>
        </>
      ) : null}
      <Field label="Description" help="When an agent should use it: agents read this to decide.">
        <input
          class="ws-ap-input ws-src-input"
          id="ws-skill-description"
          aria-label="Description"
          placeholder="Use when asked to write release notes"
          maxLength={1024}
          value={description}
          onInput={(e) => setDescription((e.target as HTMLInputElement).value)}
        />
      </Field>
      <Field label="Given to">
        <fieldset class="ws-seg" aria-label="Who is given the skill">
          <button
            type="button"
            aria-pressed={roles.includes("worker")}
            onClick={() => toggle("worker")}
          >
            Workers
          </button>
          <button
            type="button"
            aria-pressed={roles.includes("manager")}
            onClick={() => toggle("manager")}
          >
            Managers
          </button>
        </fieldset>
      </Field>
      <label class="ws-set-files">
        <input
          type="checkbox"
          id="ws-skill-explicit"
          checked={explicit}
          onChange={(e) => setExplicit((e.target as HTMLInputElement).checked)}
        />
        <span>Only when named: an agent opens it only when a step or a person calls it.</span>
      </label>
      <Field label="Instructions">
        <textarea
          class="ws-ap-input ws-src-input ws-skill-body"
          id="ws-skill-body"
          aria-label="Instructions"
          rows={14}
          placeholder={"1. Read …\n2. Do …\n3. Report …"}
          value={body}
          {...PLAIN_TEXT}
          onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)}
        />
      </Field>
      {was !== undefined && was.files.length > 0 ? (
        <p class="ws-faint">Kept as they are: {was.files.map((f) => f.path).join(", ")}</p>
      ) : null}
      {error === undefined ? null : <p class="ws-bad">{error}</p>}
      <div class="ws-skill-acts">
        <button type="button" class="ws-btn" disabled={busy} onClick={props.onCancel}>
          Cancel
        </button>
        <button
          type="button"
          class="ws-btn primary"
          id="ws-skill-save"
          disabled={busy || !ready}
          onClick={() => void save()}
        >
          Save
        </button>
      </div>
    </article>
  );
}
