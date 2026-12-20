import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac, timingSafeEqual } from "node:crypto";

const root = new URL("../", import.meta.url);
const source = readFileSync(new URL("src/server.js", root), "utf8");

// Extract pure guard functions and run them against a stub config,
// without booting the server or touching any real secret.
function extract(name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  const end = nextName ? source.indexOf(`function ${nextName}(`, start) : source.length;
  assert.ok(start >= 0 && end > start, name);
  return source.slice(start, end);
}
const config = { secret: "test-secret", adminToken: "test-admin", signatureToleranceSeconds: 300 };
const factory = new Function(
  "config", "createHmac", "timingSafeEqual",
  `${extract("validSignature", "authorized")}
   ${extract("authorized", "safeHeaders")}
   ${extract("safeHeaders", "stats")}
   return { validSignature, authorized, safeHeaders };`
);
const { validSignature, authorized, safeHeaders } = factory(config, createHmac, timingSafeEqual);

const body = Buffer.from(JSON.stringify({ event: "paid", id: 42 }));
const sign = (data) => `sha256=${createHmac("sha256", config.secret).update(data).digest("hex")}`;

test("valid HMAC signature over raw body is accepted", () => {
  assert.equal(validSignature(body, { "x-webhook-signature": sign(body) }), true);
});

test("tampered body, wrong secret and missing signature are rejected", () => {
  assert.equal(validSignature(Buffer.from("{}"), { "x-webhook-signature": sign(body) }), false);
  const wrong = `sha256=${createHmac("sha256", "other").update(body).digest("hex")}`;
  assert.equal(validSignature(body, { "x-webhook-signature": wrong }), false);
  assert.equal(validSignature(body, {}), false);
  assert.equal(validSignature(body, { "x-webhook-signature": "sha256=short" }), false);
});

test("signed timestamp within tolerance passes, stale or malformed fails", () => {
  const ts = String(Math.floor(Date.now() / 1000));
  const signed = Buffer.concat([Buffer.from(`${ts}.`), body]);
  assert.equal(validSignature(body, { "x-webhook-signature": sign(signed), "x-webhook-timestamp": ts }), true);
  const stale = String(Math.floor(Date.now() / 1000) - 3600);
  const staleSigned = Buffer.concat([Buffer.from(`${stale}.`), body]);
  assert.equal(validSignature(body, { "x-webhook-signature": sign(staleSigned), "x-webhook-timestamp": stale }), false);
  assert.equal(validSignature(body, { "x-webhook-signature": sign(body), "x-webhook-timestamp": "abc" }), false);
});

test("admin bearer token compared exactly", () => {
  assert.equal(authorized({ headers: { authorization: "Bearer test-admin" } }), true);
  assert.equal(authorized({ headers: { authorization: "Bearer test-admim" } }), false);
  assert.equal(authorized({ headers: {} }), false);
});

test("only allowlisted headers are persisted, capped at 500 chars", () => {
  const stored = JSON.parse(safeHeaders({
    "content-type": "application/json",
    "x-event-type": "paid",
    authorization: "Bearer should-not-stored",
    cookie: "session=secret",
    "user-agent": "x".repeat(900),
  }));
  assert.deepEqual(Object.keys(stored).sort(), ["content-type", "user-agent", "x-event-type"]);
  assert.equal(stored["user-agent"].length, 500);
});

test("queue invariants are pinned in schema and worker", () => {
  assert.match(source, /UNIQUE\(source, event_key\)/);
  assert.match(source, /ON CONFLICT\(source,event_key\) DO NOTHING/);
  assert.match(source, /status IN \('pending','processing','delivered','dead_letter'\)/);
  assert.match(source, /Math\.min\(300_000,config\.retryBaseMs \* \(2 \*\*/);
  assert.match(source, /AbortSignal\.timeout\(10_000\)/);
  assert.match(source, /maxBodyBytes: Math\.min\(10_000_000/);
  assert.match(source, /status:413/);
});
