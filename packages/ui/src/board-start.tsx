/** @jsxImportSource preact */
/**
 * The board of a project with no task yet (TASK-NXKZ): where the tasks come from, a tracker or a first task of kodel's
 * own. Picking a tracker opens the form of a new source in the project's settings, with the tracker chosen.
 */
import { useState } from "preact/hooks";
import { PENDING_SOURCE_KEY } from "./board-model";
import { ConnectGithub, signedInTo, useGithub, useGithubRepo } from "./github-connect";
import { TrackerPicker } from "./plugins";
import { usage } from "./usage";
import { settingsHash } from "./workspace-model";

export function BoardStart(props: { project: string }) {
  const [step, setStep] = useState<"choose" | "trackers">("choose");
  const repo = useGithubRepo(props.project) ?? undefined;
  const [github, setGithub] = useGithub(true);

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
          {repo !== undefined && github !== undefined ? (
            <div class="ws-bs-github" id="ws-board-github" data-signed-in={signedInTo(github)}>
              <h2>
                Repository on GitHub <span class="ws-faint ws-mono">{repo}</span>
              </h2>
              {signedInTo(github) ? (
                <div class="ws-bs-acts">
                  <button
                    type="button"
                    class="ws-btn primary"
                    id="ws-board-github-issues"
                    data-track="tracker_connect"
                    onClick={() => {
                      usage.step("tasks_from", "tracker");
                      toSettings("github");
                    }}
                  >
                    Read issues
                  </button>
                  <a
                    class="ws-btn"
                    id="ws-board-github-pulls"
                    data-track="pulls_setup"
                    href={`#/pipeline-new/${encodeURIComponent(props.project)}`}
                  >
                    Set up pull requests
                  </a>
                </div>
              ) : (
                <ConnectGithub
                  github={github}
                  onChange={setGithub}
                  intro="Connect to read issues and open pull requests."
                />
              )}
            </div>
          ) : null}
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
            signedIn={github?.connected}
            hasGithub={false}
            onPick={toSettings}
            onBack={() => setStep("choose")}
          />
        </>
      )}
    </section>
  );
}
