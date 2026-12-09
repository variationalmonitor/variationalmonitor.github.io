import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import worker from "../reader/worker.js";

const origin = "https://varmonitor.xyz";
const prefix = "/internal/backup-recovery";
const list = prefix + "/v1/readings";
const key = "20261209T0736Z";
const otherKey = "20280229T0010Z";
const issuer = "https://token.actions.githubusercontent.com";
const repo = "variationalmonitor/variationalmonitor.github.io";
const workflow = repo + "/.github/workflows/restore.yml@refs/heads/main";
const sha = "d".repeat(40);
const immutableSubject = "repo:variationalmonitor@359071512/variationalmonitor.github.io@1465204684:environment:private-archive";
const legacySubject = `repo:${repo}:environment:private-archive`;
const algorithm = "RSASSA-PKCS1-v1_5";
const signed = value => Buffer.from(JSON.stringify(value)).toString("base64url");

async function keyPair() {
  return await crypto.subtle.generateKey({
    name: algorithm, hash: "SHA-256", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1),
  }, true, ["sign", "verify"]);
}

async function sign(pair, overrides = {}, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = {
    iss: issuer, aud: origin + prefix, sub: immutableSubject, repository: repo,
    repository_id: "1465204684", repository_owner_id: "359071512", ref: "refs/heads/main",
    ref_type: "branch", environment: "private-archive", event_name: "workflow_dispatch",
    runner_environment: "github-hosted", workflow_ref: workflow, workflow_sha: sha,
    iat: now, nbf: now, exp: now + 300, ...overrides,
  };
  const message = signed({ alg: "RS256", typ: "JWT", kid: "local-signer", ...header }) + "." + signed(body);
  const signature = await crypto.subtle.sign(algorithm, pair.privateKey, Buffer.from(message));
  return `Bearer ${message}.${Buffer.from(signature).toString("base64url")}`;
}

async function empty(response, status) {
  assert.equal(response.status, status);
  assert.equal(await response.text(), "");
  if (status !== 200) assert.equal(response.headers.get("Content-Type"), null);
}

function checkCache(response) {
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.get("CDN-Cache-Control"), "no-store");
  assert.equal(response.headers.get("Cloudflare-CDN-Cache-Control"), "no-store");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("Set-Cookie"), null);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
}

test("backup reader has a single scoped route, no previews and only the recorder binding", async () => {
  const config = await readFile(new URL("../reader/wrangler.toml", import.meta.url), "utf8");
  const recorder = await readFile(new URL("../recorder/wrangler.toml", import.meta.url), "utf8");
  assert.match(config, /^name = "variational-monitor-backup-reader"$/m);
  assert.match(config, /^workers_dev = false$/m);
  assert.match(config, /^preview_urls = false$/m);
  assert.match(config, /^routes = \[\{ pattern = "varmonitor\.xyz\/internal\/backup-recovery\/\*", zone_name = "varmonitor\.xyz" \}\]$/m);
  assert.deepEqual([...config.matchAll(/^binding = "([^"]+)"$/gm)].map(match => match[1]), ["RECORDS"]);
  assert.equal(config.match(/^id = "(\w+)"$/m)[1], recorder.match(/^id = "(\w+)"$/m)[1]);
  assert.match(config, /\[observability\]\nenabled = false/);
  assert.doesNotMatch(config, /^\[(?:vars|triggers|env\.)|^account_id|^\[\[(?:services|r2_buckets|d1_databases)/m);
});

test("only the signed direct restore job can list or read recorder bytes", async t => {
  const publisher = await keyPair();
  const impersonator = await keyPair();
  const publicKey = await crypto.subtle.exportKey("jwk", publisher.publicKey);
  let jwksCalls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    jwksCalls++;
    assert.equal(url, issuer + "/.well-known/jwks");
    assert.equal(init.redirect, "manual");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers, undefined);
    return Response.json({ keys: [{ ...publicKey, kid: "local-signer", use: "sig", alg: "RS256" }] });
  });

  const calls = [];
  const bytes = Uint8Array.from([0, 31, 139, 8, 255, 0, 128]);
  const record = {
    name: key,
    metadata: {
      boundary: "2026-12-09T07:30:00.000Z", started: "2026-12-09T07:36:00.000Z",
      ended: "2026-12-09T07:36:01.123Z", status: 200, bytes: bytes.length, encoding: "gzip",
      checked: "must remain private", raw: "never serialize",
    },
    expiration: Date.parse("2027-01-08T07:36:01Z") / 1000,
  };
  const env = { RECORDS: {
    async list(options) {
      calls.push(["list", options]);
      if (options.cursor === "last-page") return { keys: [], list_complete: true };
      if (options.cursor === "a+b/=") return { keys: [{ name: "probe-result" }], list_complete: false, cursor: "last-page" };
      return {
        keys: [
          { name: "OPS", metadata: { status: 200 } }, { name: "probe-result", metadata: { status: 200 } },
          { name: "20260230T0311Z", metadata: record.metadata },
          record, { name: otherKey, metadata: { ended: "2028-02-30T00:10:00Z", encoding: "unknown" } },
        ],
        list_complete: false,
        cursor: "a+b/=",
      };
    },
    async get(name, type) {
      calls.push(["get", name, type]);
      return name === key ? bytes.buffer : null;
    },
    put() { assert.fail("A backup reader cannot write records"); },
    delete() { assert.fail("A backup reader cannot delete records"); },
  } };
  const requester = (options = {}) => {
    const { path = list, base = origin, auth, method = "GET" } = options;
    return new Request(base + path, { method, headers: auth ? { Authorization: auth } : {} });
  };
  const matching = await sign(publisher);
  const now = Math.floor(Date.now() / 1000);
  const reject = async options => {
    const response = await worker.fetch(requester(options), env);
    checkCache(response);
    await empty(response, 404);
  };

  await t.test("denials do not look up a signing key or touch KV", async () => {
    for (const wrong of [
      {}, { auth: "bearer " + matching.slice(7) }, { auth: "Bearer " + "x".repeat(8200) },
      { auth: matching, method: "POST" }, { auth: matching, method: "HEAD" }, { auth: matching, method: "OPTIONS" },
      { auth: matching, base: "http://varmonitor.xyz" }, { auth: matching, base: "https://other.example" },
      { auth: matching, path: "/live/genesis-payouts.json" }, { auth: matching, path: list + "/probe-result" },
      { auth: matching, path: list + "/OPS" }, { auth: matching, path: list + "/20260230T0736Z" },
      { auth: matching, path: list + "/20261209T2460Z" },
      { auth: matching, path: list + "/20261209T0736%5A" }, { auth: matching, path: list + "/" + key + "?cursor=x" },
      { path: list + "?Authorization=something-else" },
    ]) await reject(wrong);

    for (const claims of [
      { iss: "https://other.example" }, { aud: [origin + prefix] }, { sub: legacySubject + "-other" },
      { repository: repo + "-other" }, { repository_id: "0" }, { repository_owner_id: "0" },
      { ref: "refs/heads/feature" }, { ref_type: "tag" }, { environment: "other" },
      { event_name: "pull_request_target" }, { event_name: "schedule" }, { runner_environment: "self-hosted" },
      { workflow_ref: workflow.replace("restore.yml", "publish.yml") }, { workflow_sha: "nonsense" },
      { job_workflow_ref: workflow.replace("restore.yml", "reusable.yml") }, { job_workflow_sha: "d".repeat(39) + "e" },
      { exp: now - 1 }, { exp: now + 601 }, { nbf: now + 61 }, { iat: now + 61 }, { iat: String(now) },
    ]) await reject({ auth: await sign(publisher, claims) });

    for (const header of [
      { alg: "HS256" }, { typ: "Other" }, { kid: "https://other.example" }, { crit: [] },
      { jku: "https://other.example" }, { x5u: "https://other.example" },
    ]) await reject({ auth: await sign(publisher, {}, header) });

    assert.equal(jwksCalls, 0);
    assert.deepEqual(calls, []);
  });

  await t.test("forged signatures fail before KV access", async () => {
    await reject({ auth: await sign(impersonator) });
    await reject({ auth: await sign(publisher, {}, { kid: "unknown-key" }) });
    assert.equal(jwksCalls, 1);
    assert.deepEqual(calls, []);
  });

  await t.test("pagination exposes timestamp records and allowlisted metadata only", async () => {
    const first = await worker.fetch(requester({ auth: matching }), env);
    checkCache(first);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("Content-Type"), "application/json");
    assert.deepEqual(await first.json(), {
      readings: [
        { key, boundary: record.metadata.boundary, started: record.metadata.started, ended: record.metadata.ended,
          status: 200, bytes: bytes.length, encoding: "gzip", expires: "2027-01-08T07:36:01Z" },
        { key: otherKey, boundary: null, started: null, ended: null,
          status: null, bytes: null, encoding: null, expires: null },
      ],
      cursor: "a+b/=",
    });
    const next = await worker.fetch(requester({ auth: matching, path: list + "?cursor=a%2Bb%2F%3D" }), env);
    assert.deepEqual(await next.json(), { readings: [], cursor: "last-page" });
    const last = await worker.fetch(requester({ auth: matching, path: list + "?cursor=last-page" }), env);
    assert.deepEqual(await last.json(), { readings: [], cursor: null });
    assert.deepEqual(calls.splice(0), [
      ["list", { limit: 1000, prefix: "20" }],
      ["list", { limit: 1000, prefix: "20", cursor: "a+b/=" }],
      ["list", { limit: 1000, prefix: "20", cursor: "last-page" }],
    ]);
  });

  await t.test("valid keys return exact octets to a directly authorized run", async () => {
    const auth = await sign(publisher, { sub: legacySubject, job_workflow_ref: workflow, job_workflow_sha: sha });
    const response = await worker.fetch(requester({ auth, path: list + "/" + key }), env);
    checkCache(response);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "application/octet-stream");
    assert.equal(response.headers.get("Content-Encoding"), null);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    await reject({ auth, path: list + "/" + otherKey });
    assert.deepEqual(calls.splice(0), [["get", key, "arrayBuffer"], ["get", otherKey, "arrayBuffer"]]);
  });

  await t.test("invalid cursor and backend failure return empty no-store errors", async () => {
    for (const query of ["?cursor=", "?cursor=one&cursor=two", "?prefix=OPS", "?cursor=%00", "?cursor=" + "a".repeat(4097)]) {
      const response = await worker.fetch(requester({ auth: matching, path: list + query }), env);
      checkCache(response);
      await empty(response, 400);
    }
    assert.deepEqual(calls, []);
    const broken = { RECORDS: {
      list() { throw new Error("exception holds private details"); },
      get() { throw new Error("exception holds private details"); },
    } };
    for (const path of [list, list + "/" + key]) {
      const error = await worker.fetch(requester({ auth: matching, path }), broken);
      checkCache(error);
      await empty(error, 503);
    }
    for (const value of [{ keys: [], list_complete: false }, { keys: [], list_complete: false, cursor: "same" }]) {
      const error = await worker.fetch(requester({ auth: matching, path: list + "?cursor=same" }),
        { RECORDS: { list: async () => value } });
      checkCache(error);
      await empty(error, 503);
    }
    const invalidRaw = await worker.fetch(requester({ auth: matching, path: list + "/" + key }),
      { RECORDS: { get: async () => "unexpected type" } });
    checkCache(invalidRaw);
    await empty(invalidRaw, 503);
    assert.equal(jwksCalls, 1);
  });
});
