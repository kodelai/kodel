/** @jsxImportSource preact */
/** The node's sign-in to GitHub offered where a project needs it: its empty board, a template, a start (G-06, G-01). */
import type { GitHubView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { GitHubSignIn, useGitHubSignIn } from "./github-sign-in";
import { githubRepoOf } from "./source-form-model";

/** The project's repository on GitHub; `null` when it has none, undefined until the node has said. */
export function useGithubRepo(project: string | undefined): string | null | undefined {
  const api = useClient();
  const [found, setFound] = useState<{ project: string; repo: string | null }>();
  useEffect(() => {
    if (project === undefined || project === "") return;
    let live = true;
    api.repositories(project).then(
      (r) => live && setFound({ project, repo: githubRepoOf(r) ?? null }),
      () => live && setFound({ project, repo: null }),
    );
    return () => {
      live = false;
    };
  }, [project]);
  return found !== undefined && found.project === project ? found.repo : undefined;
}

/** The node's sign-in to GitHub, read while `on`; undefined until the node has said, or when it cannot. */
export function useGithub(on: boolean): [GitHubView | undefined, (g: GitHubView) => void] {
  const api = useClient();
  const [github, setGithub] = useState<GitHubView | undefined>(undefined);
  useEffect(() => {
    if (!on) return;
    let live = true;
    api.github().then(
      (g) => live && setGithub(g),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [on]);
  return [github, setGithub];
}

/** Whether the node can act on GitHub now. */
export const signedInTo = (g: GitHubView): boolean => g.connected && g.problem === undefined;

/** The sign-in itself, here and not in the node's settings. */
export function ConnectGithub(props: {
  github: GitHubView;
  onChange: (g: GitHubView) => void;
  /** What signing in is for. */
  intro: string;
}) {
  const signIn = useGitHubSignIn(props.github, props.onChange);
  return <GitHubSignIn github={props.github} signIn={signIn} intro={props.intro} />;
}
