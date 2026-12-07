// The publisher requests a GitHub Actions identity for this one audience. No reusable Actions/API token reaches the relay.
export const AUDIENCE = "https://varmonitor.xyz/live/genesis-payouts.json";
const ISSUER = "https://token.actions.githubusercontent.com";
const JWKS = ISSUER + "/.well-known/jwks";
const REPOSITORY_ID = "1465204684";
const WORKFLOW = "variationalmonitor/variationalmonitor.github.io/.github/workflows/publish.yml@refs/heads/main";
const BRANCH = "refs/heads/main";
const ALLOWED_EVENTS = new Set(["push", "workflow_dispatch", "schedule"]);
const MAX_AGE_S = 600;
const KEY_LIFETIME_MS = 10 * 60 * 1000;

const bytes = v => Uint8Array.from(atob(v.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const json = v => JSON.parse(new TextDecoder().decode(bytes(v)));
let cache = { at: 0, keys: new Map(), request: null, tried: 0 };

async function readKeys() {
  const now = Date.now();
  if (cache.request) return cache.request;
  if (cache.tried && now - cache.tried < 30000) return null;
  cache.tried = now;
  cache.request = (async () => {
    try {
      const r = await fetch(JWKS, { redirect: "error", signal: AbortSignal.timeout(3000) });
      if (!r.ok) return null;
      const body = await r.text();
      if (body.length > 100000) return null;
      const doc = JSON.parse(body);
      if (!Array.isArray(doc.keys) || doc.keys.length > 24) return null;
      const keys = new Map();
      for (const key of doc.keys) {
        if (key.kty === "RSA" && key.use === "sig" && (!key.alg || key.alg === "RS256") && typeof key.kid === "string")
          keys.set(key.kid, await crypto.subtle.importKey("jwk", key, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
      }
      cache = { at: now, keys, request: null, tried: now };
      return keys;
    } catch {
      return null;
    } finally {
      cache.request = null;
    }
  })();
  return cache.request;
}

async function issuerKey(kid) {
  if (Date.now() - cache.at < KEY_LIFETIME_MS && cache.keys.has(kid)) return cache.keys.get(kid);
  return (await readKeys())?.get(kid);
}

export async function verifyPayoutPublisher(request, { now = Date.now() / 1000, keyFor = issuerKey } = {}) {
  const auth = request.headers.get("Authorization") || "";
  if (auth.length > 8192 || !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(auth)) return false;
  try {
    const [head, body, sig] = auth.slice(7).split(".");
    const header = json(head), claim = json(body);
    if (header.alg !== "RS256" || header.typ !== "JWT" || header.crit !== undefined ||
        typeof header.kid !== "string" || !/^[0-9A-Za-z_-]{1,128}$/.test(header.kid) ||
        claim.iss !== ISSUER || claim.aud !== AUDIENCE || claim.repository_id !== REPOSITORY_ID ||
        claim.ref !== BRANCH || claim.workflow_ref !== WORKFLOW || claim.runner_environment !== "github-hosted" ||
        !ALLOWED_EVENTS.has(claim.event_name) || typeof claim.workflow_sha !== "string" || !/^[0-9a-f]{40}$/.test(claim.workflow_sha) ||
        ![claim.exp, claim.nbf, claim.iat].every(Number.isSafeInteger) ||
        claim.exp <= now || claim.exp <= claim.iat || claim.exp - claim.iat > MAX_AGE_S ||
        claim.nbf > now + 30 || claim.iat > now + 30 || claim.nbf > claim.exp) return false;
    const key = await keyFor(header.kid);
    return !!key && await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, bytes(sig), new TextEncoder().encode(head + "." + body));
  } catch {
    return false;
  }
}
