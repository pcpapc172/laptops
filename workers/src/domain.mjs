export const TABLES = {
  loans: [
    "bell_period",
    "grade_level",
    "teacher_name",
    "recipient_name",
    "laptop_number",
    "initial_condition",
    "return_condition",
    "returner_name",
    "lend_time",
    "return_time",
    "status",
    "notes",
  ],
  preset_teachers: ["name"],
  preset_grades: ["name"],
  stock_types: ["name", "brand", "model", "description"],
  inventory_items: [
    "type_id",
    "name",
    "brand",
    "model",
    "code",
    "description",
    "location",
    "total",
    "low_stock_threshold",
  ],
  inventory_loans: [
    "item_id",
    "borrower",
    "quantity",
    "returned",
    "missing",
    "lend_time",
    "due_time",
    "last_return_time",
    "notes",
  ],
  inventory_missing: [
    "item_id",
    "loan_id",
    "quantity",
    "recovered",
    "reporter",
    "notes",
    "reported_time",
  ],
  inventory_events: [
    "item_id",
    "action",
    "quantity",
    "person",
    "notes",
    "time",
  ],
};
export const REFERENCES = {
  inventory_items: { type_id: "stock_types" },
  inventory_loans: { item_id: "inventory_items" },
  inventory_missing: { item_id: "inventory_items", loan_id: "inventory_loans" },
  inventory_events: { item_id: "inventory_items" },
};
export const COUNTERS = {
  inventory_loans: ["returned", "missing"],
  inventory_missing: ["recovered"],
};
const STAFF_UPDATES = {
  loans: TABLES.loans,
  inventory_loans: ["returned", "missing", "last_return_time"],
  inventory_missing: ["recovered"],
};
export class Conflict extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new Conflict(code, message);
};
export function identity(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{32}$/.test(value))
    fail("INVALID_ID", "شناسه رکورد معتبر نیست.");
  return value;
}
export function integer(value, min = 0, max = 1000000) {
  if (!Number.isInteger(value) || value < min || value > max)
    fail("INVALID_QUANTITY", "تعداد وارد شده معتبر نیست.");
  return value;
}
function text(value, required = false, max = 20000) {
  if (value == null && !required) return "";
  if (
    typeof value !== "string" ||
    value.length > max ||
    (required && !value.trim())
  )
    fail("INVALID_TEXT", "متن الزامی یا طول متن معتبر نیست.");
  return value;
}
function date(value, required = false) {
  if (!value && !required) return;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    fail("INVALID_DATE", "تاریخ معتبر نیست.");
}
export function normalizeLaptop(value) {
  return value
    .trim()
    .toLowerCase()
    .replace(
      /[۰-۹٠-٩]/g,
      (c) => "01234567890123456789"["۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(c)],
    );
}
export const key = (table, id) => table + ":" + id;
const fieldsMatch = (row, table) =>
  row &&
  typeof row === "object" &&
  !Array.isArray(row) &&
  JSON.stringify(Object.keys(row).sort()) ===
    JSON.stringify([...TABLES[table]].sort());
export function validate(state) {
  const active = new Set(),
    unique = Object.fromEntries(
      [
        "stock_types",
        "preset_teachers",
        "preset_grades",
        "inventory_items",
      ].map((t) => [t, new Set()]),
    ),
    reserved = new Map(),
    reported = new Map();
  for (const [k, row] of state) {
    const [table, id] = k.split(":");
    identity(id);
    if (!TABLES[table] || !fieldsMatch(row, table))
      fail("INVALID_FIELDS", "فیلدهای رکورد معتبر نیستند.");
    for (const [field, value] of Object.entries(row)) {
      if (
        [
          "bell_period",
          "quantity",
          "returned",
          "missing",
          "recovered",
          "total",
          "low_stock_threshold",
        ].includes(field)
      )
        continue;
      if (REFERENCES[table]?.[field]) {
        if (value) {
          identity(value);
          if (!state.has(key(REFERENCES[table][field], value)))
            fail(
              "MISSING_REFERENCE",
              "رکورد وابسته حذف شده یا هنوز ثبت نشده است.",
            );
        } else if (field !== "loan_id")
          fail("MISSING_REFERENCE", "رکورد وابسته الزامی است.");
      } else text(value);
    }
    if (table === "loans") {
      integer(row.bell_period, 1, 5);
      for (const f of [
        "teacher_name",
        "recipient_name",
        "laptop_number",
        "initial_condition",
      ])
        text(row[f], true);
      date(row.lend_time, true);
      if (!["ACTIVE", "RETURNED"].includes(row.status))
        fail("INVALID_STATUS", "وضعیت امانت معتبر نیست.");
      if (row.status === "ACTIVE") {
        const n = normalizeLaptop(row.laptop_number);
        if (active.has(n))
          fail("LAPTOP_BUSY", "این لپ‌تاپ در رکورد فعال دیگری در امانت است.");
        active.add(n);
        if (row.return_time || row.returner_name || row.return_condition)
          fail("INVALID_RETURN", "امانت فعال نباید اطلاعات بازگشت داشته باشد.");
      } else {
        date(row.return_time, true);
        text(row.returner_name, true);
        text(row.return_condition, true);
      }
    }
    if (["stock_types", "preset_teachers", "preset_grades"].includes(table)) {
      const n = text(row.name, true).trim();
      if (unique[table].has(n))
        fail("DUPLICATE_NAME", "این نام قبلاً ثبت شده است.");
      unique[table].add(n);
    }
    if (table === "inventory_items") {
      text(row.name, true);
      integer(row.total);
      integer(row.low_stock_threshold);
      if (row.code) {
        if (unique[table].has(row.code))
          fail("DUPLICATE_CODE", "کد کالا باید یکتا باشد.");
        unique[table].add(row.code);
      }
    }
    if (table === "inventory_loans") {
      integer(row.quantity, 1);
      integer(row.returned);
      integer(row.missing);
      text(row.borrower, true);
      date(row.lend_time, true);
      date(row.due_time);
      date(row.last_return_time);
      const outstanding = row.quantity - row.returned - row.missing;
      if (outstanding < 0)
        fail(
          "OVER_RETURN",
          "تعداد بازگشت یا مفقودی از تعداد در امانت بیشتر است.",
        );
      reserved.set(row.item_id, (reserved.get(row.item_id) || 0) + outstanding);
    }
    if (table === "inventory_missing") {
      integer(row.quantity, 1);
      integer(row.recovered);
      text(row.reporter, true);
      text(row.notes, true);
      date(row.reported_time, true);
      if (row.recovered > row.quantity)
        fail("OVER_RECOVERY", "تعداد پیدا شده از مفقودی بیشتر است.");
      if (
        row.loan_id &&
        state.get(key("inventory_loans", row.loan_id)).item_id !== row.item_id
      )
        fail("WRONG_LOAN", "امانت مربوط به این کالا نیست.");
      reserved.set(
        row.item_id,
        (reserved.get(row.item_id) || 0) + row.quantity - row.recovered,
      );
      if (row.loan_id)
        reported.set(
          row.loan_id,
          (reported.get(row.loan_id) || 0) + row.quantity,
        );
    }
    if (table === "inventory_events") {
      integer(row.quantity, -1000000);
      if (
        !["ADD", "EDIT", "LEND", "RETURN", "MISSING", "FOUND"].includes(
          row.action,
        )
      )
        fail("INVALID_EVENT", "نوع گردش انبار معتبر نیست.");
      date(row.time, true);
    }
  }
  for (const [id, n] of reserved)
    if (n > state.get(key("inventory_items", id)).total)
      fail(
        "INSUFFICIENT_STOCK",
        "موجودی مشترک کافی نیست؛ کاربر دیگری از این کالا استفاده کرده است.",
      );
  for (const [k, r] of state)
    if (
      k.startsWith("inventory_loans:") &&
      r.missing !== (reported.get(k.split(":")[1]) || 0)
    )
      fail("MISSING_REPORT", "مفقودی امانت باید همراه با گزارش ثبت شود.");
}
export function applyEntries(state, versions, entries, role, expected) {
  const candidate = new Map(
      [...state].map(([k, v]) => [k, structuredClone(v)]),
    ),
    touched = new Set();
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 100)
    fail("INVALID_BATCH", "تعداد تغییرات معتبر نیست.");
  for (const e of entries) {
    const table = e.table,
      id = identity(e.entity_id);
    if (!TABLES[table]) fail("INVALID_TABLE", "نوع رکورد معتبر نیست.");
    const k = key(table, id);
    if (touched.has(k))
      fail("DUPLICATE_ENTRY", "یک رکورد نباید در یک تراکنش چند بار تغییر کند.");
    touched.add(k);
    const before = e.before ?? null,
      after = e.after ?? null;
    if (before === null && after === null)
      fail("INVALID_BATCH", "تغییر خالی معتبر نیست.");
    if (
      (before !== null && !fieldsMatch(before, table)) ||
      (after !== null && !fieldsMatch(after, table))
    )
      fail("INVALID_FIELDS", "نسخه رکورد معتبر نیست.");
    const changed =
      before === null
        ? new Set(Object.keys(after || {}))
        : new Set(
            TABLES[table].filter(
              (f) =>
                JSON.stringify((after || {})[f] ?? null) !==
                JSON.stringify(before[f] ?? null),
            ),
          );
    if (role === "viewer") fail("FORBIDDEN", "حساب شما فقط اجازه مشاهده دارد.");
    if (
      role === "staff" &&
      (after === null ||
        (before === null &&
          ![
            "loans",
            "inventory_loans",
            "inventory_missing",
            "inventory_events",
          ].includes(table)) ||
        (before !== null &&
          ![...changed].every((f) => (STAFF_UPDATES[table] || []).includes(f))))
    )
      fail("FORBIDDEN", "این تغییر به دسترسی مدیر نیاز دارد.");
    if (table === "inventory_events" && before !== null)
      fail("IMMUTABLE_EVENT", "گردش انبار قابل ویرایش یا حذف نیست.");
    if (
      ["inventory_loans", "inventory_missing"].includes(table) &&
      before !== null
    ) {
      const allowed = [
        ...COUNTERS[table],
        ...(table === "inventory_loans" ? ["last_return_time"] : []),
      ];
      if (after === null || ![...changed].every((f) => allowed.includes(f)))
        fail("IMMUTABLE_LOAN", "مشخصات اصلی امانت و گزارش قابل تغییر نیستند.");
    }
    if (before === null) {
      if (candidate.has(k) || versions.get(k) || 0)
        fail("ALREADY_EXISTS", "شناسه رکورد قبلاً ثبت شده است.");
      candidate.set(k, structuredClone(after));
      continue;
    }
    if (!candidate.has(k))
      fail("DELETED", "این رکورد توسط کاربر دیگری حذف شده است.");
    const current = candidate.get(k),
      counterUpdate =
        !!COUNTERS[table] &&
        [...changed].every((f) =>
          [...COUNTERS[table], "last_return_time"].includes(f),
        );
    const revision = expected(e, k);
    if (after === null && (versions.get(k) || 0) !== revision)
      fail(
        "STALE_REVISION",
        "رکورد پیش از حذف تغییر کرده است؛ نسخه فعلی را بررسی کنید.",
      );
    if (
      table === "inventory_items" &&
      after !== null &&
      changed.has("total") &&
      current.total !== before.total
    )
      fail(
        "STALE_QUANTITY",
        "تعداد موجودی تغییر کرده است؛ شمارش فعلی و دلیل اصلاح را بررسی کنید.",
      );
    if (after === null) candidate.delete(k);
    else {
      const updated = { ...current };
      for (const f of changed) {
        if (counterUpdate && COUNTERS[table].includes(f)) {
          const delta = integer(after[f]) - integer(before[f]);
          if (delta <= 0)
            fail("INVALID_DELTA", "تغییر تعداد باید افزایشی باشد.");
          updated[f] = integer(current[f]) + delta;
        } else updated[f] = after[f];
      }
      candidate.set(k, updated);
    }
  }
  validate(candidate);
  return { candidate, touched };
}
export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonical(value[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(value);
}
