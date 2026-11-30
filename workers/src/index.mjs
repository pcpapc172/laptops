import { DurableObject } from "cloudflare:workers";
import { argon2Verify, argon2id } from "hash-wasm";
import {
  TABLES,
  Conflict,
  applyEntries,
  identity,
  integer,
  validate,
  key,
  canonical,
} from "./domain.mjs";
const now = () => Math.floor(Date.now() / 1000),
  uid = () => crypto.randomUUID().replaceAll("-", "");
const encoder = new TextEncoder();
async function sha(value) {
  return [
    ...new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        typeof value === "string" ? encoder.encode(value) : value,
      ),
    ),
  ]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
}
function token() {
  return btoa(
    String.fromCharCode(...crypto.getRandomValues(new Uint8Array(48))),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const json = (body, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
const schema = [
  "CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,username TEXT UNIQUE NOT NULL,display_name TEXT NOT NULL,role TEXT NOT NULL,password_hash TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1)",
  "CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),device_id TEXT NOT NULL,expires INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS entities(table_name TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,deleted INTEGER NOT NULL,body TEXT,PRIMARY KEY(table_name,id))",
  "CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,device_id TEXT NOT NULL,payload_hash TEXT NOT NULL,result TEXT NOT NULL,created INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY,updates TEXT NOT NULL,batch_id TEXT,user_id TEXT,device_id TEXT)",
  "CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,user_id TEXT NOT NULL,device_id TEXT NOT NULL,batch_id TEXT NOT NULL,operation TEXT NOT NULL,result TEXT NOT NULL,time INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS login_failures(peer TEXT NOT NULL,username TEXT NOT NULL,time INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_login_failures ON login_failures(peer,username,time)",
];
const exportTables = [
  "meta",
  "users",
  "sessions",
  "entities",
  "receipts",
  "changes",
  "audit",
  "login_failures",
];
export class LaptopDatabase extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.transactionSync(() => {
        for (const s of schema) this.sql.exec(s);
        this.sql.exec(
          "INSERT OR IGNORE INTO meta VALUES('instance_id',?)",
          uid(),
        );
        this.sql.exec("INSERT OR IGNORE INTO meta VALUES('cursor','0')");
      });
    });
  }
  rows(sql, ...args) {
    return this.sql.exec(sql, ...args).toArray();
  }
  one(sql, ...args) {
    return this.rows(sql, ...args)[0];
  }
  tx(action) {
    return this.ctx.storage.transactionSync(action);
  }
  instance() {
    return this.one("SELECT value FROM meta WHERE key='instance_id'").value;
  }
  state() {
    const all = this.rows("SELECT * FROM entities");
    return {
      state: new Map(
        all
          .filter((r) => !r.deleted)
          .map((r) => [key(r.table_name, r.id), JSON.parse(r.body)]),
      ),
      versions: new Map(all.map((r) => [key(r.table_name, r.id), r.revision])),
    };
  }
  async user(request) {
    const h = request.headers.get("Authorization") || "";
    if (!h.startsWith("Bearer "))
      throw new HttpError(401, "ورود به حساب لازم است.");
    const hash = await sha(h.slice(7));
    const row = this.one(
      "SELECT u.*,s.device_id,s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>? AND u.active=1",
      hash,
      now(),
    );
    if (!row)
      throw new HttpError(401, "نشست منقضی یا لغو شده است؛ دوباره وارد شوید.");
    return row;
  }
  async fetch(request) {
      try {
        return await this.route(request);
      } catch (error) {
        if (error instanceof HttpError)
          return json({ detail: error.message }, error.status);
        if (error instanceof Conflict)
          return json({ detail: error.message }, 422);
        console.error("API request failed", error.name, error.message);
        return json(
          { detail: "سرویس موقتاً در دسترس نیست؛ تغییرات محلی محفوظ است." },
          503,
        );
      }
  }
  passwordTask(action) {
    // Serialize 64 MiB password jobs without locking ordinary sync requests.
    const result = (this.passwordWork || Promise.resolve()).then(action);
    this.passwordWork = result.catch(() => {});
    return result;
  }
  currentUser(user) {
    const current = this.one(
      "SELECT u.*,s.device_id,s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>? AND u.active=1",
      user.token_hash, now(),
    );
    if (!current) throw new HttpError(401, "نشست منقضی یا لغو شده است؛ دوباره وارد شوید.");
    return current;
  }
  async readBody(request) {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 2 * 1024 * 1024)
      throw new HttpError(413, "درخواست بیش از حد بزرگ است.");
    try {
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new HttpError(422, "درخواست معتبر نیست.");
    }
  }
  async route(request) {
    const url = new URL(request.url),
      path = url.pathname,
      method = request.method;
    if (path === "/health" && method === "GET")
      return json({
        status: "ok",
        version: "4.1.0",
        hosting: "cloudflare-workers",
        edit_policy: "changed_fields_last_writer",
        protocol: 1,
        sync_protocols: [1, 2],
      });
    if (path === "/__migration/import" && method === "POST") {
      if (
        !this.env.MIGRATION_SECRET ||
        request.headers.get("Authorization") !==
          "Bearer " + this.env.MIGRATION_SECRET
      )
        throw new HttpError(404, "Not found");
      const body = await this.readBody(request);
      if (body.format !== "laptops-server-export-v1")
        throw new HttpError(422, "Invalid migration format");
      if (
        this.one("SELECT COUNT(*) AS n FROM users").n ||
        this.one("SELECT COUNT(*) AS n FROM entities").n
      )
        throw new HttpError(409, "Migration destination is not empty");
      const data = body.tables;
      const state = new Map(
        (data.entities || [])
          .filter((r) => !r.deleted)
          .map((r) => [key(r.table_name, r.id), JSON.parse(r.body)]),
      );
      validate(state);
      if (!(data.users || []).some((r) => r.active && r.role === "admin"))
        throw new HttpError(422, "Active administrator missing");
      this.tx(() => {
        for (const table of exportTables) {
          this.sql.exec("DELETE FROM " + table);
          for (const row of data[table] || []) {
            const cols = Object.keys(row);
            const allowed = this.rows("PRAGMA table_info(" + table + ")").map(
              (r) => r.name,
            );
            if (cols.some((c) => !allowed.includes(c)))
              throw new HttpError(422, "Invalid migration column");
            this.sql.exec(
              `INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
              ...cols.map((c) => row[c]),
            );
          }
        }
      });
      return json({
        imported: true,
        entities: this.one("SELECT COUNT(*) AS n FROM entities").n,
        users: this.one("SELECT COUNT(*) AS n FROM users").n,
        instance_id: this.instance(),
      });
    }
    if (path === "/__migration/export" && method === "GET") {
      if (
        !this.env.MIGRATION_SECRET ||
        request.headers.get("Authorization") !==
          "Bearer " + this.env.MIGRATION_SECRET
      )
        throw new HttpError(404, "Not found");
      return json(this.exportData());
    }
    if (path === "/__migration/sync" && method === "POST") {
      if (!this.env.MIGRATION_SECRET || request.headers.get("Authorization") !== "Bearer " + this.env.MIGRATION_SECRET)
        throw new HttpError(404, "Not found");
      const body = await this.readBody(request);
      identity(body.user_id);identity(body.device_id);
      const owner = this.one("SELECT * FROM users WHERE id=? AND active=1", body.user_id);
      if (!owner) throw new HttpError(403, "حساب تغییر محلی فعال نیست.");
      // Operator-authorized repair uses the original account's current role,
      // device and batch IDs. It cannot bypass domain rules or rewrite receipts.
      // The ephemeral session never leaves the object and is always revoked.
      const sessionHash = await sha(token());
      this.sql.exec("INSERT INTO sessions VALUES(?,?,?,?)", sessionHash, owner.id, body.device_id, now()+60);
      console.log("Operator-authorized outbox sync", owner.id, body.device_id,
        Array.isArray(body.batches) ? body.batches.map(b => b.id) : []);
      try {
        return await this.exchange({ ...owner, device_id: body.device_id, token_hash: sessionHash }, body);
      } finally {
        this.sql.exec("DELETE FROM sessions WHERE token_hash=?", sessionHash);
      }
    }
    if (path === "/v1/login" && method === "POST")
      return this.login(request, await this.readBody(request));
    if (path === "/v1/logout" && method === "POST") {
      const hash = await sha(
        (request.headers.get("Authorization") || "").replace(/^Bearer /, ""),
      );
      this.sql.exec("DELETE FROM sessions WHERE token_hash=?", hash);
      return json({ ok: true });
    }
    const user = await this.user(request);
    if (path === "/v2/sync" && method === "POST")
      return this.exchange(user, await this.readBody(request));
    if (path === "/v1/snapshot" && method === "GET") {
      return json(this.snapshot(user));
    }
    if (path === "/v1/changes" && method === "GET") {
      return json(this.changes(user, url.searchParams.get("instance_id"), Number(url.searchParams.get("after") || 0)));
    }
    if (path === "/v1/batches" && method === "POST")
      return this.apply(user, await this.readBody(request));
    if (path === "/v1/users" && method === "GET") {
      if (user.role !== "admin") throw new HttpError(403, "دسترسی مدیر لازم است.");
      return json(this.rows("SELECT id,username,display_name,role,active FROM users ORDER BY username"));
    }
    if ((path === "/v1/users" && method === "POST") || (/^\/v1\/users\/[0-9a-f]{32}$/.test(path) && method === "PUT"))
      return this.editUser(user, path, method, await this.readBody(request));
    if (path === "/v1/import" && method === "POST") {
      const body = await this.readBody(request);
      const current = this.currentUser(user);
      if (current.role !== "admin") throw new HttpError(403, "دسترسی مدیر لازم است.");
      if (this.one("SELECT COUNT(*) AS n FROM entities").n) throw new HttpError(409, "Server is not empty");
      if (!Array.isArray(body.entities)) throw new HttpError(422, "Invalid import");
      const state = new Map();
      for (const r of body.entities) {
        identity(r.entity_id);
        if (!TABLES[r.table]) throw new HttpError(422, "Invalid table");
        const k = key(r.table, r.entity_id);
        if (state.has(k)) throw new HttpError(422, "Duplicate ID");
        state.set(k, r.data);
      }
      validate(state);
      const cursor = this.tx(() => this.commit(state, new Map(), new Set(state.keys()), {}).cursor);
      return json({ imported: state.size, cursor });
    }
    throw new HttpError(404, "مسیر پیدا نشد.");
  }
  snapshot(user) {
      return {
        instance_id: this.instance(),
        edit_policy: "changed_fields_last_writer",
        protocol: 1,
        cursor: Number(
          this.one("SELECT value FROM meta WHERE key='cursor'").value,
        ),
        role: user.role,
        entities: this.rows("SELECT * FROM entities").map((r) => ({
          table: r.table_name,
          entity_id: r.id,
          revision: r.revision,
          deleted: !!r.deleted,
          data: r.body ? JSON.parse(r.body) : null,
        })),
      };
  }
  changes(user, instance, after) {
      const latest = Number(
          this.one("SELECT value FROM meta WHERE key='cursor'").value,
        );
      if (
        !Number.isInteger(after) ||
        after < 0 ||
        after > latest ||
        instance !== this.instance()
      )
        throw new HttpError(
          409,
          "نسخه سرور تغییر کرده است؛ دریافت کامل اطلاعات لازم است.",
        );
      const rows = this.rows(
        "SELECT * FROM changes WHERE seq>? ORDER BY seq LIMIT 200",
        after,
      );
      return {
        instance_id: this.instance(),
        cursor: rows.length ? rows.at(-1).seq : after,
        has_more: !!rows.length && rows.at(-1).seq < latest,
        role: user.role,
        transactions: rows.map((r) => ({
          cursor: r.seq,
          updates: JSON.parse(r.updates),
          batch_id: r.batch_id,
          user_id: r.user_id,
          device_id: r.device_id,
        })),
      };
  }
  async exchange(user, b) {
    if (!b || b.protocol !== 2 || !Number.isSafeInteger(b.after) || b.after < 0 ||
        typeof b.instance_id !== "string" || !Array.isArray(b.batches) || b.batches.length > 20)
      throw new HttpError(422, "Invalid sync envelope");
    user = this.currentUser(user);
    const latest = Number(this.one("SELECT value FROM meta WHERE key='cursor'").value);
    // A restored/unknown epoch must be reconciled before accepting any writes.
    if (b.instance_id !== this.instance() || b.after > latest)
      return json({ protocol: 2, results: [], snapshot: this.snapshot(user) });
    const results = [];
    for (const batch of b.batches) {
      const response = await this.apply(user, batch);
      results.push(await response.json());
    }
    user = this.currentUser(user);
    return json({ protocol: 2, results, feed: this.changes(user, b.instance_id, b.after) });
  }
  async login(request, b) {
    if (
      typeof b.username !== "string" ||
      !b.username.trim() ||
      b.username.length > 100 ||
      typeof b.password !== "string" ||
      !b.password.length ||
      b.password.length > 200
    )
      throw new HttpError(422, "نام کاربری و رمز ورود معتبر نیست.");
    identity(b.device_id);
    const username = b.username.trim(),
      peer = request.headers.get("CF-Connecting-IP") || "unknown";
    const failures = this.one(
      "SELECT COUNT(*) AS n FROM login_failures WHERE peer=? AND username=? AND time>?",
      peer,
      username,
      now() - 900,
    ).n;
    if (failures >= 5)
      throw new HttpError(
        429,
        "تلاش‌های ورود زیاد است؛ ۱۵ دقیقه دیگر تلاش کنید.",
      );
    const user = this.one("SELECT * FROM users WHERE username=?", username);
    // Keep existing Argon2id parameters and hashes, so passwords do not need changing.
    let valid = false;
    if (user)
      valid = await this.passwordTask(() => argon2Verify({
        password: b.password,
        hash: user.password_hash,
      }));
    else
      await this.passwordTask(() => argon2id({
        password: b.password,
        salt: encoder.encode("missing-user-salt"),
        iterations: 3,
        parallelism: 4,
        memorySize: 65536,
        hashLength: 32,
      }));
    if (!valid || !user?.active) {
      this.sql.exec(
        "INSERT INTO login_failures VALUES(?,?,?)",
        peer,
        username,
        now(),
      );
      throw new HttpError(401, "نام کاربری یا رمز ورود صحیح نیست.");
    }
    const value = token(),
      hash = await sha(value);
    const current = this.one("SELECT * FROM users WHERE id=?", user.id);
    if (!current?.active || current.password_hash !== user.password_hash)
      throw new HttpError(401, "حساب تغییر کرده است؛ دوباره وارد شوید.");
    this.tx(() => {
      this.sql.exec(
        "DELETE FROM login_failures WHERE time<? OR (peer=? AND username=?)",
        now() - 86400,
        peer,
        username,
      );
      this.sql.exec("DELETE FROM sessions WHERE expires<?", now());
      this.sql.exec(
        "INSERT INTO sessions VALUES(?,?,?,?)",
        hash,
        user.id,
        b.device_id,
        now() + 43200,
      );
    });
    return json({
      token: value,
      user: {
        id: user.id,
        username: current.username,
        display_name: current.display_name,
        role: current.role,
      },
      instance_id: this.instance(),
      edit_policy: "changed_fields_last_writer",
      protocol: 1,
      sync_protocols: [1, 2],
      expires_in: 43200,
    });
  }
  commit(state, versions, touched, origin) {
    const updates = [];
    for (const k of [...touched].sort()) {
      const [table, id] = k.split(":"),
        data = state.get(k) ?? null,
        revision = (versions.get(k) || 0) + 1;
      this.sql.exec(
        "INSERT OR REPLACE INTO entities VALUES(?,?,?,?,?)",
        table,
        id,
        revision,
        data === null ? 1 : 0,
        data === null ? null : canonical(data),
      );
      updates.push({
        table,
        entity_id: id,
        revision,
        deleted: data === null,
        data,
      });
    }
    const cursor =
      Number(this.one("SELECT value FROM meta WHERE key='cursor'").value) + 1;
    this.sql.exec("UPDATE meta SET value=? WHERE key='cursor'", String(cursor));
    this.sql.exec(
      "INSERT INTO changes(seq,updates,batch_id,user_id,device_id) VALUES(?,?,?,?,?)",
      cursor,
      canonical(updates),
      origin.batch_id ?? null,
      origin.user_id ?? null,
      origin.device_id ?? null,
    );
    return { cursor, updates };
  }
  async apply(user, b) {
    identity(b.id);
    identity(b.user_id);
    identity(b.device_id);
    if (b.user_id !== user.id || b.device_id !== user.device_id)
      throw new HttpError(403, "تغییرات متعلق به حساب یا دستگاه دیگری است.");
    if ((b.protocol ?? 1) !== 1)
      throw new HttpError(426, "نسخه برنامه با سرور سازگار نیست.");
    if (
      typeof (b.operation ?? "change") !== "string" ||
      (b.operation ?? "change").length > 100
    )
      throw new HttpError(422, "Invalid operation");
    const payload = {
        id: b.id,
        device_id: b.device_id,
        user_id: b.user_id,
        protocol: b.protocol ?? 1,
        operation: b.operation ?? "change",
        entries: b.entries,
      },
      digest = await sha(canonical(payload));
    // Recheck after asynchronous hashing/body reads: a concurrent admin may
    // have revoked this session or changed its role in the meantime.
    user = this.currentUser(user);
    const receipt = this.one("SELECT * FROM receipts WHERE id=?", b.id);
    if (receipt) {
      if (
        receipt.user_id !== user.id ||
        receipt.device_id !== b.device_id ||
        receipt.payload_hash !== digest
      )
        throw new HttpError(
          409,
          "شناسه تراکنش با محتوای دیگری استفاده شده است.",
        );
      return json(JSON.parse(receipt.result));
    }
    if (
      !Array.isArray(b.entries) ||
      !b.entries.length ||
      b.entries.length > 100
    )
      throw new HttpError(422, "Invalid entries");
    const { state, versions } = this.state();
    const expected = (e, k) => {
      if (!e.after_batch) {
        const revision = e.revision ?? 0;
        if (!Number.isInteger(revision) || revision < 0)
          throw new Conflict("INVALID_REVISION", "نسخه رکورد معتبر نیست.");
        return revision;
      }
      identity(e.after_batch);
      const prior = this.one(
        "SELECT * FROM receipts WHERE id=?",
        e.after_batch,
      );
      if (
        !prior ||
        prior.user_id !== user.id ||
        prior.device_id !== b.device_id
      )
        throw new Conflict(
          "DEPENDENCY",
          "تغییر قبلی هنوز توسط سرور پذیرفته نشده است.",
        );
      const result = JSON.parse(prior.result);
      if (result.status !== "accepted")
        throw new Conflict(
          "DEPENDENCY",
          "تغییر قبلی با تعارض روبرو شده است؛ این تغییر هم نیاز به بررسی دارد.",
        );
      for (const u of result.updates)
        if (key(u.table, u.entity_id) === k) return u.revision;
      throw new Conflict("DEPENDENCY", "نسخه تغییر وابسته پیدا نشد.");
    };
    let candidate, touched, result;
    try {
      for (const e of b.entries)
        if (e.after_batch) expected(e, key(e.table, e.entity_id));
      ({ candidate, touched } = applyEntries(
        state,
        versions,
        b.entries,
        user.role,
        expected,
      ));
    } catch (error) {
      if (!(error instanceof Conflict)) throw error;
      result = {
        status: "conflict",
        id: b.id,
        code: error.code,
        message: error.message,
        updates: b.entries
          .filter((e) => TABLES[e.table])
          .map((e) => ({
            table: e.table,
            entity_id: e.entity_id,
            revision: versions.get(key(e.table, e.entity_id)) || 0,
            deleted: !state.has(key(e.table, e.entity_id)),
            data: state.get(key(e.table, e.entity_id)) ?? null,
          })),
      };
    }
    this.tx(() => {
      if (!result) {
        const { cursor, updates } = this.commit(candidate, versions, touched, {
          batch_id: b.id,
          user_id: user.id,
          device_id: b.device_id,
        });
        result = { status: "accepted", id: b.id, cursor, updates };
      }
      this.sql.exec(
        "INSERT INTO receipts VALUES(?,?,?,?,?,?)",
        b.id,
        user.id,
        b.device_id,
        digest,
        canonical(result),
        now(),
      );
      this.sql.exec(
        "INSERT INTO audit(user_id,device_id,batch_id,operation,result,time) VALUES(?,?,?,?,?,?)",
        user.id,
        b.device_id,
        b.id,
        payload.operation,
        result.status,
        now(),
      );
    });
    return json(result);
  }
  async editUser(actor, path, method, b) {
    if (actor.role !== "admin")
      throw new HttpError(403, "دسترسی مدیر لازم است.");
    if (
      typeof b.username !== "string" ||
      !b.username.trim() ||
      b.username.length > 100 ||
      typeof b.display_name !== "string" ||
      !b.display_name.trim() ||
      b.display_name.length > 100 ||
      !["admin", "staff", "viewer"].includes(b.role) ||
      (b.active !== undefined && typeof b.active !== "boolean")
    )
      throw new HttpError(422, "مشخصات کاربر معتبر نیست.");
    if (
      b.password != null &&
      (typeof b.password !== "string" ||
        b.password.length < 12 ||
        b.password.length > 200)
    )
      throw new HttpError(422, "رمز باید بین ۱۲ و ۲۰۰ کاراکتر باشد.");
    if (method === "POST" && !b.password)
      throw new HttpError(422, "رمز ورود الزامی است.");
    const id = method === "POST" ? uid() : path.split("/").at(-1),
      active = b.active ?? true;
    if (id === actor.id && (b.role !== "admin" || !active))
      throw new HttpError(
        409,
        "نمی‌توانید حساب مدیر خود را غیرفعال یا تنزل دهید.",
      );
    const old =
      method === "PUT" ? this.one("SELECT * FROM users WHERE id=?", id) : null;
    if (method === "PUT" && !old) throw new HttpError(404, "کاربر پیدا نشد.");
    const duplicate = this.one(
      "SELECT id FROM users WHERE username=?",
      b.username.trim(),
    );
    if (duplicate && duplicate.id !== id)
      throw new HttpError(409, "نام کاربری قبلاً استفاده شده است.");
    const password = b.password
      ? await this.passwordTask(() => argon2id({
          password: b.password,
          salt: crypto.getRandomValues(new Uint8Array(16)),
          iterations: 3,
          parallelism: 4,
          memorySize: 65536,
          hashLength: 32,
          outputType: "encoded",
        }))
      : old.password_hash;
    actor = this.currentUser(actor);
    if (actor.role !== "admin") throw new HttpError(403, "دسترسی مدیر لازم است.");
    const current = method === "PUT" ? this.one("SELECT * FROM users WHERE id=?", id) : null;
    if (method === "PUT" && (!current || current.password_hash !== old.password_hash ||
        current.username !== old.username || current.role !== old.role || current.active !== old.active))
      throw new HttpError(409, "حساب همزمان تغییر کرد؛ دوباره دریافت کنید.");
    const duplicateNow = this.one("SELECT id FROM users WHERE username=?", b.username.trim());
    if (duplicateNow && duplicateNow.id !== id) throw new HttpError(409, "نام کاربری قبلاً استفاده شده است.");
    this.tx(() => {
      if (method === "POST")
        this.sql.exec(
          "INSERT INTO users VALUES(?,?,?,?,?,?)",
          id,
          b.username.trim(),
          b.display_name,
          b.role,
          password,
          active ? 1 : 0,
        );
      else {
        this.sql.exec(
          "UPDATE users SET username=?,display_name=?,role=?,password_hash=?,active=? WHERE id=?",
          b.username.trim(),
          b.display_name,
          b.role,
          password,
          active ? 1 : 0,
          id,
        );
        this.sql.exec("DELETE FROM sessions WHERE user_id=?", id);
      }
    });
    return json(method === "POST" ? { id } : { ok: true });
  }
  exportData() {
    return {
      format: "laptops-server-export-v1",
      exported_at: new Date().toISOString(),
      tables: Object.fromEntries(
        exportTables.map((t) => [t, this.rows("SELECT * FROM " + t)]),
      ),
    };
  }
  async alarm() {
    await this.backup();
  }
  async backup() {
    // Cron and a retry alarm can overlap. Share one upload without locking API
    // requests while R2 or compression is waiting on I/O.
    if (this.backupPending) return this.backupPending;
    this.backupPending = this.runBackup();
    try {
      return await this.backupPending;
    } finally {
      this.backupPending = null;
    }
  }
  async runBackup() {
    try {
      return await this.performBackup();
    } catch (error) {
      await this.ctx.storage.setAlarm(Date.now() + 15 * 60 * 1000);
      throw error;
    }
  }
  async performBackup() {
    // exportData is synchronous, so this captures one consistent snapshot.
    // All subsequent work uses that snapshot, not the live database.
    const body = encoder.encode(canonical(this.exportData()));
    const compressed = await new Response(
      new Blob([body]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer();
    const stamp = new Date().toISOString().replaceAll(/[-:.]/g, ""),
      path =
        "workers/daily/server-" +
        stamp +
        "-" +
        uid().slice(0, 8) +
        ".json.gz";
    const digest = await sha(compressed);
    await this.env.BACKUPS.put(path, compressed, {
      httpMetadata: { contentType: "application/gzip" },
    });
    const restored = await this.env.BACKUPS.get(path);
    if (!restored || (await sha(await restored.arrayBuffer())) !== digest)
      throw Error("Backup checksum mismatch");
    const manifest = {
      format: "laptops-server-export-v1",
      object: path,
      sha256: digest,
      bytes: compressed.byteLength,
      verified: true,
      completed_at: new Date().toISOString(),
    };
    await this.env.BACKUPS.put(
      path + ".manifest.json",
      JSON.stringify(manifest),
      { httpMetadata: { contentType: "application/json" } },
    );
    this.sql.exec(
      "INSERT OR REPLACE INTO meta VALUES('last_worker_backup',?)",
      JSON.stringify(manifest),
    );
    await this.ctx.storage.deleteAlarm();
    return manifest;
  }
}
const releaseFiles = new Set([
  "index.html",
  "4.1.0/index.html",
  "4.1.0/SHA256SUMS",
  "4.1.0/LaptopManager-Windows-x64.zip",
  "4.1.0/LaptopManager-Linux-x64.tar.gz",
  "4.1.0/LaptopManager-Android-4.1.0-release.apk",
]);
const handler = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/downloads")
      return Response.redirect(url.origin + "/downloads/", 301);
    if (url.pathname.startsWith("/downloads/")) {
      if (!["GET", "HEAD"].includes(request.method))
        return new Response("Method not allowed", { status: 405 });
      let file = url.pathname.slice("/downloads/".length);
      if (!file || file.endsWith("/")) file += "index.html";
      if (!releaseFiles.has(file))
        return new Response("Not found", { status: 404 });
      const range = request.headers.get("range");
      const object = await env.BACKUPS.get(
        "releases/" + file,
        range ? { range: request.headers } : {},
      );
      if (!object) return new Response("Not found", { status: 404 });
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("ETag", object.httpEtag);
      headers.set("Cache-Control", "public, max-age=3600");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Accept-Ranges", "bytes");
      const partial = !!range && !!object.range;
      if (partial) {
        const r = object.range;
        headers.set(
          "Content-Range",
          `bytes ${r.offset}-${r.offset + r.length - 1}/${object.size}`,
        );
        headers.set("Content-Length", String(r.length));
      } else headers.set("Content-Length", String(object.size));
      return new Response(request.method === "HEAD" ? null : object.body, {
        status: partial ? 206 : 200,
        headers,
      });
    }
    if (Number(request.headers.get("content-length") || 0) > 2 * 1024 * 1024)
      return json({ detail: "درخواست بیش از حد بزرگ است." }, 413);
    let name = "production";
    if (
      env.STAGING_TESTS === "enabled" &&
      env.MIGRATION_SECRET &&
      request.headers.get("X-Laptops-Test-Key") === env.MIGRATION_SECRET
    ) {
      const id = request.headers.get("X-Laptops-Test-Id");
      if (!/^[0-9a-f]{32}$/.test(id || ""))
        return json({ detail: "Invalid isolated test ID" }, 400);
      name = "test-" + id;
    }
    const object = env.DB.get(env.DB.idFromName(name));
    if (url.pathname === "/__migration/backup" && request.method === "POST") {
      if (
        !env.MIGRATION_SECRET ||
        request.headers.get("Authorization") !==
          "Bearer " + env.MIGRATION_SECRET
      )
        return json({ detail: "Not found" }, 404);
      return json(await object.backup());
    }
    return object.fetch(request);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(env.DB.get(env.DB.idFromName("production")).backup());
  },
};
export default {
  async fetch(request, env) {
    const started = Date.now();
    try {
      const response = await handler.fetch(request, env);
      const headers = new Headers(response.headers);
      headers.set("Server-Timing", `api;dur=${Date.now() - started}`);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch (error) {
      // Object restarts, overload and infrastructure failures must remain
      // retryable for existing desktop/Android clients, not become auth errors.
      console.error("API infrastructure failure", error.name, error.message);
      const response = json(
        { detail: "سرویس موقتاً در دسترس نیست؛ تغییرات محلی محفوظ است." },
        503,
      );
      response.headers.set("Retry-After", "5");
      return response;
    }
  },
  scheduled: handler.scheduled,
};
