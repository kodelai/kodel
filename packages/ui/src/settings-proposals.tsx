/** @jsxImportSource preact */
/**
 * Proposals of the node's settings (TASK-9W9E): what managers proposed and the person has not decided, each the same
 * card as in the conversation, so it can be decided without the chat (a proposal from an MCP client has no chat).
 */
import type { ProposalView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { SettingsProposalBody } from "./card-settings";
import { useClient } from "./context";
import { SectionHead } from "./settings-frame";
import { SkillProposalsList } from "./skills-section";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SettingsProposalsSection() {
  const api = useClient();
  const [list, setList] = useState<ProposalView[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const read = () =>
    api.settingsProposals().then(
      (proposals) => {
        setList(proposals);
        setError(undefined);
      },
      (e) => setError(messageOf(e)),
    );
  useEffect(() => {
    void read();
  }, []);
  return (
    <div id="ws-settings-proposals">
      <SectionHead
        title="Proposals"
        lead="Changes of settings and skills a manager proposed. Nothing changes until you accept one."
      />
      <SkillProposalsList />
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      {notice !== undefined ? <p class="ws-faint">{notice}</p> : null}
      {list === undefined ? (
        error === undefined ? (
          <p class="ws-faint">Reading the proposals…</p>
        ) : null
      ) : list.length === 0 ? (
        <p class="ws-faint">
          No settings proposal waits. Ask the manager about your settings, and it proposes changes
          here and in the chat.
        </p>
      ) : (
        <div class="uc-proposals">
          {list.map((view) => (
            <SettingsProposalBody
              key={view.id}
              view={view}
              data={{ notify: (text, ok) => setNotice(ok ? text : `Not done: ${text}`) }}
              onDecided={() => void read()}
            />
          ))}
        </div>
      )}
    </div>
  );
}
