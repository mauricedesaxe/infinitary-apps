import { GITHUB_COM, githubSshRepository } from "@shared/forge";
import type { TaskRecord } from "../storage/taskRecords";
import type { CrewBriefHost } from "./crewBrief";
import type { CrewSupervisorOptions } from "./crewSupervisorOptions";

// i18n-exempt: instructions served to the model stay in English.
const SAVED_REMOTE =
  "This task's branch has its own saved Git remote. Use git fetch and git push without a remote argument. Its branch.<branch>.remote setting names the saved remote; use that remote's default-branch tracking ref when bringing this branch up to date. Origin belongs to the project folder and may change.";

type RemoteReads = Pick<CrewSupervisorOptions, "repos" | "machines">;

type TaskPlace = Pick<CrewBriefHost, "machineOf">;

export async function savedGitRemoteBrief(
  record: TaskRecord | undefined,
  { repos, machines }: RemoteReads,
  place: TaskPlace,
): Promise<string | undefined> {
  if (!record?.branch) return undefined;
  if (record.delivery?.publicationOrigin) return SAVED_REMOTE;
  const origin = record.repoId ? repos.get(record.repoId)?.origin : undefined;
  if (!origin || !githubSshRepository(origin)) return undefined;
  return (await githubSignedIn(place.machineOf(record.id), machines)) ? SAVED_REMOTE : undefined;
}

async function githubSignedIn(
  machine: string,
  machines: RemoteReads["machines"],
): Promise<boolean> {
  // This port reads joined-computer reports, not the home's sign-ins.
  const report = await machines?.signInsOf(machine).catch(() => null);
  return (
    report?.forges?.signIns.some(({ host, state }) => host === GITHUB_COM && state === "ok") ??
    false
  );
}
