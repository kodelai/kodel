/** @jsxImportSource preact */
/**
 * The browser beside an agent in a panel right of the centre (`kind: "screen"` of the panels): the live screen of a
 * run's agent or of a session started by hand. Giving it back tells the agent: in a run, the person's note answers the
 * question the agent's request opened; in a session, it is a message to the agent.
 */
import type { NodeClient, Session } from "@kodel-ai/node-client";
import { useClient } from "./context";
import { LiveScreen } from "./live-screen";
import type { ScreenRef } from "./live-screen-model";
import type { NodeData } from "./node-data";
import { questionOfRun } from "./question-model";

export function ScreenWindow(props: { screen: ScreenRef; data: NodeData }) {
  const api = useClient();
  const { screen, data } = props;
  const where = screen.where;
  const label = screen.title.toLowerCase();
  const onGiveBack = async (note: string, asked: string | null) => {
    if ("worker" in where) {
      if (asked === null && note === "") return;
      await api.workerSend(
        where.worker,
        `The person gave the ${label} back${note === "" ? "." : `: ${note}`}`,
        where.project,
      );
      return;
    }
    const session = data.runs.get(where.project)?.sessions.find((s) => s.id === where.run);
    await giveBackToRun(api, where, session, label, note, asked);
  };
  return (
    <LiveScreen key={`${where.project}:${screen.plugin}`} screen={screen} onGiveBack={onGiveBack} />
  );
}

/** The note of a person giving a run's screen back: the answer to the agent's request, or a message to its agent. */
export async function giveBackToRun(
  api: NodeClient,
  where: { project: string; run: string },
  session: Session | undefined,
  label: string,
  note: string,
  asked: string | null,
): Promise<void> {
  const question = questionOfRun(session);
  // Only the question the agent's request opened (its message names the reason) is answered with the note.
  if (asked === null || question === undefined || !(question.message ?? "").includes(asked)) {
    if (note !== "")
      await api.agentSend(where.run, `The person gave the ${label} back: ${note}`, where.project);
    return;
  }
  const { flow, result } = await api.checkAnswer(
    where.run,
    {
      node: question.node,
      question: question.id,
      reply: note === "" ? "Done: the screen is yours again." : note,
      answers: [],
    },
    where.project,
  );
  if (!result.ok) throw new Error(result.message);
  const outcome = await api.answer(where.run, flow, where.project);
  if (!outcome.ok) throw new Error(outcome.message);
}
