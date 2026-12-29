<!-- Made by scripts/telemetry-docs.ts from packages/node-client/src/telemetry. Do not edit it by hand. -->

# Usage data

Kodel can send its makers what people use, leave unused and stumble on. It is **off until you turn it on**: before that
nothing is recorded, stored or requested, and no ID exists. It is linked to a random ID, not to you.

**Never sent:** code, prompts, the text of tasks, messages or errors, paths, addresses, names of projects, repositories,
branches, pipelines or other people's plugins, your email, keys and secrets, or anything you typed. An event has no
free text: a value is a word of a list on this page, a number, a yes or no, or a day. A value in no list is sent as
`other` or not at all.

## Turning it on and off

- Kodel asks once, in the window. **Settings › Usage data** changes the answer.
- `kodel telemetry status` says what is on and why; `kodel telemetry on` and `off` change the answer of the node's
  machine (a person's commands, at a terminal). A manager may propose it as a setting; it takes effect only when you accept.
- `DO_NOT_TRACK=1` or `KODEL_TELEMETRY=0` in the environment of kodel keeps it off, whatever was answered, and nobody
  is asked. So does `CI`.
- A build that is not a release sends nothing. Nothing is collected in Russia, by the time zone of the system.
- **Turning it off deletes what was sent under the ID.** The ID is dropped at once; the request is repeated until the
  receiver confirms it. Turning it on again makes a new ID.
- A new kind of data, purpose or recipient is a new version of the consent (now 1), and everybody is asked again.

Who answers for what:

| Where | What it covers | Whose answer |
| --- | --- | --- |
| The node | the totals of its runs, once a day | one for the node, with who gave it |
| A browser | what is done in it, sent through the node | one per browser; paused while the node's is off |
| The desktop app | what is done in it, and its own node | one for both |

## Where it goes

A client asks `https://telemetry.kodel.ai/v1/config` for the address of the receiver, only after consent, and sends there. It takes no
address but `https://telemetry.kodel.ai` or `https://telemetry-<region>.kodel.ai` and follows no redirect. A deletion
always goes to `https://telemetry.kodel.ai/v1/delete`. A browser talks only to its node, which passes the events on.

The receiver is a Cloudflare Worker over a D1 database in the EU (`services/telemetry`). It keeps the events for 12
months, then deletes them. It stores no IP address and no browser string, and shares the events with nobody.

## The receiver

It checks a batch with the code the clients use and drops what is not on this page. Its code, its database and the
reports made from it are in `services/telemetry`. `KODEL_TELEMETRY_URL` sends to a receiver on your own machine
instead (an address of this machine and no other), which is how it is tested.

## Format

`POST <receiver>/v1/events`, at most 100 events, none older than 7 days:

```json
{
  "v": 1,
  "batch_id": "<uuid>",
  "sent_at": "2026-12-26T11:32:10.000Z",
  "install_id": "<the random ID>",
  "consent_v": 1,
  "events": [
    {
      "id": "<uuid>",
      "seq": 42,
      "time": "2026-12-26T11:32:04.120Z",
      "name": "action_done",
      "source": "ui",
      "session_id": "<uuid, new after 30 minutes without use>",
      "screen": "work",
      "context": { "client": "web", "app_version": "0.5.0", "channel": "stable", "os": "macos", "locale": "en" },
      "props": { "action": "gate_decide", "choice": "approved", "ms": 180 }
    }
  ]
}
```

`context` is the client (`desktop`, `web`, `node`), its version and channel (`alpha`, `beta`, `stable`), the
system (`macos`, `linux`, `windows`, `ios`, `android`, `other`), its version and processor (`arm64`, `x64`, `other`) where the client knows them,
and the language alone, without a region. A window sends every 30 seconds and when it is left; what could not be sent is
kept in memory for the next try and never written to a disk.

The files of the machine: `<state base>/telemetry/state.json` holds the answer, the ID and the deletions not yet
confirmed. A browser keeps its answer in its own storage.

## Events of the window

### `app_opened`

How many people start, and how many come back?

| Property | Values | What it is |
| --- | --- | --- |
| `first` | yes or no | the node has no project yet, or no node is set up |

### `onboarding_step`

Where do people leave the first run?

| Property | Values | What it is |
| --- | --- | --- |
| `step` | [Steps of the first run](#steps-of-the-first-run) | the step reached |
| `choice` (if any) | [Choices in the first run](#choices-in-the-first-run) | what was picked there |

### `screen_opened`

Which screens are used, and which are not?

| Property | Values | What it is |
| --- | --- | --- |
| `section` (if any) | [Sections](#sections) | the section of the settings, or the tab of Plugins |

### `screen_ready`

Which screens are slow?

| Property | Values | What it is |
| --- | --- | --- |
| `ms` | number | how long it took, in milliseconds |

### `clicked`

Which controls that change nothing on the node are used?

| Property | Values | What it is |
| --- | --- | --- |
| `control` | [Controls](#controls) | the `data-track` of the control |

### `dialog_opened`

What do people begin?

| Property | Values | What it is |
| --- | --- | --- |
| `dialog` | [Dialogs](#dialogs) | which dialog or wizard |

### `dialog_closed`

What do people begin and not finish?

| Property | Values | What it is |
| --- | --- | --- |
| `dialog` | [Dialogs](#dialogs) | which dialog or wizard |
| `result` | `done`, `cancelled` | `done`: an action succeeded while it was open |

### `run_result_seen`

Do people get to the result of a run, and what is it?

| Property | Values | What it is |
| --- | --- | --- |
| `outcome` | `completed`, `failed`, `canceled` | how the run ended |
| `first` | yes or no | the first result seen in this window's browser or app |

### `action_done`

Which functions are used, and which are slow?

| Property | Values | What it is |
| --- | --- | --- |
| `action` | [Actions](#actions) | what was done, by the route or the command |
| `ms` | number | how long it took, in milliseconds |
| `choice` (if any) | [Choices of an action](#choices-of-an-action) | what was chosen, only where it is in the list |
| `settings` (if any) | any of: [Settings](#settings) | the settings changed, by their id in the catalog, never their values |
| `repeats` (if any) | number | the same call asked again while the first was on its way: a button that seemed dead |

### `action_failed`

What fails for people?

| Property | Values | What it is |
| --- | --- | --- |
| `action` | [Actions](#actions) | what was done, by the route or the command |
| `code` | [Error codes](#error-codes) | the error's code, never its text |
| `ms` | number | how long it took, in milliseconds |
| `choice` (if any) | [Choices of an action](#choices-of-an-action) | what was chosen, only where it is in the list |
| `settings` (if any) | any of: [Settings](#settings) | the settings changed, by their id in the catalog, never their values |
| `repeats` (if any) | number | the same call asked again while the first was on its way: a button that seemed dead |

### `error_shown`

Which errors do people run into outside their own actions?

| Property | Values | What it is |
| --- | --- | --- |
| `code` | [Error codes](#error-codes) | the error's code, never its text |
| `place` | `screen`, `node`, `board`, `form` | a screen that could not be read, or the node |
| `engine` (if any) | `claude`, `codex`, `opencode`, `other` | the engine the error is about, when it is about one |

### `ui_crashed`

Does the window break?

| Property | Values | What it is |
| --- | --- | --- |
| `code` | [Crashes](#crashes) | the class of the error, no text and no stack |

## Events of the node

### `first_run_finished`

Does the first run work?

| Property | Values | What it is |
| --- | --- | --- |
| `outcome` | `completed`, `failed`, `canceled` | how it ended |
| `code` (if any) | [Error codes](#error-codes) | the last call the engine refused in the run |
| `duration` | `under_1m`, `1m_5m`, `5m_15m`, `15m_1h`, `1h_4h`, `4h_1d`, `over_1d` | from its start to its end |
| `engine` | `claude`, `codex`, `opencode`, `other` | the agent that worked it |

### `daily_summary`

Does Kodel work without a person, and what is it used for?

| Property | Values | What it is |
| --- | --- | --- |
| `day` | a day | the day the summary is of (UTC) |
| `runs` | numbers by: `completed`, `failed`, `canceled` | runs that ended that day, by outcome |
| `waiting` | number | runs that waited for a person at the end of the day |
| `started_by` | numbers by: `person_web`, `person_local`, `person_tui`, `person_cli`, `agent_manager`, `unattended`, `person_automation`, `agent_automation`, `other` | who started the runs that ended |
| `durations` | numbers by: `under_1m`, `1m_5m`, `5m_15m`, `15m_1h`, `1h_4h`, `4h_1d`, `over_1d` | how long those runs took |
| `waits` | numbers by: `under_1m`, `1m_5m`, `5m_15m`, `15m_1h`, `1h_4h`, `4h_1d`, `over_1d` | how long each decision made that day was waited for |
| `gates` | number | gates that began to wait that day |
| `decisions` | numbers by: `approved`, `rejected` | decisions at gates made that day |
| `repeats` | number | steps entered again that day after their first attempt |
| `engines` | numbers by: `claude`, `codex`, `opencode`, `other` | the agents of the runs that ended |
| `results` | numbers by: `merged`, `pull_request`, `committed`, `uncommitted`, `no_changes`, `unknown` | what the completed ones left: the furthest each got by the time of the summary |
| `run_tasks` | numbers by: `local`, `tracker`, `none` | where the tasks of the runs that ended are kept |
| `tasks_created` | numbers by: `person`, `agent` | tasks made that day in kodel's own tracker, by who made them |
| `tasks_done` | number | tasks of kodel's own tracker that are done and were last changed that day |
| `agents` | numbers by: `done`, `stopped`, `limit`, `signed_out`, `failed`, `lost` | how the agents that ended that day ended |
| `engines_found` | any of: `claude`, `codex`, `opencode`, `other` | the engines installed on the machine |
| `engines_signed_out` | any of: `claude`, `codex`, `opencode`, `other` | of them, those known not to be signed in, so no agent starts |
| `automations` | numbers by: `done`, `nothing`, `failed`, `no_result`, `skipped`, `stopped` | starts of automations that ended that day, by outcome |
| `steps` | numbers by: `agent`, `command`, `human`, `pr`, `ci`, `merge`, `other` | steps finished that day, by kind |
| `checks` | numbers by: `diff`, `command`, `result`, `agent`, `attachment`, `pr_current`, `ci_green`, `other` | checks finished that day, by kind |
| `checks_failed` | numbers by: `diff`, `command`, `result`, `agent`, `attachment`, `pr_current`, `ci_green`, `other` | of them, the failed ones |
| `errors` | numbers by: [Error codes](#error-codes) | calls the engine refused that day, by code |
| `features` | any of: [Features](#features) | what is turned on |
| `plugins` | any of: [Plugins](#plugins) | kodel's own plugins in use |
| `other_plugins` | number | how many other plugins are in use, without names |
| `projects` | `0`, `1`, `2_3`, `4_10`, `over_10` | how many projects the node serves |

## Lists

### Screens

`screen` of an event of a window. `panel_…` opens beside another; `app_…` is the desktop app's.

`home`, `run`, `work`, `step`, `manager`, `worker`, `tasks`, `settings`, `node_settings`, `node_add`, `task_new`, `onboarding`, `pipelines`, `pipeline`, `pipeline_new`, `pipeline_proposal`, `plugins`, `plugin`, `automations`, `artifact`, `panel_automation`, `panel_automation_form`, `panel_automation_start`, `panel_task`, `panel_run`, `panel_step`, `panel_file`, `panel_workspace`, `panel_files`, `panel_history`, `panel_terminal`, `panel_browser`, `panel_plugin`, `panel_skill`, `panel_skill_proposal`, `panel_pipeline_change`, `panel_feedback`, `app_consent`, `app_first_run`, `app_choose_node`, `app_connecting`, `app_node_down`, `usage_details`

### Sections

The sections of the settings and the tabs of Plugins.

`tasks`, `sources`, `plugins`, `pipelines`, `agents`, `runs`, `rights`, `history`, `analyzer`, `queue`, `repositories`, `workspaces`, `secrets`, `connectors`, `skills`, `remove`, `readiness`, `proposals`, `sandbox`, `github`, `folder`, `ports`, `devices`, `mcp`, `manager`, `voice`, `usage`, `kodel`, `app`, `browse`, `installed`, `develop`, `other`

### Steps of the first run

In their order.

`consent`, `where`, `node_ready`, `project`, `project_added`, `tasks_from`

### Choices in the first run

`this_computer`, `pair`, `install_ssh`, `folder`, `clone`, `tracker`, `first_task`

### Dialogs

`agent_restart`, `agent_stop`, `ask_agent`, `automation_enable`, `automation_run`, `dictation_remove`, `engine_sign_in`, `gate_comment`, `gate_decide`, `mcp_token_edit`, `mcp_token_revoke`, `node_pair`, `node_ssh`, `registry_sign_in`, `run_cancel`, `run_stop`, `session_start`, `task_link`, `task_new`, `task_start`, `task_start_blocked`, `voice_provider_remove`

### Controls

Controls that change nothing on the node.

`project_switch`, `node_switch`, `sessions_fold`, `menu_open`, `theme_switch`, `copy`, `panel_close`, `panel_back`, `tab_switch`, `filter_change`, `external_link`, `usage_details`, `usage_settings`, `tracker_connect`, `first_task`, `pulls_setup`, `step_add`, `step_push`

### Actions

What a person does by a call to the node, a live connection or the desktop app.

`device_pair`, `pair_code_create`, `node_autostart_set`, `project_autostart_set`, `automation_create`, `automation_change`, `automation_delete`, `automation_set`, `automation_run`, `automation_stop`, `manager_start`, `manager_send`, `file_attach`, `file_detach`, `manager_interrupt`, `manager_options_set`, `manager_stop`, `voice_provider_remove`, `voice_sample_play`, `dictation_settings_set`, `dictation_check`, `dictation_start`, `dictation_finish`, `dictation_cancel`, `github_connect`, `github_disconnect`, `registry_sign_in`, `registry_sign_out`, `engine_sign_in`, `engine_sign_in_cancel`, `node_update`, `feedback_send`, `feedback_draft_discard`, `feedback_delete`, `feedback_reply`, `project_clone`, `project_add`, `project_remove`, `task_sources_set`, `serve_rules_set`, `plugin_add`, `plugin_remove`, `plugin_update`, `plugin_options_set`, `plugin_trust`, `plugin_untrust`, `plugin_permissions_set`, `plugin_secret_set`, `plugin_secret_remove`, `plugin_sign_in`, `plugin_sign_out`, `plugin_sign_in_client_set`, `connector_add`, `connector_remove`, `connector_check`, `connector_approve`, `connector_unapprove`, `connector_grant_manager`, `connector_revoke_manager`, `plugin_install`, `plugin_uninstall`, `plugin_sidecar_install`, `plugin_sidecar_cancel`, `plugin_enable`, `plugin_disable`, `plugin_proposal_discard`, `plugin_dev_create`, `plugin_dev_accept`, `plugin_dev_restore`, `plugin_dev_session_start`, `plugin_dev_session_send`, `plugin_dev_session_interrupt`, `plugin_dev_session_stop`, `node_secret_set`, `node_secret_remove`, `connector_grant`, `connector_revoke`, `task_source_policies_set`, `task_source_selection_set`, `project_secret_set`, `project_secret_remove`, `run_ask`, `gate_comment_add`, `gate_comment_remove`, `gate_decide`, `question_answer`, `run_ack`, `pipeline_change_accept`, `pipeline_change_discard`, `run_cancel`, `run_stop`, `run_intervene`, `check_override`, `checks_rerun`, `step_skip`, `run_link_task`, `agent_stop`, `agent_restart`, `agent_interrupt`, `agent_send`, `agent_question_answer`, `repository_add`, `repository_change`, `repository_remove`, `port_open`, `port_close`, `port_share`, `port_unshare`, `workspace_setup_add`, `workspace_setup_try`, `workspace_setup_try_stop`, `workspace_setup_change`, `workspace_setup_remove`, `workspace_remove`, `plugin_screen_start`, `terminal_open`, `terminal_close`, `session_start`, `session_send`, `session_interrupt`, `session_model_set`, `session_stop`, `session_link_task`, `skill_accept`, `skill_save`, `pipeline_save`, `pipeline_proposal_accept`, `pipeline_proposal_discard`, `analysis_start`, `analysis_stop`, `queue_change`, `task_create`, `task_comment`, `task_publish`, `task_approve`, `task_start`, `mcp_token_add`, `mcp_token_change`, `mcp_token_revoke`, `settings_change`, `skill_proposal_accept`, `skill_proposal_discard`, `settings_proposal_accept`, `settings_proposal_discard`, `voice_talk`, `plugin_screen_open`, `app_node_setup`, `app_node_start`, `app_node_pair`, `app_node_install_ssh`, `app_node_select`, `app_node_forget`, `app_window_open`, `app_update_install`, `app_cli_install`, `app_folder_pick`, `other`

### Choices of an action

`approved`, `rejected`, `resumed`, `claude`, `codex`, `opencode`, `on`, `off`, `queue_add`, `queue_remove`, `queue_pin`, `queue_unpin`, `queue_hold`, `queue_release`, `queue_autostart`, `queue_dispatcher`, `other`

### Settings

By their id in the catalog (`docs/settings.md`); never the value.

`project.worktree.mode`, `project.worktree.dir`, `project.pipeline.uncommitted`, `project.tasks.timeout_s`, `project.tasks.on_run.mode`, `project.agents.subagents`, `project.agents.claim_ttl_s`, `project.serve.stalled_after_s`, `project.decisions.dialog`, `project.decisions.agent.gate`, `project.decisions.agent.pipeline_change`, `project.decisions.agent.cancel_run`, `project.decisions.agent.start_task`, `project.decisions.agent.stop_agent`, `project.decisions.agent.exec`, `project.decisions.agent.answer_question`, `project.agent_hints.wait`, `project.agent_hints.suggest_task`, `project.history.changes.enabled`, `project.history.output.enabled`, `project.history.prompts.enabled`, `project.history.executor.enabled`, `project.history.tool_log.enabled`, `project.history.agent_log.enabled`, `project.tasks.store`, `project.tasks.default_create`, `project.tasks.sources.{source}.tracker`, `project.tasks.sources.{source}.create`, `project.tasks.sources.{source}.transition`, `project.tasks.sources.{source}.autostart`, `project.plugins.add`, `project.connectors.grant`, `project.repositories.add`, `project.pipelines.store`, `project.agents.max`, `project.agents.max_open`, `project.agents.max_parallel`, `project.repositories.{repository}.default_branch`, `project.sync.enabled`, `project.sync.interval_s`, `project.secrets.{secret}`, `node.sandbox.mode`, `node.terminal`, `node.sandbox.docker.image`, `node.sandbox.read_paths`, `node.sandbox.write_paths`, `node.sandbox.workspace_paths`, `node.agents.max`, `node.agents.workspaces_dir`, `node.autostart`, `node.forwards.remote`, `node.forwards.ports`, `node.projects_folder`, `node.manager.instructions`, `node.manager.idle_stop_s`, `node.manager.wake`, `node.secrets.{secret}`, `node.voice.default`, `node.voice.providers.{provider}.enabled`, `node.voice.providers.{provider}.model`, `node.voice.providers.{provider}.voice`, `node.voice.providers.{provider}.language`, `node.voice.providers.{provider}.mic`, `node.voice.providers.{provider}.patience`, `node.voice.providers.{provider}.limit`, `node.voice.providers.{provider}.record`, `node.voice.providers.{provider}.key`, `node.mcp.enabled`, `node.mcp.token`, `node.github.account`, `node.telemetry.runs`, `app.telemetry.activity`, `app.voice.button`, `other`

### Features

`autostart`, `sandbox_disk`, `sandbox_docker`, `voice`, `mcp_access`, `workspaces`, `github`, `automations`

### Plugins

Kodel's own; any other is only counted.

`github`, `browser`

### Crashes

`TypeError`, `RangeError`, `ReferenceError`, `SyntaxError`, `DOMException`, `other`

### Error codes

`aborted`, `agents_at_work`, `agents_unknown`, `already_linked`, `already_registered`, `ask_off`, `bad_answer`, `bad_code`, `bad_engine`, `bad_id`, `bad_name`, `bad_pipeline`, `bad_question`, `bad_reason`, `bad_request`, `bad_token`, `bad_url`, `busy`, `changed_since_shown`, `clone_auth`, `clone_config_failed`, `clone_failed`, `clone_not_found`, `clone_timeout`, `clone_unreachable`, `config_in_checkout`, `config_invalid`, `conflict`, `connector_changed`, `connector_not_found`, `delete_failed`, `dictation_busy`, `dictation_chunk_too_big`, `dictation_engine_failed`, `dictation_error`, `dictation_local_not_set`, `dictation_not_set_up`, `dictation_preset_unknown`, `dictation_session_not_found`, `dictation_too_long`, `draft_decided`, `engine_not_found`, `failed`, `feedback_gone`, `feedback_not_found`, `files_not_deleted`, `flow_stale`, `folder_missing`, `foreign_origin`, `git_missing`, `git_unusable`, `github_bad_client_id`, `github_device_flow_disabled`, `github_failed`, `github_not_connected`, `github_unauthorized`, `github_unavailable`, `github_unreachable`, `holds_project`, `id_taken`, `inbox_refused`, `inbox_unreachable`, `init_failed`, `install_running`, `integrity_failed`, `invalid`, `key_refused`, `method_not_allowed`, `misdirected`, `needs_key`, `network`, `no_agent`, `no_catalog`, `no_forward`, `no_manager_engine`, `no_screen`, `no_tasks`, `no_terminal`, `no_voice`, `no_worktree`, `node_starting`, `not_a_checkout`, `not_a_folder`, `not_a_repository`, `not_binary`, `not_checked`, `not_found`, `not_here`, `not_json`, `not_let_in`, `not_modified`, `not_paired`, `not_project_root`, `not_running`, `not_started`, `not_supported`, `package_refused`, `path_exists`, `path_in_state_base`, `path_is_symlink`, `path_not_usable`, `path_protected`, `path_refused`, `path_unreadable`, `plugin_not_found`, `project_not_found`, `queue_changed`, `read_only`, `redacted`, `refused`, `registry_busy`, `registry_failed`, `registry_sign_in_refused`, `registry_unreadable`, `request_id_reused`, `restart_node`, `run_ambiguous`, `run_finished`, `same_history`, `self_update_off`, `serve_changed`, `settings_changed`, `settings_invalid`, `settings_unusable`, `setup_exists`, `setup_not_found`, `sign_in_refused`, `state_changed`, `stopping`, `stream_only`, `task_not_found`, `terminal_off`, `token_not_found`, `too_large`, `too_many`, `too_many_files`, `try_not_found`, `unknown`, `unknown_api_version`, `unknown_project`, `unknown_run`, `unknown_terminal`, `unknown_workspace`, `unsupported`, `unsupported_file`, `update_busy`, `update_unavailable`, `upgrade_required`, `voice_error`, `voice_key_refused`, `voice_provider_not_found`, `voice_provider_unavailable`, `voice_sample_failed`, `workspace_not_found`, `worktrees_unknown`, `agent_failed`, `agent_unreadable`, `alive`, `already_stopped`, `blocked`, `connectors`, `done`, `engine_not_signed_in`, `engine_too_old`, `folder_not_trusted`, `foreign_checkout`, `full`, `has_run`, `identity_unknown`, `no_lock`, `no_pipeline`, `not_gone`, `not_ready`, `not_stopped`, `run_over`, `sandbox_not_signed_in`, `starting`, `waiting`, `agents_failed`, `engine_limit`, `no_rule`, `UNKNOWN_PIPELINE`, `PIPELINE_AMBIGUOUS`, `PIPELINE_INVALID`, `UNKNOWN_NODE`, `NODE_NOT_RUNNING`, `ATTEMPT_MISMATCH`, `MISSING_REQUIRED_RESULT`, `INCOMPLETE_RESULT`, `INVALID_RESULT_ROWS`, `MISSING_REQUIRED_VALUE`, `RESULT_TOO_LARGE`, `CHECK_FAILED`, `STATE_MODIFIED_EXTERNALLY`, `UNSUPPORTED_FORMAT`, `UNSUPPORTED_FORMAT_FEATURE`, `UNKNOWN_RUN`, `INVALID_ARGUMENTS`, `STATE_LOCKED`, `UNKNOWN_OUTCOME`, `WORKDIR_MISSING`, `WORKDIR_INVALID`, `WORKDIR_CREATE_FAILED`, `CONFIG_INVALID`, `GIT_REQUIRED`, `PIPELINE_CHANGE_REFUSED`, `UNKNOWN_TOPIC`, `TASKS_DISABLED`, `TASK_NOT_FOUND`, `INVALID_TASK`, `TASK_UNSUPPORTED`, `TASK_TRANSITION_REFUSED`, `TASK_FIELDS_REQUIRED`, `TASK_RATE_LIMITED`, `TASK_AUTH_FAILED`, `TASK_ADAPTER_FAILED`, `TASK_KEY_UNAVAILABLE`, `TASK_ALREADY_DONE`, `NO_PROJECT`, `HISTORY_PATH_OUTSIDE_PROJECT`, `HISTORY_SESSION_UNREADABLE`, `INVALID_CURSOR`, `HISTORY_UNAVAILABLE`, `RUN_FINISHED`, `UNKNOWN_WORKSPACE`, `PATH_REFUSED`, `FILE_NOT_FOUND`, `SECRET_IN_RECORD`, `STALE_EPOCH`, `ARCHIVE_INVALID`, `PLUGIN_NOT_FOUND`, `PLUGIN_UNTRUSTED`, `PLUGIN_API_UNSUPPORTED`, `PLUGIN_INVALID`, `PLUGIN_FAILED`, `PLUGIN_UNSUPPORTED`, `PLUGIN_NETWORK_DENIED`, `PLUGIN_PERMISSION_DENIED`, `PLUGIN_NO_RUN`, `PLUGIN_SIGNED_OUT`, `PLUGIN_RATE_LIMITED`, `PLUGIN_RESPONSE_TOO_LARGE`, `PLUGIN_TIMEOUT`, `PLUGIN_CANCELLED`, `SIDECAR_IN_OTHER_STEP`, `SCREEN_HELD_BY_PERSON`, `SCREEN_NEEDS_WATCHER`, `ENV_AUTH_EXPIRED`, `ENV_NO_ACCESS`, `ENV_UNAVAILABLE`, `ENV_REJECTED`, `ENV_NOT_FOUND`, `ENV_RATE_LIMITED`, `GATE_COMMENTS_UNDECIDED`, `GATE_OUTDATED`, `GATE_RERUN_RUNNING`, `NOT_AT_GATE`, `CONNECTOR_UNAVAILABLE`, `SKILL_UNAVAILABLE`, `CONNECTOR_NOT_IN_STEP`, `CODE_AUTH_FAILED`, `CODE_RATE_LIMITED`, `CODE_NOT_FOUND`, `CODE_ADAPTER_FAILED`, `TEMPLATE_AMBIGUOUS`, `WORKSPACE_SETUP_FAILED`, `INVALID_ASK`, `QUESTION_OPEN`, `AMBIGUOUS_STEP`, `FINDINGS_UNANSWERED`, `RECHECK_NOT_ALLOWED`, `SETTINGS_CHANGED`, `SETTINGS_INVALID`, `SETTINGS_WRITE_FAILED`, `SETTINGS_NOT_ON_NODE`, `NOTHING_TO_CHANGE`, `INTERVENTION_OPEN`, `OVERRIDE_STALE`, `ROLE_REQUIRED`, `WORKSPACE_SETUP_MISSING`, `SANDBOX_MODE_UNAVAILABLE`, `WORKSPACE_MODE_CHANGED`, `API_MISMATCH`, `BAD_NODE_ADDRESS`, `BAD_NODE_SOCKET`, `BRIDGE_ERROR`, `CLI_UNAVAILABLE`, `DECLINED`, `KODEL_BAD_OUTPUT`, `KODEL_FAILED`, `KODEL_NOT_FOUND`, `KODEL_TIMEOUT`, `NODES_STORE_FAILED`, `NODE_BAD_ANSWER`, `NODE_CANCELLED`, `NODE_NOT_ANSWERING`, `NODE_NOT_PAIRED`, `NODE_PAIR_REFUSED`, `NODE_PATH_REFUSED`, `NODE_REQUEST_INVALID`, `NODE_START_FAILED`, `NODE_START_TIMEOUT`, `NODE_START_UNAVAILABLE`, `NODE_STREAM_BROKEN`, `NODE_TIMEOUT`, `NODE_TOO_MANY_STREAMS`, `NODE_UNKNOWN`, `NODE_UNREACHABLE`, `NOTIFY_FAILED`, `NOTIFY_INVALID`, `OPEN_FAILED`, `OPEN_INVALID`, `PICK_FAILED`, `PICK_INVALID`, `SAVE_FAILED`, `SAVE_INVALID`, `SSH_FAILED`, `TELEMETRY_REQUEST_INVALID`, `TRAY_FAILED`, `UPDATE_BUSY`, `UPDATE_FAILED`, `UPDATE_NONE`, `UPDATE_UNAVAILABLE`, `WINDOW_FAILED`, `other`

The actions of the desktop app are `app_node_setup`, `app_node_start`, `app_node_pair`, `app_node_install_ssh`, `app_node_select`, `app_node_forget`, `app_window_open`, `app_update_install`, `app_cli_install`, `app_folder_pick`.

## Calls that are not counted

- the window marks a result as seen by itself; its panel is counted: `POST /v1/automations/{automation}/starts/{start}/seen`
- a form reads what it offers: `POST /v1/node/voice/{provider}/models`, `POST /v1/projects/{id}/source-query/fields`, `POST /v1/projects/{id}/source-query/values`, `POST /v1/projects/{id}/source-query/count`
- a part of an action that is counted once: `POST /v1/dictation/{recording}/audio`
- a check before the action, which is counted itself: `POST /v1/projects/check`, `POST /v1/projects/{id}/runs/{run}/decisions/check`, `POST /v1/projects/{id}/runs/{run}/answers/check`, `POST /v1/projects/{id}/runs/{run}/ack/check`, `POST /v1/projects/{id}/runs/{run}/cancel/check`, `POST /v1/projects/{id}/runs/{run}/override/check`, `POST /v1/projects/{id}/runs/{run}/rerun/check`, `POST /v1/projects/{id}/runs/{run}/skip/check`, `POST /v1/projects/{id}/pipelines/check`
- a plugin's own page made the call: `POST /v1/projects/{id}/runs/{run}/places/{plugin}/call`
- an MCP client's call, not a person's: `POST /v1/node/mcp`, `DELETE /v1/node/mcp`
- the usage data itself: `POST /v1/telemetry/events`, `POST /v1/telemetry/delete`
- the shell is counted when it is opened (terminal_open): `GET /v1/projects/{id}/workspaces/{ws}/terminals/{term}/io`

## Adding an event

The rules are in `AGENTS.md`, "Usage data". The lists are in `packages/node-client/src/telemetry`; tests fail when a
route, a screen, a section, a dialog or a control has no name there. After a change run `bun scripts/telemetry-docs.ts`.
