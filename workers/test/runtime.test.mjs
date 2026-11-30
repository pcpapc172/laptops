import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { webcrypto } from "node:crypto";

globalThis.crypto ??= webcrypto;
const bundled = await build({
  entryPoints: [new URL("../src/index.mjs", import.meta.url).pathname],
  bundle: true, write: false, format: "esm", platform: "node",
  plugins: [{
    name: "runtime-stubs",
    setup(build) {
      build.onResolve({ filter: /^(cloudflare:workers|hash-wasm)$/ }, args =>
        ({ path: args.path, namespace: "stub" }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, args => ({
        contents: args.path === "cloudflare:workers"
          ? "export class DurableObject {}"
          : "export const argon2Verify = () => { throw Error('not used'); }; export const argon2id = argon2Verify;",
      }));
    },
  }],
});
const { LaptopDatabase, default: worker } = await import(
  "data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64")
);

test("slow backup does not hold the database gate; overlapping triggers share upload", async () => {
  const db = Object.create(LaptopDatabase.prototype);
  let release, uploads = 0, alarmsDeleted = 0;
  const waiting = new Promise(resolve => { release = resolve; });
  const objects = new Map();
  db.ctx = { blockConcurrencyWhile() { assert.fail("backup must not lock requests"); },
    storage: { async deleteAlarm() { alarmsDeleted++; } } };
  db.sql = { exec() {} };
  db.exportData = () => ({ format: "laptops-server-export-v1", tables: { entities: [] } });
  db.env = { BACKUPS: {
    async put(path, body) {
      if (path.endsWith(".gz")) { uploads++; await waiting; }
      objects.set(path, body);
    },
    async get(path) { return { arrayBuffer: async () => objects.get(path) }; },
  } };
  const first = db.backup(), second = db.backup();
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(uploads, 1);
  assert.equal(alarmsDeleted, 1);
  assert.equal(a, b);
  assert.equal(a.verified, true);
  assert.equal(db.backupPending, null);
});

test("failed backup schedules retry and clears single-flight state", async () => {
  const db = Object.create(LaptopDatabase.prototype);
  let alarm;
  db.ctx = { storage: { async setAlarm(time) { alarm = time; } } };
  db.performBackup = async () => { throw Error("R2 unavailable"); };
  await assert.rejects(db.backup(), /R2 unavailable/);
  assert.ok(alarm >= Date.now() + 14 * 60 * 1000);
  assert.equal(db.backupPending, null);
});

test("object connection failures return retryable 503 without internal details", async () => {
  const env = { DB: { idFromName: name => name,
    get: () => ({ fetch: async () => { throw Error("object restarting"); } }),
  } };
  const response = await worker.fetch(new Request("https://example.test/v1/changes"), env);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "5");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.doesNotMatch(await response.text(), /object restarting/);
});

test("a slow request body does not block a health request", async () => {
  const db = Object.create(LaptopDatabase.prototype);
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  // Model the old object-wide gate to detect accidentally reintroducing it.
  let queue = Promise.resolve();
  db.ctx = { blockConcurrencyWhile(action) {
    const result = queue.then(action); queue = result.catch(() => {}); return result;
  } };
  db.user = async () => ({ id: "test" });
  db.readBody = async () => { await waiting; return {}; };
  db.exchange = async () => Response.json({ protocol: 2 });
  const slow = db.fetch(new Request("https://example.test/v2/sync", { method: "POST" }));
  try {
    const health = await Promise.race([
      db.fetch(new Request("https://example.test/health")),
      new Promise((_, reject) => setTimeout(() => reject(Error("health was blocked")), 500)),
    ]);
    assert.equal(health.status, 200);
  } finally { release(); await slow; }
});

test("password work is serialized without blocking normal requests", async () => {
  const db = Object.create(LaptopDatabase.prototype);
  let release, active = 0, maximum = 0;
  const waiting = new Promise(resolve => { release = resolve; });
  const first = db.passwordTask(async () => { maximum=Math.max(maximum,++active);await waiting;active--; });
  const second = db.passwordTask(async () => { maximum=Math.max(maximum,++active);active--; });
  assert.equal((await db.fetch(new Request("https://example.test/health"))).status, 200);
  release();await Promise.all([first,second]);
  assert.equal(maximum,1);
});
