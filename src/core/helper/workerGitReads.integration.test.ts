import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { forgeOf } from "@shared/forge";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { type GitHttpHost, startGitHttpHost } from "../../../tests/helpers/gitHttpHost";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type GitRouteHandle, openWorkerGitRoute } from "../forge/gitEndpoint/openGitRoute";
import { hostEnv, withTaskGitKey } from "../hostEnv";
import { answerPlacementFacts } from "../placed/placementFacts";
import { originAnswers } from "../workspace/clone";
import { forgeAuthRequired } from "../workspace/forgeAuth";
import { git, inheritWorktreeRemotes } from "../workspace/git";
import { gitReadAddress } from "../workspace/gitReadTarget";
import { WorkspaceService } from "../workspace/workspaceService";
import { workerTaskRemote } from "./taskRemotes";
import { WorkingCopies } from "./workingCopies";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

const REPOSITORY = "octocat/Hello-World.git";
const ORIGIN = `git@github.com:${REPOSITORY}`;
const HTTPS = `https://github.com/${REPOSITORY}`;
const SIGN_IN = { user: "octocat", token: "disposable-worker-sign-in" };
const BASIC = `Basic ${Buffer.from(`${SIGN_IN.user}:${SIGN_IN.token}`).toString("base64")}`;
const HOST = "github.com";

let root: string;

let project: string;

let host: GitHttpHost;

let route: GitRouteHandle;

let signedIn = true;

let acceptsSignIn = true;

async function publish(words: string): Promise<string> {
  writeFileSync(join(project, "README.md"), words);
  await git(project, ["add", "README.md"]);
  await git(project, [
    "-c",
    "user.name=Octocat",
    "-c",
    "user.email=octocat@users.noreply.github.com",
    "commit",
    "-qm",
    words,
  ]);
  await git(project, ["push", "-q", "origin", "HEAD:main"]);
  return git(project, ["rev-parse", "HEAD"]);
}

beforeAll(async () => {
  root = scratchDir("infinitary-worker-git-reads-");
  const config = join(root, "gitconfig");
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  // Refuse either of the network routes that bypass the app without contacting GitHub.
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:http");
  await git(root, [
    "config",
    "--file",
    config,
    "url.https://github.com/.insteadOf",
    "git@github.com:",
  ]);
  const remotes = join(root, "github");
  const bare = join(remotes, REPOSITORY);
  mkdirSync(join(remotes, "octocat"), { recursive: true });
  await git(root, ["init", "-q", "--bare", "--initial-branch=main", bare]);
  project = join(root, "seed");
  await git(root, ["init", "-q", "--initial-branch=main", project]);
  await git(project, ["remote", "add", "origin", bare]);
  await publish("Hello World");
  host = await startGitHttpHost((header) => acceptsSignIn && header === BASIC);
  host.setRoot(remotes);
  route = await openWorkerGitRoute({
    dir: join(root, "route"),
    helper: join(__dirname, "../../../resources/git-credential-infinitary"),
    packaged: true,
    upstream: () => ({ origin: host.origin }),
    resetHosts: () => [HOST],
    signIns: {
      routedGitHosts: () => (signedIn ? [HOST] : []),
      gitSignIn: async () => (signedIn ? SIGN_IN : undefined),
      noteGit: () => {},
      rejected: () => {},
    },
  });
});

afterAll(async () => {
  route?.close();
  await host?.close();
  vi.unstubAllEnvs();
});

// Regression: Git applies an existing SSH-to-HTTPS rewrite only once, skipping the app's HTTPS route.
test("prepares fresh and cached SSH working copies with the worker's sign-in and keeps the original address", async () => {
  const copies = new WorkingCopies(join(root, "worker"), { pool: false, signedInTo: () => true });
  const first = await copies.prepare("t-first", { origin: ORIGIN });
  expect(first).toMatchObject({ cloned: true, signedIn: true });
  expect(await git(first.dir, ["show", "HEAD:README.md"])).toBe("Hello World");

  const revision = await publish("Hello from main after the first checkout");
  const second = await copies.prepare("t-second", { origin: ORIGIN });
  expect(second.cloned).toBe(false);
  expect(await git(second.dir, ["rev-parse", "HEAD"])).toBe(revision);
  expect(await git(second.dir, ["config", "--get", "remote.origin.url"])).toBe(ORIGIN);
  expect(await git(second.dir, ["rev-parse", "refs/remotes/origin/main"])).toBe(revision);
  expect(await copies.status("t-second")).toMatchObject({ dirty: false, unlandedCommits: 0 });
  const fetched = host.seen.filter((exchange) => exchange.body.includes("want "));
  expect(fetched.map(({ url, status, headers }) => [url, status, headers.authorization])).toEqual([
    [`/${REPOSITORY}/git-upload-pack`, 200, BASIC],
    [`/${REPOSITORY}/git-upload-pack`, 200, BASIC],
  ]);
});

test.each([
  `ssh://git@github.com/${REPOSITORY}`,
  `ssh://git@github.com:22/${REPOSITORY}`,
  `ssh://git@ssh.github.com:443/${REPOSITORY}`,
  HTTPS,
])("reads %s through real smart Git HTTP with the worker sign-in", async (origin) => {
  const start = host.seen.length;
  await originAnswers(origin, root, 5_000);
  expect(host.seen.slice(start)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        url: `/${REPOSITORY}/info/refs?service=git-upload-pack`,
        status: 200,
        headers: expect.objectContaining({ authorization: BASIC }),
      }),
    ]),
  );
});

const SSH_ORIGINS = [
  ORIGIN,
  `ssh://git@github.com/${REPOSITORY}`,
  `ssh://git@github.com:22/${REPOSITORY}`,
  `ssh://git@ssh.github.com:443/${REPOSITORY}`,
];

const UNROUTED_ORIGINS = [
  HTTPS,
  `git@github.com.example:${REPOSITORY}`,
  `git@gh-work:${REPOSITORY}`,
  `git@gitlab.com:${REPOSITORY}`,
  `ssh://git@github.com:2222/${REPOSITORY}`,
  `ssh://other@github.com/${REPOSITORY}`,
  `ssh://git@ssh.github.com:22/${REPOSITORY}`,
  "git@github.com:octocat/..",
];

function endpointRead(): string {
  return `${route.endpoint.address}/forge/${HOST}/${REPOSITORY}`;
}

// Exhaust every declared address, padding, trailing-slash and worker sign-in combination.
test("routes only standard GitHub SSH reads while the worker has its GitHub sign-in", () => {
  for (const address of [...SSH_ORIGINS, ...UNROUTED_ORIGINS]) {
    const supported = SSH_ORIGINS.includes(address);
    for (const [prefix, suffix] of [
      ["", ""],
      [" ", " "],
      ["\t", "\r\n"],
    ]) {
      for (const slash of ["", "/"]) {
        const origin = `${prefix}${address}${slash}${suffix}`;
        if (supported) expect(forgeOf(origin)).toMatchObject({ kind: "github", host: HOST });
        expect(gitReadAddress(origin), origin).toBe(supported ? endpointRead() : origin);
        signedIn = false;
        try {
          expect(gitReadAddress(origin), origin).toBe(origin);
        } finally {
          signedIn = true;
        }
      }
    }
  }
});

// Cross each project spelling and target with each Git error class, not just the observed pair.
test("holds a signed-in worker only for authentication rejected at its own Git endpoint", () => {
  const targets = [
    endpointRead(),
    HTTPS,
    `http://127.0.0.1:1/forge/${HOST}/${REPOSITORY}`,
    "https://github.com.example/",
  ];
  for (const origin of [...SSH_ORIGINS, HTTPS]) {
    for (const target of targets) {
      const errors = [
        `fatal: Authentication failed for '${target}'`,
        `fatal: could not read Username for '${target}': terminal prompts disabled`,
        `fatal: unable to access '${target}': Failed to connect`,
        `fatal: unable to access '${target}': The requested URL returned error: 403`,
      ];
      const [rejection, ...other] = errors;
      expect(forgeAuthRequired(origin, { stderr: rejection })?.host, `${origin} at ${target}`).toBe(
        target === targets[0] ? HOST : undefined,
      );
      for (const stderr of other)
        expect(forgeAuthRequired(origin, { stderr }), stderr).toBeUndefined();
    }
  }
});

test("reports project access to Automatic placement through the signed-in worker route", async () => {
  const answer = await answerPlacementFacts(
    [{ origin: ORIGIN, tools: ["git"] }],
    root,
    async () => null,
  );
  expect(answer).toMatchObject({ projectAccess: "available", tools: { git: "available" } });
});

function workspaceIn(repo: string): WorkspaceService {
  return new WorkspaceService(
    {
      worktreesDir: join(repo, "worktrees"),
      worktreeTrashDir: join(repo, "trash"),
      worktreePoolDir: join(repo, "pool"),
      defaultWorkspaceDir: repo,
    },
    { pool: false },
  );
}

test("fetches an approved commit through the worker route without changing the saved address", async () => {
  const repo = join(root, "approved");
  const saved = `  ssh://git@ssh.github.com:443/${REPOSITORY}/\r\n`;
  await git(root, ["init", "-q", "--initial-branch=main", repo]);
  await git(repo, ["config", "remote.origin.url", saved]);
  const head = await git(project, ["rev-parse", "HEAD"]);
  await expect(workspaceIn(repo).approvedBaseAt(repo, head, "main")).resolves.toMatchObject({
    sha: head,
  });
  expect(await git(repo, ["config", "--null", "--get", "remote.origin.url"], { trim: false })).toBe(
    `${saved}\0`,
  );
});

// Approved task-branch route: only standard GitHub SSH on a signed-in work computer is rebound.
test("keeps explicit push destinations while routing standard GitHub SSH task remotes", () => {
  const alias = "git@gh-work:octocat/Hello-World.git";
  const fork = "octodog/Hello-World.git";
  const signedInPushes = [
    [undefined, undefined],
    [`git@github.com:${fork}`, `https://github.com/${fork}`],
    [`https://github.com/${fork}`, `https://github.com/${fork}`],
    [`git@gh-work:${fork}`, `git@gh-work:${fork}`],
  ];
  for (const [pushOrigin, expected] of signedInPushes) {
    for (const origin of SSH_ORIGINS)
      expect(workerTaskRemote({ origin, pushOrigin })).toEqual({
        origin: HTTPS,
        pushOrigin: expected,
      });
    for (const origin of [HTTPS, alias])
      expect(workerTaskRemote({ origin, pushOrigin })).toEqual(
        pushOrigin ? { origin, pushOrigin } : undefined,
      );
  }
  signedIn = false;
  try {
    for (const origin of SSH_ORIGINS) {
      expect(workerTaskRemote({ origin })).toBeUndefined();
      const pushOrigin = `git@github.com:${fork}`;
      expect(workerTaskRemote({ origin, pushOrigin })).toEqual({ origin, pushOrigin });
    }
  } finally {
    signedIn = true;
  }
});

test("fetches and pushes the approved task branch through the endpoint from a newly prepared or reused copy", async () => {
  const copies = new WorkingCopies(join(root, "worker-task-branch"), { pool: false });
  const task = "t-hello-world";
  const branch = "inf/update-readme";
  route.attach({
    ownedBranches: async (id) => ((await copies.branchOf(id)) === branch ? [branch] : []),
  });
  const { dir } = await copies.prepare(task, { origin: ORIGIN }, undefined, undefined, branch);
  const tracking = `refs/remotes/infinitary-${branch}/main`;
  const env = hostEnv(withTaskGitKey(undefined, task)?.env);
  const shellGit = (...args: string[]) => promisify(execFile)("git", args, { cwd: dir, env });
  const updated = await publish("Hello World from upstream");
  await shellGit("fetch");
  expect(await git(dir, ["rev-parse", tracking])).toBe(updated);
  await git(dir, ["merge", "--ff-only", tracking]);
  expect(await copies.status(task)).toMatchObject({ dirty: false, unlandedCommits: 0 });
  writeFileSync(join(dir, "README.md"), "Hello World from the task\n");
  await git(dir, [
    "-c",
    "user.name=Octocat",
    "-c",
    "user.email=octocat@users.noreply.github.com",
    "commit",
    "-qam",
    "Update README greeting",
  ]);
  await expect(
    promisify(execFile)("git", ["push"], { cwd: dir, env: hostEnv() }),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("this key fetches only, it pushes nothing"),
  });
  await shellGit("push");
  const bare = join(root, "github", REPOSITORY);
  expect(await git(bare, ["show", `refs/heads/${branch}:README.md`])).toBe(
    "Hello World from the task",
  );
  expect(await git(dir, ["config", "--get", "remote.origin.url"])).toBe(ORIGIN);

  // A copy prepared by an older app still has its dedicated remote on SSH.
  await inheritWorktreeRemotes(dir, dir, { origin: ORIGIN }, branch);
  expect((await copies.prepare(task, { origin: ORIGIN }, undefined, undefined, branch)).dir).toBe(
    dir,
  );
  const next = await publish("Hello World from upstream again");
  await shellGit("fetch");
  expect(await git(dir, ["rev-parse", tracking])).toBe(next);
  expect(host.seen).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ url: `/${REPOSITORY}/git-receive-pack`, status: 200 }),
    ]),
  );
});

test("still requests a sign-in when GitHub rejects the worker's credential through the endpoint", async () => {
  acceptsSignIn = false;
  const copies = new WorkingCopies(join(root, "worker-refused"), { pool: false });
  try {
    await expect(copies.prepare("t-refused", { origin: ORIGIN })).rejects.toMatchObject({
      name: "ForgeAuthRequiredError",
      host: HOST,
    });
  } finally {
    acceptsSignIn = true;
  }
});

// A warm start uses an HTTPS task remote whose transport expands to loopback, not a second forge.
test("holds a warm checkout when GitHub rejects the cached project's task-remote fetch", async () => {
  const copies = new WorkingCopies(join(root, "worker-cached-refusal"), { pool: false });
  await copies.prepare("t-cached-first", { origin: ORIGIN });
  acceptsSignIn = false;
  try {
    await expect(copies.prepare("t-cached-refused", { origin: ORIGIN })).rejects.toMatchObject({
      name: "ForgeAuthRequiredError",
      host: HOST,
    });
  } finally {
    acceptsSignIn = true;
  }
});

// A changed project address still gets a separate review base; it does not advance the old origin.
test("uses a different repository for review without replacing the cached project's tracking ref", async () => {
  const different = "octocat/Hello-World-fork.git";
  const bare = join(root, "github", different);
  await git(root, ["clone", "--quiet", "--bare", project, bare]);
  const forkHead = await git(bare, ["rev-parse", "HEAD"]);
  const originHead = await publish("Hello World from the original project only");
  const copies = new WorkingCopies(join(root, "worker-review-remote"), { pool: false });
  const branch = "inf/review-readme";
  const { dir } = await copies.prepare(
    "t-review-remote",
    { origin: ORIGIN },
    undefined,
    undefined,
    branch,
  );
  await inheritWorktreeRemotes(dir, dir, { origin: `https://github.com/${different}` }, branch);
  const workspace = workspaceIn(dir);
  acceptsSignIn = false;
  try {
    await expect(workspace.routedReviewBase(dir, branch)).rejects.toMatchObject({
      name: "ForgeAuthRequiredError",
      host: HOST,
    });
  } finally {
    acceptsSignIn = true;
  }
  const reviewed = await workspace.routedReviewBase(dir, branch);
  expect(reviewed).toBe(`refs/remotes/infinitary-${branch}/main`);
  expect(await git(dir, ["rev-parse", reviewed ?? "HEAD"])).toBe(forkHead);
  expect(await git(dir, ["rev-parse", "refs/remotes/origin/main"])).toBe(originHead);
});

test("keeps the existing missing-sign-in result when the worker does not have a sign-in", () => {
  signedIn = false;
  try {
    expect(gitReadAddress(ORIGIN)).toBe(ORIGIN);
    expect(
      forgeAuthRequired(ORIGIN, {
        stderr:
          "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      }),
    ).toMatchObject({ name: "ForgeAuthRequiredError", host: HOST });
  } finally {
    signedIn = true;
  }
});
