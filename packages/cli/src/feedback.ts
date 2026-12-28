/**
 * The client of the kodel feedback inbox (`docs/feedback.md`), for `kodel feedback` and the node. It sends what the
 * person wrote and attached, and a small description of the environment: nothing from a repository or a run.
 */

import { arch, platform, release } from "node:os";
import type { FeedbackType } from "@kodel-ai/pipeline-core";

/** Fixed on purpose: text and context must not be redirected elsewhere by a flag or a variable. */
export const FEEDBACK_ENDPOINT = "https://kodel.ai/api/feedback";

const TIMEOUT_MS = 15_000;
/** A file of 10 MB over a slow link. */
const UPLOAD_TIMEOUT_MS = 180_000;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The system by the name and the major version its person knows it by; a build number would tell machines apart. */
export function systemName(os: string = platform(), version: string = release()): string {
  const [major = 0, , build = 0] = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  if (os === "darwin") {
    // Darwin 24 is macOS 15; from Darwin 25 Apple names the system by the year, macOS 26.
    return `macOS ${major >= 25 ? major + 1 : major - 9}`;
  }
  if (os === "win32") return `Windows ${build >= 22_000 ? 11 : major}`;
  return `${os === "linux" ? "Linux" : os} ${major}`;
}

/** What the person is running; nothing from the repository, the run or the environment variables. */
export function feedbackContext(version: string): Record<string, string> {
  const major = (v: string) => v.split(".")[0] ?? v;
  return {
    // The inbox is shared with `kodelctl`, which sends its own `kodelctlVersion` instead.
    app: "kodel",
    kodelVersion: version,
    os: systemName(),
    arch: arch(),
    runtime: process.versions.bun
      ? `Bun ${major(process.versions.bun)}`
      : `Node ${major(process.versions.node)}`,
  };
}

/** Why the inbox did not do it: `status` 0 when it was not reached, `code` its own word. */
export class InboxError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

async function ask(fetcher: Fetch, path: string, init: RequestInit): Promise<unknown> {
  const response = await fetcher(`${FEEDBACK_ENDPOINT}${path}`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    ...init,
    // A redirect would send the text and the context to an address the person was not shown.
    redirect: "error",
  }).catch((error: unknown) => {
    // "fetch failed" alone does not tell a DNS failure from a refused connection; the cause does.
    const cause = error instanceof Error ? error.cause : undefined;
    const why =
      cause instanceof Error ? cause.message : error instanceof Error ? error.message : "";
    throw new InboxError(`could not reach the feedback inbox: ${why}`.trim(), 0);
  });
  const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
  if (response.ok) return body;
  const code = typeof body?.error === "string" ? body.error.slice(0, 100) : undefined;
  throw new InboxError(
    `the feedback inbox refused it: ${
      response.status === 429
        ? "too many reports, try again in a few minutes"
        : code
          ? `${code} (HTTP ${response.status})`
          : `HTTP ${response.status}`
    }`,
    response.status,
    code,
  );
}

const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

function idOf(body: unknown): string {
  const id = (body as { id?: unknown } | undefined)?.id;
  if (typeof id !== "string") throw new InboxError("the feedback inbox sent no id", 502);
  return id;
}

export const submitFeedback = async (
  fetcher: Fetch,
  input: { type: FeedbackType; message: string; context?: Record<string, string> },
): Promise<string> => {
  const id = idOf(await ask(fetcher, "", post(input)));
  if (!/^fb_[0-9a-f]{16}$/.test(id)) {
    throw new InboxError("the feedback inbox answered with an id of no known form", 502);
  }
  return id;
};

/** The answer as the inbox gave it: the caller checks it. */
export const readFeedback = (fetcher: Fetch, id: string): Promise<unknown> =>
  ask(fetcher, `/${id}`, {});

export const replyFeedback = async (fetcher: Fetch, id: string, text: string): Promise<string> =>
  idOf(await ask(fetcher, `/${id}/messages`, post({ text })));

/** A file of the first message, or of the reply `message`. */
export const attachFeedback = async (
  fetcher: Fetch,
  id: string,
  file: { name: string; bytes: Uint8Array<ArrayBuffer>; message?: string },
): Promise<string> =>
  idOf(
    await ask(
      fetcher,
      `/${id}/files?${new URLSearchParams({
        name: file.name,
        ...(file.message === undefined ? {} : { message: file.message }),
      })}`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: file.bytes,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      },
    ),
  );

export const deleteFeedback = async (fetcher: Fetch, id: string): Promise<void> => {
  await ask(fetcher, `/${id}`, { method: "DELETE" });
};
