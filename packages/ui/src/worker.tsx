/** @jsxImportSource preact */
/**
 * A session a person started by hand on a project (the Worker mode: `worker: sdk`, no run, no pipeline) in the centre
 * of the workspace (`conversation.tsx`). It works in a worktree of its own, or in the one of its task's open run.
 */
import type { WorkerView } from "@kodel-ai/node-client";
import { useEffect, useMemo, useState } from "preact/hooks";
import {
  AutomationNote,
  AutomationTag,
  sentByAutomation,
  useSessionStart,
} from "./automation-session";
import { useClient } from "./context";
import { Conversation, type ConversationOps } from "./conversation";
import { ScreenStatus } from "./live-screen";
import type { NodeData } from "./node-data";
import { TaskLinkDialog, type TaskLinkOps } from "./task-link";
import { WhereLine } from "./where";
import { sessionWorkspace } from "./where-model";
import { taskHash } from "./workspace-model";

export function WorkerScreen(props: {
  project: string;
  wid: string;
  data: NodeData;
  seed?: string;
}) {
  const api = useClient();
  const { project, wid, data } = props;
  const ops = useMemo<ConversationOps<WorkerView & { id: string }>>(
    () => ({
      events: (handlers) => api.workerEvents(wid, handlers, false, project),
      get: () => api.worker(wid, project),
      attach: {
        upload: (file, name, opts) => api.workerAttach(wid, file, name, opts, project),
        list: () => api.workerAttachments(wid, project),
        remove: (att) => api.workerAttachmentRemove(wid, att, project),
        content: (att) => api.workerAttachmentContent(wid, att, project),
      },
      send: async (text, attachments) => {
        await api.workerSend(wid, text, project, attachments);
        // A session that was over is continued in a new one: the list learns its state again.
        data.refreshWorkers(project);
      },
      setModel: (model) => api.workerModel(wid, model, project),
      interrupt: () => api.workerInterrupt(wid, project),
    }),
    [api, project, wid],
  );
  const listed = data.workers.get(project)?.find((w) => w.wid === wid);
  const start = useSessionStart(data, listed?.automation);
  const [linking, setLinking] = useState<"link" | "create" | undefined>();
  const linkOps = useMemo<TaskLinkOps>(
    () => ({
      draft: () => api.workerTaskDraft(wid, project),
      link: (input) => api.linkWorkerTask(wid, input, project),
    }),
    [api, project, wid],
  );
  return (
    <>
      {linking === undefined ? null : (
        <TaskLinkDialog
          what={`session ${wid}`}
          mode={linking}
          ops={linkOps}
          onClose={() => setLinking(undefined)}
          onDone={(notice) => {
            setLinking(undefined);
            data.notify(notice.text, notice.ok);
            data.refreshWorkers(project);
          }}
        />
      )}
      <Conversation
        kind="worker"
        id={`${project}/${wid}`}
        project={project}
        listed={listed}
        ops={ops}
        data={data}
        fallback="Session"
        {...(props.seed === undefined ? {} : { seed: props.seed })}
        under={
          <WhereLine
            project={project}
            ws={sessionWorkspace(wid)}
            aside={
              <WorkerScreens
                project={project}
                wid={wid}
                state={data.workers.get(project)?.find((w) => w.wid === wid)?.state}
              />
            }
          />
        }
        whom="the agent"
        personNote={sentByAutomation(start)}
        aboveComposer={<AutomationNote start={start} />}
        extra={(view) => (
          <>
            <AutomationTag start={start} data={data} />
            <span class="ws-faint" id="ws-worker-where">
              {project}
              {view?.task ? (
                <>
                  {" · "}
                  <a href={taskHash(view.task, project)}>{view.task}</a>
                </>
              ) : null}
              {view && view.automation === undefined ? ` · ${view.branch}` : ""}
              {view && !view.task && view.automation === undefined ? (
                <>
                  {" · "}
                  <button
                    type="button"
                    class="link"
                    id="ws-worker-link-task"
                    onClick={() => setLinking("link")}
                  >
                    Link to task
                  </button>
                  {" · "}
                  <button
                    type="button"
                    class="link"
                    id="ws-worker-create-task"
                    onClick={() => setLinking("create")}
                  >
                    Create task from this
                  </button>
                </>
              ) : null}
            </span>
          </>
        )}
      />
    </>
  );
}

/**
 * The status of the screens beside a live session (the browser of its sidecar), while the session runs; a press opens
 * one in a panel, where the person takes it over and gives it back.
 */
function WorkerScreens(props: { project: string; wid: string; state: string | undefined }) {
  const api = useClient();
  const { project, wid, state } = props;
  const [screens, setScreens] = useState<{ plugin: string; title: string }[]>([]);
  useEffect(() => {
    let gone = false;
    void api
      .worker(wid, project)
      .then((view) => {
        if (!gone) setScreens(view.screens ?? []);
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [api, project, wid, state]);
  if (state !== "running" || screens.length === 0) return null;
  return (
    <>
      {screens.map((s) => (
        <ScreenStatus
          key={s.plugin}
          screen={{ where: { project, worker: wid }, plugin: s.plugin, title: s.title }}
        />
      ))}
    </>
  );
}
