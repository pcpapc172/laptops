# Cloudflare backend

The existing desktop and Android apps use the same HTTPS domains and passwords. The Worker hosts the API; a single SQLite Durable Object (`LaptopDatabase`, name `production`) owns the shared school database and commits each mutation atomically. Only memory-intensive password jobs are queued; ordinary requests do not hold a global asynchronous concurrency gate. Private R2 stores full backups and public release artifacts. No VPS is required. No billing plan is changed by these tools; Cloudflare's account quotas still apply.

The port retains changed-field edits, quantity bounds, permissions, transactional batches, durable replay receipts, deletion markers and the change feed. Argon2id verifies existing password hashes using statically imported WASM modules; `tools/build.mjs` transforms the pinned `hash-wasm` dependency because Workers cannot dynamically compile WASM. Passwords, session tokens, database exports and API tokens must never enter Git.

## Build and verify

```sh
cd workers
npm ci
npm test
npm run build
```

The Node tests cover edit/quantity/permission rules. `test/remote_contract.py` runs seven original Python API regression cases against isolated staging objects, never the production object. It requires the Python server dependencies, a staging Worker with `STAGING_TESTS=enabled`, and the private migration key at `~/.laptops/workers-migration-secret`:

```sh
.server-venv/bin/python -m pytest workers/test/remote_contract.py -q
```

Staging public access is disabled after validation. Re-enable its workers.dev endpoint and redeploy with the migration key only when running tests; disable both afterwards.

## Deploy

`wrangler.jsonc` describes the production infrastructure for Wrangler. Alternatively the standard-library helper reads a token from `~/.laptops/cloudflare-workers-token` (mode 0600):

```sh
python3 workers/tools/cf_api.py laptop-manager
```

Without `--migration-secret-file`, the helper explicitly deletes and verifies removal of the temporary migration secret (Cloudflare otherwise retains omitted secrets). Build first. Use `--first` only when creating a new script/namespace; existing deployments retain their database. Keep the script, class and `production` object name stable. The helper updates code/bindings only; it does not attach domains or create the cron. Those are configured through Cloudflare's Custom Domains and schedules APIs, or the Wrangler configuration. Both hostnames are Custom Domains, so their API and downloads have no origin-server dependency.

## Migration and restore

Stop the old API before the final consistent SQLite backup. Export all eight tables, deploy an empty destination temporarily with `--migration-secret-file /private/key`, then POST the export to `/__migration/import` using that key as a bearer token. This endpoint only accepts an empty database. Compare `/__migration/export` with the source before opening traffic. Preserve account IDs, password hashes, sessions, instance ID, cursor, revisions, receipts and audit; generating a new epoch unnecessarily would disrupt existing caches. Remove the migration secret immediately after verification. These endpoints return 404 without the binding.

```sh
python3 workers/tools/database_export.py export /private/server.db /private/export.json
.server-venv/bin/python workers/tools/database_export.py restore /private/server.json.gz /private/restored.db
```

The restore refuses to overwrite an existing file and checks SQLite integrity. Restore to a NEW Worker/namespace and verify it before switching domains. Never restore an old snapshot over a writable live database.

## Backups and downloads

Cron `30 11 * * *` runs daily at 15:00 Asia/Tehran (UTC+03:30). A consistent full export includes all eight tables, accounts, password hashes, sessions, receipts and audit. Backups are gzip JSON under `workers/daily/` in private bucket `laptops-private-backups`, with a SHA-256 manifest. The Worker reads the stored object back and verifies its digest before recording success in `meta.last_worker_backup`. Failures set a Durable Object alarm to retry after 15 minutes; success clears the alarm. Existing backups are retained. Monitor Cron/DO errors in Cloudflare and inspect the success metadata during maintenance.

A temporary migration deployment can trigger a manual backup via authenticated POST `/__migration/backup`. Remove its secret binding afterwards. A production backup was downloaded and restored to SQLite during cutover.

Only explicit `/downloads/` filenames are public, mapped to `releases/` in R2. API routes cannot read the private backup prefixes. Release checksums and range requests are supported. The bucket itself has no public domain.

## Cutover on 2026-11-10

The final import matched every row in all eight tables: 158 entities including tombstones and four accounts. The database epoch/cursor were preserved. Both existing domains now point directly to the Worker. The previous host's API service is stopped, and nginx forwards requests from clients with stale DNS to the Worker. The old SQLite snapshot is retained privately as a recovery source, not a writable replica. Any rollback after new Worker writes must first export the latest Worker database; simply restarting the stale server would lose those writes.

## Reliability maintenance on 2026-11-21

Smart Placement is enabled in both deployment paths, with persisted Worker logs and `Server-Timing: api` response measurements. Placement optimizes the stateless entry Worker; it does not relocate the existing `production` Durable Object or its database. Keep its identity unchanged. Cloudflare documents that location hints only apply when creating an object.

Backups capture their consistent snapshot synchronously, then compress, upload and verify outside the database concurrency gate. Concurrent backup triggers share one upload. R2 delays no longer hold the API lock or invoke the gate's 30-second reset timeout. Failed backups retain the 15-minute retry alarm. Infrastructure exceptions from the object are mapped to HTTP 503 with Retry-After, which existing clients can treat as temporary outages.

Validation: nine Node tests, seven isolated staging API regression cases, and a verified staging R2 backup concurrent with two successful authenticated snapshots. The preceding 24-hour analytics showed 555 successful Worker invocations, three client disconnects, and no Worker or Durable Object execution errors; this does not establish the cause of all client-side failures.

Browser Integrity Check was observed returning 403 / error 1010 for Python's default User-Agent. The app's `LaptopManager/4.1.0` User-Agent passed. A narrowly scoped configuration-rule exception for `/v1/` and `/health` on the two API hosts could help non-browser clients; creation was denied by the stored API token. No zone-wide security setting was changed.

## Versioned sync exchange (2026-11-30)

`/v1` routes and their protocol-1 responses remain available against the same database. Login and health add `sync_protocols: [1,2]`. New desktop/Android clients negotiate v2 at login, and fall back to v1 if a server does not advertise it or returns 404/405 for the exchange. This is a transport/protocol update, not a data migration: retain the namespace, object name, epoch, account IDs, sessions, revisions and receipts.

Authenticated `POST /v2/sync` accepts `{protocol:2, instance_id, after, batches:[...]}`. At most 20 original protocol-1 batches are accepted per exchange, in their original order; clients bound their combined payload to approximately 1 MiB and the server retains its 2 MiB request ceiling. Each batch retains its immutable transaction ID, dependencies and atomicity. The collection is **not** one transaction: if a connection or later batch fails after earlier commits, resend the same IDs to retrieve their stored receipts. A conflict in one valid batch does not prevent unrelated valid batches from committing.

The response is `{protocol:2, results:[...], feed:{...}}`. The feed keeps the v1 schema and 200-transaction pagination. Clients durably store validated receipts before advancing their feed cursor, drain remaining pages, then send additional queued work. Idle polls use one request rather than the former two; one exchange can acknowledge up to 20 queued operations rather than making a separate request for each. An unknown/changed epoch or cursor ahead of the server returns `{protocol:2, results:[], snapshot:{...}}` **without applying submitted writes**. Existing client snapshot reconciliation preserves pending work for review when the epoch changed.

SQLite read/validate/commit sections execute synchronously without yielding. Session and current role are checked again after asynchronous hashing or request-body reads, including user-management writes. Password hashing has its own promise queue to avoid concurrent 64 MiB Argon2 allocations. Backups remain outside the request gate. Desktop resets its pool after transport failures; Android sync requests explicitly close their HTTP connection after each response. Neither client bypasses HTTPS verification or automatically replays ambiguous user creation.

Run isolated mixed-version and v2 regression tests with:

```sh
.server-venv/bin/python -m pytest workers/test/remote_contract.py workers/test/sync_v2.py -q
LAPTOPS_SYNC_FIXTURE=workers.test.qt_fixture build/test_sync_network .server-venv/bin/python "$PWD"
```

The bridge binds only loopback and forwards exclusively to a staging object selected by a random test ID and private test key. The real Qt suite exercises v2 offline dependency chains, incoming archive updates and quantity bounds; the Java HTTP suite can use the same bridge via `LAPTOPS_SYNC_FIXTURE=workers.test.qt_fixture`. Enable staging and remove the migration key/disable its public endpoint after validation, as above. These fixtures never select `production`.

Rollout verification: 11 Node tests and 12 isolated remote cases (seven unchanged v1 cases and five v2 cases) passed. The actual Qt client passed its full offline/reconnect suite against the staging Worker. Legacy Qt network/login tests, outbox tests and connection recovery tests passed. The Android Java suite passed against both the legacy fixture and Worker bridge. Five on-phone tests passed: four isolated storage/credential tests and read-only repeated HTTPS health checks on both public domains. A non-JSON Cloudflare 403 is treated as a retryable connection failure by new clients; genuine API JSON permission failures retain their original authentication semantics.

Production retained instance `8e6344b12a744b19819daaa1c3ae9169`; at verification it had four users, 221 entity rows and cursor 167. A full export was saved privately outside Git and R2 backup `workers/daily/server-20261130T055332791Z-81d85a64.json.gz` was checksum-verified. Temporary production/staging migration secrets were removed and staging public access disabled afterwards. These counts describe the verification snapshot, not a fixed expected live size.

### Operator-assisted outbox recovery

`tools/sync_local.cpp` is an explicitly built maintenance executable (`cmake --build build --target sync_local`). It uses the desktop's actual queue-freezing, receipt and projection implementation, preserving dependency chains and ownership. With the app closed, first take a consistent SQLite `backup()` of the local database, including its WAL state; never copy just the live `.db` file. The helper accepts one JSON configuration through stdin containing `endpoint` and the private maintenance credential. Do not put the credential in argv, logs or Git. It only accepts the two managed HTTPS hosts and retains certificate validation.

The private `POST /__migration/sync` route is absent to callers unless the temporary `MIGRATION_SECRET` binding is present and matches their bearer credential. It applies a normal v2 envelope using the queued owner's active account, current role, original device and immutable transaction IDs. A random ephemeral session exists only inside the object during the call and is revoked in `finally`; no session token leaves the object. Domain constraints, conflict handling and replay receipts are unchanged. Operator use is logged with account/device/batch IDs, without payloads or credentials. Remove and verify removal of the binding immediately after repair, and disable staging after any isolated validation.

On 2026-11-30 the user authorized manual synchronization of five queued operations (four edits and one loan). After a consistent local backup with a successful integrity check, the helper synchronized all five, fetched server updates to cursor 173, and left zero pending/conflicted operations. Each accepted receipt was independently read back from the server, preserving the original owner. The temporary credential binding was removed and verified afterwards. No full-database overwrite or password reset was involved.
