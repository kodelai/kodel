# Feedback to the kodel developers

You report a bug or an idea about kodel from the window, and the developers answer you there. An agent may write the
text for you; only you send it.

## In the window

**Feedback** at the foot of the left column opens the panel. The number on it counts the drafts agents left and the
requests with a reply you have not read.

- **My requests** lists what you sent, with where each stands: Sent, Reviewed, In progress, Done, Declined. "Deleted"
  means the developers no longer keep it.
- A request opens as a dialog: your messages, the developers' answers, and a field to reply, whatever its status.
- **New request** takes a type (Bug, Idea, Other), a text of up to 8000 characters and files.
- **Delete** removes the request with its replies and files, at kodel.ai and on the node.

A message takes up to 5 files of up to 10 MB each: PNG, JPEG, WebP, GIF, TXT, LOG, MD, JSON, YAML and PDF. Attach them
with the button, paste them or drop them on the form. The text goes first, then its files one by one; when a file
fails, the text is not lost, and **Try again** sends the file. When the answer of kodel.ai is lost on the way, the
window says it was not sent although it may have been: sending again then makes a second request.

From a terminal, `kodel feedback` sends a text after showing you all of it.

## What an agent may do

A manager and a worker have one tool, `feedback_propose {type, message}` (`run_id` too, for the agent of a run). It
**sends nothing**: it keeps a draft on the node. The draft waits in the panel, and in the manager's conversation it is
a card (`ui://kodel/feedback-draft`, shown again with `show_feedback_draft`), with **Send**, **Edit** and **Discard**.
At most 20 drafts wait at a time. The agent attaches no file, and it is not told whether you sent the draft or what the
developers answered.

`kodel feedback` refuses inside an agent kodel started and names the tool. A token of the node's MCP address needs the
right to propose (`docs/web.md`).

## What is sent

- The type, your text and your files.
- With a new request: the version of kodel, the system with its major version
  (`macOS 15`), the processor's architecture, and the runtime with its major version (`Node 26`). The (i) beside Send
  lists them.

Nothing else goes along: no e-mail address, name, path, project, run, task or log, and no id of the installation. Your
IP address reaches kodel.ai as with any request over the internet. The privacy policy is at
<https://kodel.ai/privacy>.

Before a message leaves the machine:

- text, and the text files you attach, go through the same redaction of secrets as the history (`redact`). It finds
  known shapes of secrets, not everything: read what you send.
- the metadata of an image (the place, the camera, the author) is cut out. A picture that cannot be read through is
  refused, not sent as it is.
- the picture itself and a PDF are **not scanned**: look at what they show. A PDF keeps its own metadata.

## Where it is kept

The node keeps the drafts and the list of your requests in `feedback/` of its state base (`~/.kodel` by default). A
request there holds the id under which kodel.ai knows it. That id opens the request to anybody who has it, so the
window, the audit and the agents see the node's own id (`fr_…`) instead. A text sent with `kodel feedback` is not in
the list: the command prints its id once. The texts of the dialog are read
from kodel.ai when you open a request and are not kept on the node, so a dialog needs the network; the list does not.

The node has no timer for this. While a window is used it asks kodel.ai about the requests that may have news at most
once an hour, and when you open the panel (at most twice a minute). A node with no request asks nothing.

## The calls of the node

They are yours, for a paired device, like the other calls of the window; an agent never makes them (`AGENTS.md`).

| Call | What it does |
| --- | --- |
| `GET /v1/node/feedback[?look=1]` | The drafts and the requests; `look=1` asks kodel.ai first |
| `POST /v1/node/feedback {type, message, draft?}` | Sends a new request; `draft` is the draft it came from, removed once sent |
| `DELETE /v1/node/feedback/drafts/{draft}` | Discards a draft |
| `GET /v1/node/feedback/{request}` | The dialog, read from kodel.ai; its replies count as read |
| `POST /v1/node/feedback/{request}/messages {text}` | A reply; answers the id of the message, for its files |
| `POST /v1/node/feedback/{request}/files[?message=]` | One file, as bytes with its name in `x-kodel-filename` |
| `DELETE /v1/node/feedback/{request}` | Deletes the request at kodel.ai, then on the node |

The audit of the node says that something was sent and which request it was, never the text.
