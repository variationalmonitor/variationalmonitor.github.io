// Pinned GitHub Actions issuer and the direct, environment-protected restore job.
export const ORIGIN = "https://varmonitor.xyz";
export const PREFIX = "/internal/backup-recovery";
const AUDIENCE = ORIGIN + PREFIX;
const ISSUER = "https://token.actions.githubusercontent.com";
const JWKS = ISSUER + "/.well-known/jwks";
const REPOSITORY = "variationalmonitor/variationalmonitor.github.io";
const REPOSITORY_ID = "1465204684";
const OWNER_ID = "359071512";
const BRANCH = "refs/heads/main";
const ENVIRONMENT = "private-archive";
const WORKFLOW = REPOSITORY + "/.github/workflows/restore.yml@" + BRANCH;
const SUBJECTS = new Set([
  `repo:${REPOSITORY}:environment:${ENVIRONMENT}`,
  `repo:variationalmonitor@${OWNER_ID}/variationalmonitor.github.io@${REPOSITORY_ID}:environment:${ENVIRONMENT}`,
]);
const ALGORITHM = "RSASSA-PKCS1-v1_5";
const KID = /^[A-Za-z0-9_-]{1,128}$/;
const SHA = /^[0-9a-f]{40}$/;
const MAX_TOKEN_AGE = 600;
const CLOCK_SKEW = 30;
const KEY_LIFETIME_MS = 600_000;
const KEY_RETRY_MS = 30_000;
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();
let keys = new Map();
let loadedAt = -Infinity;
let lastAttemptAt = -Infinity;
let pendingKeys;

function decodeBase64(value) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
}

function decodeJSON(value) {
  return JSON.parse(decoder.decode(decodeBase64(value)));
}

async function refreshKeys(now) {
  try {
    const response = await fetch(JWKS, {
      cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(3000),
    });
    if (response.status !== 200) return;
    const body = await response.text();
    if (body.length > 100_000) return;
    const doc = JSON.parse(body);
    if (!Array.isArray(doc.keys) || doc.keys.length > 24) return;
    const imported = new Map();
    for (const key of doc.keys) {
      if (key.kty !== "RSA" || key.use !== "sig" || (key.alg && key.alg !== "RS256") ||
          typeof key.kid !== "string" || !KID.test(key.kid)) continue;
      if (imported.has(key.kid)) return;
      const verifyKey = await crypto.subtle.importKey("jwk", key, {
        name: ALGORITHM, hash: "SHA-256",
      }, false, ["verify"]);
      if (verifyKey.algorithm.modulusLength >= 2048) imported.set(key.kid, verifyKey);
    }
    if (imported.size) {
      keys = imported;
      loadedAt = now;
    }
  } catch {
    // A key-server failure leaves the existing keys usable only until their original expiry.
  }
}

async function issuerKey(kid) {
  const now = Date.now();
  if (now - loadedAt < KEY_LIFETIME_MS && keys.has(kid)) return keys.get(kid);
  if (!pendingKeys && now - lastAttemptAt >= KEY_RETRY_MS) {
    lastAttemptAt = now;
    pendingKeys = refreshKeys(now).finally(() => { pendingKeys = undefined; });
  }
  await pendingKeys;
  return Date.now() - loadedAt < KEY_LIFETIME_MS ? keys.get(kid) : undefined;
}

function isRestoreJob(claim, now) {
  if (claim.iss !== ISSUER || claim.aud !== AUDIENCE || !SUBJECTS.has(claim.sub) ||
      claim.repository !== REPOSITORY || claim.repository_id !== REPOSITORY_ID ||
      claim.repository_owner_id !== OWNER_ID || claim.ref !== BRANCH || claim.ref_type !== "branch" ||
      claim.environment !== ENVIRONMENT || claim.event_name !== "workflow_dispatch" ||
      claim.runner_environment !== "github-hosted" || claim.workflow_ref !== WORKFLOW ||
      typeof claim.workflow_sha !== "string" || !SHA.test(claim.workflow_sha)) return false;
  // GitHub can emit identical caller and job workflow claims for direct jobs.
  if ((claim.job_workflow_ref !== undefined && claim.job_workflow_ref !== WORKFLOW) ||
      (claim.job_workflow_sha !== undefined && claim.job_workflow_sha !== claim.workflow_sha)) return false;
  const { exp, iat, nbf } = claim;
  return [exp, iat, nbf].every(Number.isSafeInteger) && exp > now && exp > iat &&
    exp - iat <= MAX_TOKEN_AGE && iat <= now + CLOCK_SKEW &&
    nbf <= now + CLOCK_SKEW && nbf < exp;
}

export async function verifyRestoreJob(request) {
  const authorization = request.headers.get("Authorization") || "";
  if (authorization.length > 8192 ||
      !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(authorization)) return false;
  try {
    const [head, body, signature] = authorization.slice(7).split(".");
    const header = decodeJSON(head);
    if (header.alg !== "RS256" || header.typ !== "JWT" || header.crit !== undefined ||
        header.jku !== undefined || header.x5u !== undefined ||
        typeof header.kid !== "string" || !KID.test(header.kid)) return false;
    const claim = decodeJSON(body);
    if (!isRestoreJob(claim, Date.now() / 1000)) return false;
    const key = await issuerKey(header.kid);
    return !!key && isRestoreJob(claim, Date.now() / 1000) &&
      await crypto.subtle.verify(ALGORITHM, key, decodeBase64(signature), encoder.encode(head + "." + body));
  } catch {
    return false;
  }
}
