import { join } from "node:path";
import type { ComputerSignIns } from "@shared/signIns";
import { expect, test } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  setup,
  tick,
  workComputer,
} from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { PI_CONTROL_PROFILE } from "../pi/controlProfile";
import { seedTask } from "../tasks/seedTask";
import { seedProject } from "../workspace/seedProject";

fakeCrewTimersEachTest();

const COMPUTER = "875ece86-3e09-4c54-a108-15fafad9b31b";

const SIGNED_IN: ComputerSignIns = {
  providers: [],
  accounts: [],
  quota: null,
  forges: {
    hosts: [{ host: "github.com", name: "GitHub" }],
    signIns: [{ host: "github.com", name: "GitHub", login: "octocat", state: "ok", since: 5 }],
  },
};

// The approved worker task-branch route needs bare fetch and push, not `git fetch origin`.
const SSH = "git@github.com:octocat/Hello-World.git";
const HTTPS = "https://github.com/octocat/Hello-World.git";

test.each([
  {
    name: "signed-in worker with SSH",
    origin: SSH,
    deviceId: COMPUTER,
    signedIn: true,
    routed: true,
  },
  { name: "worker with HTTPS", origin: HTTPS, deviceId: COMPUTER, signedIn: true, routed: false },
  {
    name: "signed-out worker with SSH",
    origin: SSH,
    deviceId: COMPUTER,
    signedIn: false,
    routed: false,
  },
  { name: "home with SSH", origin: SSH, deviceId: null, signedIn: true, routed: false },
])(
  "serves saved-remote guidance only when routed: $name",
  async ({ origin, deviceId, signedIn, routed }) => {
    const crew = fakeCrewmate();
    const work = scratchDir("task-git-remote-brief-");
    const machines = workComputer(COMPUTER, "Build computer", {
      signInsOf: async (computer: string) => (computer === COMPUTER && signedIn ? SIGNED_IN : null),
      served: async () => undefined,
      cutOffOf: () => undefined,
      signInWait: () => undefined,
      takesCheckDeclarations: () => true,
      folders: () => ({
        work,
        sessions: join(work, "sessions"),
        evidence: join(work, "evidence"),
        temp: join(work, "temp"),
      }),
      prepare: async () => ({ cwd: work, branch: "inf/update-readme" }),
      checkedOut: async () => null,
      factories: () => ({
        pi: { backend: "pi", controlProfile: PI_CONTROL_PROFILE, open: async () => crew },
      }),
      install: async () => ({ outcome: "skipped" }),
    });
    const { db, repos, supervisor, tasks } = setup(crew, { machines });
    const project = seedProject(db, {
      id: "hello-world",
      name: "Hello World",
      path: work,
      origin,
      delivery: "direct-pr",
    });
    if (deviceId) repos.setRunsOn(project.id, deviceId);
    const task = seedTask(tasks, {
      id: "t-update-readme",
      title: "Update the README",
      repoId: project.id,
      prompt: "Explain how to build the sample.",
      status: "queued",
      shape: { kind: "chore", deliverable: "change" },
    });
    await supervisor.starts.dispatchQueuedTask(task.id);
    await tick();
    expect(tasks.get(task.id)?.deviceId).toBe(deviceId);
    expect(crew.promptCalls[0]).toContain("Explain how to build the sample.");
    const guidance = "Use git fetch and git push without a remote argument.";
    if (routed) expect(crew.promptCalls[0]).toContain(guidance);
    else expect(crew.promptCalls[0]).not.toContain(guidance);
  },
);
