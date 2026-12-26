/** @jsxImportSource preact */
/**
 * Proposals of the node's settings (TASK-9W9E): what managers proposed and the person has not decided, each the same
 * card as in the conversation, so it can be decided without the chat (a proposal from an MCP client has no chat).
 */
import type { ProposalView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { ProposalBody } from "./automation-proposal";
import { SettingsProposalBody } from "./card-settings";
import { useClient } from "./context";
import type { NodeData } from "./node-data";
import { SectionHead } from "./settings-frame";
import { SkillProposalsList } from "./skills-section";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SettingsProposalsSection(props: { data?: NodeData }) {
  const api = useClient();
  const [list, setList] = useState<ProposalView[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const automations = props.data?.automations?.view.proposals ?? [];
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
        lead="Changes of settings, skills and automations a manager proposed. Nothing changes until you accept one."
      />
      <SkillProposalsList />
      {props.data === undefined || automations.length === 0 ? null : (
        <div class="uc-proposals" id="ws-automation-proposals">
          {automations.map((p) => (
            <ProposalBody key={p.id} shown={p} data={props.data as NodeData} />
          ))}
        </div>
      )}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      {notice !== undefined ? <p class="ws-faint">{notice}</p> : null}
      {list === undefined ? (
        error === undefined ? (
          <p class="ws-faint">Reading the proposals…</p>
        ) : null
      ) : list.length === 0 && automations.length > 0 ? null : list.length === 0 ? (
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
