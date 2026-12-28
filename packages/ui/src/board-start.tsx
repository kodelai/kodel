/** @jsxImportSource preact */
/**
 * The board of a project with no task yet (TASK-NXKZ): where the tasks come from, a tracker or a first task of kodel's
 * own. Picking a tracker opens the form of a new source in the project's settings, with the tracker chosen.
 */
import { useEffect, useState } from "preact/hooks";
import { PENDING_SOURCE_KEY } from "./board-model";
import { useClient } from "./context";
import { TrackerPicker } from "./plugins";
import { githubRepoOf } from "./source-form-model";
import { usage } from "./usage";
import { settingsHash } from "./workspace-model";

export function BoardStart(props: { project: string }) {
  const api = useClient();
  const [step, setStep] = useState<"choose" | "trackers">("choose");
  const [repo, setRepo] = useState<string | undefined>(undefined);
  const [signedIn, setSignedIn] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (step !== "trackers") return;
    api.repositories(props.project).then(
      (r) => setRepo(githubRepoOf(r)),
      () => setRepo(undefined),
    );
    api.github().then(
      (g) => setSignedIn(g.connected),
      () => setSignedIn(undefined),
    );
  }, [step, props.project]);

  const toSettings = (kind: "github" | "git" | "folder") => {
    try {
      sessionStorage.setItem(PENDING_SOURCE_KEY, JSON.stringify({ project: props.project, kind }));
    } catch {
      // The settings then open on the list of sources, without the form.
    }
    location.hash = settingsHash(props.project, "sources");
  };

  return (
    <section class="ws-boardstart" id="ws-board-start" data-project={props.project}>
      {step === "choose" ? (
        <>
          <h2>Where do your tasks come from?</h2>
          <p class="ws-src-help">
            The factory works on tasks. Bring them from your tracker, or start with one here.
          </p>
          <div class="ws-src-kinds">
            <button
              type="button"
              class="ws-src-kind"
              id="ws-board-start-tracker"
              data-track="tracker_connect"
              onClick={() => {
                usage.step("tasks_from", "tracker");
                setStep("trackers");
              }}
            >
              <b>Connect a tracker</b>
              <span>Read the tasks you already have: GitHub issues, and more trackers later.</span>
            </button>
            <a
              class="ws-src-kind"
              id="ws-board-start-task"
              data-track="first_task"
              href={`#/task-new/${encodeURIComponent(props.project)}`}
              onClick={() => usage.step("tasks_from", "first_task")}
            >
              <b>Create your first task</b>
              <span>Kept by kodel itself, in the project. You can connect a tracker any time.</span>
            </a>
          </div>
        </>
      ) : (
        <>
          <h2>Connect a tracker</h2>
          <p class="ws-src-help">
            Its tasks come to the Backlog; kodel reads them and writes nothing unless you let it.
          </p>
          <TrackerPicker
            repo={repo}
            signedIn={signedIn}
            hasGithub={false}
            onPick={toSettings}
            onBack={() => setStep("choose")}
          />
        </>
      )}
    </section>
  );
}
