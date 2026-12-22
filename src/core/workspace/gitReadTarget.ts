import { GITHUB_COM, githubSshRepository } from "@shared/forge";
import { workerGitHubReadBase } from "../hostEnv";
import { resolveCommit } from "./changeReading";
import { configValues, effectiveConfigValues, git, taskRemoteName } from "./git";

/** Git rewrites a URL only once, and an earlier equal prefix wins. Use the endpoint as the read target, not as the saved remote. */
export function gitReadAddress(origin: string): string {
  const repository = githubSshRepository(origin);
  const route = repository && workerGitHubReadBase();
  return route ? `${route}${repository}` : origin;
}

/** Read Git's first configured fetch URL, not the transport selected by `insteadOf`. */
export async function gitRemoteOrigin(repo: string, remote: string): Promise<string> {
  const configured = await configValues(repo, [], `remote.${remote}.url`);
  return effectiveConfigValues(configured)[0] ?? "";
}

export async function gitReadRemote(repo: string, remote: string): Promise<string> {
  const route = workerGitHubReadBase();
  if (!route) return remote;
  const origin = await gitRemoteOrigin(repo, remote).catch(() => "");
  const repository = githubSshRepository(origin);
  return repository ? `${route}${repository}` : remote;
}

export function githubHttpsForSsh(origin: string): string | undefined {
  const repo = githubSshRepository(origin);
  return repo ? `https://${GITHUB_COM}/${repo}` : undefined;
}

/** An HTTPS task remote for the cached SSH project may also advance that project's tracking ref. */
async function mirrorsSshOrigin(repo: string, remote: string): Promise<boolean> {
  if (remote === "origin") return false;
  const [origin, address] = await Promise.all([
    gitRemoteOrigin(repo, "origin"),
    gitRemoteOrigin(repo, remote),
  ]);
  return githubHttpsForSsh(origin) === address;
}

export async function differentReviewOrigin(repo: string, remote: string): Promise<string> {
  const origin = await gitRemoteOrigin(repo, remote).catch(() => "");
  if (!origin) return "";
  const address = async (name: string) =>
    git(repo, ["ls-remote", "--get-url", "--", await gitReadRemote(repo, name)]).catch(() => "");
  const [review, base] = await Promise.all([address(remote), address("origin")]);
  return !review || review === base ? "" : origin;
}

type IntegrationTips = { defaultBranch: string; taskBranch: string };

export async function originIntegrationTips(
  repo: string,
  { defaultBranch, taskBranch }: IntegrationTips,
): Promise<string[]> {
  const remote = taskRemoteName(taskBranch);
  const local = `refs/heads/${defaultBranch}`;
  if (!(await mirrorsSshOrigin(repo, remote).catch(() => false))) return [local];
  return [local, `refs/remotes/origin/${defaultBranch}`, `refs/remotes/${remote}/${defaultBranch}`];
}

const DECLARED_BRANCH = /^ref: refs\/heads\/(\S+)\s+HEAD$/m;

type RemoteHeadRead = { timeoutMs: number };

export async function gitReadRemoteDefaultBranch(
  repo: string,
  remote: string,
  { timeoutMs }: RemoteHeadRead,
): Promise<string | undefined> {
  const target = await gitReadRemote(repo, remote);
  const declared = await git(repo, ["ls-remote", "--symref", "--", target, "HEAD"], {
    timeoutMs,
    env: { GIT_TERMINAL_PROMPT: "0" },
  });
  return DECLARED_BRANCH.exec(declared)?.[1];
}

type GitReadFetch = { ref: string; mirror?: string; timeoutMs: number };

export async function fetchGitReadRef(
  repo: string,
  remote: string,
  { ref, mirror, timeoutMs }: GitReadFetch,
): Promise<void> {
  const target = await gitReadRemote(repo, remote);
  const refs = mirror ? ["--atomic", target, ref, mirror] : [target, ref];
  await git(repo, ["fetch", "--quiet", "--no-tags", ...refs], {
    timeoutMs,
    env: { GIT_TERMINAL_PROMPT: "0" },
  });
}

/** A fetch overtaken by another fetch of the same ref runs again, this many times in all. */
const FETCH_ATTEMPTS = 3;

type TrackingFetch = { branch: string; remote: string; timeoutMs: number };

export async function fetchTrackingBranch(
  repo: string,
  { branch, remote, timeoutMs }: TrackingFetch,
): Promise<void> {
  const tracking = `refs/remotes/${remote}/${branch}`;
  const mirror = (await mirrorsSshOrigin(repo, remote))
    ? `refs/remotes/origin/${branch}`
    : undefined;
  const ref = `+refs/heads/${branch}:${tracking}`;
  const mirroredRef = mirror && `+refs/heads/${branch}:${mirror}`;
  const refs = mirror ? [tracking, mirror] : [tracking];
  const read = async () =>
    (await Promise.all(refs.map((name) => resolveCommit(repo, name)))).join(";");
  for (let attempt = 1; ; attempt++) {
    const before = await read();
    try {
      await fetchGitReadRef(repo, remote, { ref, mirror: mirroredRef, timeoutMs });
      return;
    } catch (caught) {
      if (attempt >= FETCH_ATTEMPTS || (await read()) === before) throw caught;
    }
  }
}
