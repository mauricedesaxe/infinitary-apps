import { workerGitHubReadBase } from "../hostEnv";
import { git, inheritWorktreeRemotes, taskRemoteName } from "../workspace/git";
import { githubHttpsForSsh } from "../workspace/gitReadTarget";

type ProjectRemote = { origin: string; pushOrigin?: string };

type PreparedBranch = { repoDir: string; cwd: string; branch: string };

type ExpectedRemote = { project: ProjectRemote; dedicated: boolean };

/** Persist native HTTPS, not a local endpoint address that changes when the service restarts. */
export function workerTaskRemote(project: ProjectRemote | undefined): ProjectRemote | undefined {
  if (!project) return undefined;
  const origin = githubHttpsForSsh(project.origin);
  if (!origin || !workerGitHubReadBase()) return project.pushOrigin ? project : undefined;
  const pushOrigin =
    project.pushOrigin && (githubHttpsForSsh(project.pushOrigin) ?? project.pushOrigin);
  return { origin, pushOrigin };
}

export async function keepWorkerTaskRemote(
  copy: PreparedBranch,
  project: ProjectRemote,
): Promise<void> {
  const remote = workerTaskRemote(project) ?? project;
  const routed = () => hasProjectRemote(copy, { project: remote, dedicated: remote !== project });
  if (await routed().catch(() => false)) return;
  await inheritWorktreeRemotes(copy.repoDir, copy.cwd, remote, copy.branch);
  if (!(await routed()))
    throw new Error("The working copy's fetch and push do not use the approved project route.");
}

async function hasProjectRemote(
  { cwd, branch }: PreparedBranch,
  { project, dedicated }: ExpectedRemote,
): Promise<boolean> {
  const read = (key: string) => git(cwd, ["config", "--get", key]).catch(() => "");
  const fetch = (await read(`branch.${branch}.remote`)) || "origin";
  const push =
    (await read(`branch.${branch}.pushRemote`)) || (await read("remote.pushDefault")) || fetch;
  if (dedicated && (fetch !== taskRemoteName(branch) || push !== fetch)) return false;
  const fetchUrls = await git(cwd, ["remote", "get-url", "--all", fetch]);
  const pushUrls = await git(cwd, ["remote", "get-url", "--push", "--all", push]);
  const rewritten = (url: string) => git(cwd, ["ls-remote", "--get-url", "--", url]);
  const pushOrigin = project.pushOrigin ?? project.origin;
  return (
    fetchUrls === (await rewritten(project.origin)) &&
    (pushUrls === pushOrigin || pushUrls === (await rewritten(pushOrigin)))
  );
}
