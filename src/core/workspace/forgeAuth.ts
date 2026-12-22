import { forgeOf, forgePlace, GITHUB_COM, type KnownForgeHost } from "@shared/forge";
import { signInHost, signsInTo } from "@shared/forgeKinds";
import { workerGitHubReadBase } from "../hostEnv";

const REGEXP_META = /[.*+?^${}()|[\]\\]/g;
const AUTH_FAILED = /Authentication failed for/i;
const USERNAME_UNREAD = /could not read Username for/i;
const PROMPTS_DISABLED = /terminal prompts disabled/i;

function gitErrorLines(caught: unknown): string[] {
  if (!caught || typeof caught !== "object") return [];
  return ["stderr" in caught && caught.stderr, "message" in caught && caught.message]
    .filter((part): part is string => typeof part === "string")
    .flatMap((part) => part.split("\n"));
}

/** A host refusal that the app's own sign-in for that host can recover. */
export class ForgeAuthRequiredError extends Error {
  constructor(
    message: string,
    /** The host whose sign-in is needed: the task waits behind `forge-sign-in:<host>`. */
    readonly host: string = GITHUB_COM,
    /** The person's word for it: "GitHub", or the host's own address. */
    readonly place: string = "GitHub",
  ) {
    super(message);
    this.name = "ForgeAuthRequiredError";
  }
}

/**
 * Classify only git's definitive HTTPS credential prompts/refusals for an
 * origin on a host the app signs in to - github.com, or a host on the
 * person's own server it knows (`known`). Connection, DNS, timeout, SSH
 * and other-host failures remain ordinary fetch failures.
 */
export function forgeAuthRequired(
  origin: string | null | undefined,
  caught: unknown,
  known: readonly KnownForgeHost[] = [],
): ForgeAuthRequiredError | undefined {
  const where = forgeOf(origin, known);
  // The kinds of host the app signs in to itself, whose git refusal its own
  // sign-in can recover: GitHub, on github.com and on the person's own
  // server, GitLab on gitlab.com or a known self-hosted server, and
  // Bitbucket on bitbucket.org.
  if (!signsInTo(where.kind) || !where.host) return undefined;
  // A kind such as GitLab or Bitbucket is held only where the caller knows it as that
  // kind (its public host or a sign-in on file); never hold it for a sign-in
  // it cannot make.
  if (
    signInHost(where.kind)?.holdsOnlyKnownHosts &&
    !known.some((entry) => entry.host === where.host && entry.kind === where.kind)
  )
    return undefined;
  const host = where.host.replace(REGEXP_META, "\\$&");
  const direct = new RegExp(`https://(?:[^\\s/'@]+@)?${host}(?::\\d+)?(?:/|['"\\s])`, "i");
  const endpoint = new RegExp(`http://127\\.0\\.0\\.1:\\d+/forge/${host}(?:/|['"\\s])`, "i");
  const workerRoute = where.host === GITHUB_COM && workerGitHubReadBase();
  const refused = gitErrorLines(caught).some((line) => {
    // On a signed-in worker, direct HTTPS never tried the app's sign-in. A
    // prompt at loopback likewise means git could not supply its local key.
    if (workerRoute) return AUTH_FAILED.test(line) && line.includes(`'${workerRoute}`);
    if (!direct.test(line) && !endpoint.test(line)) return false;
    return AUTH_FAILED.test(line) || (USERNAME_UNREAD.test(line) && PROMPTS_DISABLED.test(line));
  });
  if (!refused) return undefined;
  const place = forgePlace(where) ?? where.host;
  return new ForgeAuthRequiredError(
    `${place} requires sign-in to fetch this project.`,
    where.host,
    place,
  );
}
