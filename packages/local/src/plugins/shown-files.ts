/**
 * The files a plugin's tool shows the person in a session with no run (`ctx.attach`, docs/plugins.md): the worker's
 * server hands each to the session's holder (`FILE_OUT_METHOD`), which keeps it with the chat and puts it in the feed.
 */

/** A file for the person, as the server sends it. */
export interface ShownFile {
  plugin: string;
  name: string;
  bytes: Uint8Array;
}

let sink: ((file: ShownFile) => void) | undefined;

export const shownFiles = {
  /** The server's link to its holder; none: this server reaches no chat (a server a person started at a terminal). */
  connect(fn: ((file: ShownFile) => void) | undefined): void {
    sink = fn;
  },
  /** Whether a file can be shown here. */
  get open(): boolean {
    return sink !== undefined;
  },
  send(file: ShownFile): void {
    if (sink === undefined) throw new Error("this session has no chat to show a file in");
    sink(file);
  },
};
