// The rehearsal has one operator key in KV. A same-origin form exchanges it for a short, read-only session.
// Only the signed session cookie is sent on state, wallet and WebSocket reads. Neither value belongs in a URL.
const encoder = new TextEncoder();
const COOKIE = "__Secure-vm-rehearsal";
const LIFE = 30 * 60; // seconds
const shape = /^[A-Za-z0-9_-]{24,128}$/;
const hex = data => Array.from(new Uint8Array(data), b => b.toString(16).padStart(2, "0")).join("");
const no = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });

function signatureKey(secret) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
function message(host, session) { return encoder.encode("vm-rehearsal-read-v1\n" + host + "\n" + session); }

export function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  return !origin || origin === new URL(request.url).origin;
}

/** The operator submits a small form. Read at most its documented size, including bodies without a length header. */
async function formKey(request) {
  if (!request.body || !/^application\/x-www-form-urlencoded(?:;|$)/i.test(request.headers.get("Content-Type") || "")) return null;
  const reader = request.body.getReader(), bytes = new Uint8Array(160);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > bytes.length) { await reader.cancel(); return null; }
      bytes.set(value, offset); offset += value.length;
    }
  } finally { reader.releaseLock(); }
  return new URLSearchParams(new TextDecoder().decode(bytes.subarray(0, offset))).get("key");
}

/** Successful login never reflects either credential in HTML, history, redirects or application logs. */
export async function login(request, readKey) {
  const url = new URL(request.url);
  if (request.method !== "POST" || !sameOrigin(request) || url.search) return no();
  const input = await formKey(request);
  if (!input || !shape.test(input)) return no();
  const secret = await readKey();
  if (!secret || !shape.test(secret)) return no();
  // Compare fixed-length digests without a character-dependent branch on the secret.
  const digest = async s => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(s)));
  const [a, b] = await Promise.all([digest(input), digest(secret)]);
  let difference = 0; for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  if (difference) return no();
  const expires = Math.floor(Date.now() / 1000) + LIFE;
  const session = expires + "." + hex(crypto.getRandomValues(new Uint8Array(16)));
  const sig = hex(await crypto.subtle.sign("HMAC", await signatureKey(secret), message(url.host, session)));
  return new Response(null, { status: 204, headers: {
    "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    "Set-Cookie": COOKIE + "=" + session + "." + sig + "; Max-Age=" + LIFE + "; Path=/live/rehearsal/; Secure; HttpOnly; SameSite=Strict",
  } });
}

/** Validate the cookie against the current key. The expiry is passed to the object for the life of a socket. */
export async function readSession(request, readKey) {
  if (!sameOrigin(request)) return null;
  const token = (request.headers.get("Cookie") || "").split(";").map(p => p.trim()).find(p => p.startsWith(COOKIE + "="));
  const m = token && /^(\d{10})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(token.slice(COOKIE.length + 1));
  if (!m) return null;
  const now = Math.floor(Date.now() / 1000), expires = Number(m[1]);
  if (expires <= now || expires > now + LIFE) return null;
  const secret = await readKey();
  if (!secret) return null;
  const signature = Uint8Array.from(m[3].match(/../g), field => parseInt(field, 16));
  const valid = await crypto.subtle.verify("HMAC", await signatureKey(secret), signature, message(new URL(request.url).host, m[1] + "." + m[2]));
  return valid ? { secret, expires: expires * 1000 } : null;
}
