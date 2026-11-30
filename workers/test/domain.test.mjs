import test from "node:test";
import assert from "node:assert/strict";
import {
  TABLES,
  applyEntries,
  validate,
  key,
  normalizeLaptop,
  canonical,
} from "../src/domain.mjs";
const id = (n) => String(n).padStart(32, "0");
const loan = () => ({
  bell_period: 1,
  grade_level: "Grade",
  teacher_name: "Teacher",
  recipient_name: "Person",
  laptop_number: "۱۲",
  initial_condition: "Healthy",
  return_condition: null,
  returner_name: null,
  lend_time: "2026-10-11T12:00:00",
  return_time: null,
  status: "ACTIVE",
  notes: "",
});
const entry = (table, id, before, after, revision = 1) => ({
  table,
  entity_id: id,
  before,
  after,
  revision,
});
const apply = (state, versions, entries, role = "admin") =>
  applyEntries(state, versions, entries, role, (e) => e.revision ?? 0);
test("same-field edit wins and unrelated changes survive", () => {
  const before = loan(),
    current = { ...before, teacher_name: "Peer", notes: "Peer note" },
    after = { ...before, notes: "Offline note" };
  const r = apply(
    new Map([[key("loans", id(1)), current]]),
    new Map([[key("loans", id(1)), 2]]),
    [entry("loans", id(1), before, after)],
  );
  assert.equal(r.candidate.get(key("loans", id(1))).notes, "Offline note");
  assert.equal(r.candidate.get(key("loans", id(1))).teacher_name, "Peer");
});
test("active laptop uniqueness normalizes Persian digits", () => {
  assert.equal(normalizeLaptop(" ١٢ "), "12");
  assert.throws(
    () =>
      apply(new Map([[key("loans", id(1)), loan()]]), new Map(), [
        entry("loans", id(2), null, { ...loan(), laptop_number: "12" }, 0),
      ]),
    (e) => e.code === "LAPTOP_BUSY",
  );
});
test("deleted IDs remain reserved and stale deletion is rejected", () => {
  assert.throws(
    () =>
      apply(new Map(), new Map([[key("loans", id(1)), 3]]), [
        entry("loans", id(1), null, loan(), 0),
      ]),
    (e) => e.code === "ALREADY_EXISTS",
  );
  assert.throws(
    () =>
      apply(
        new Map([[key("loans", id(1)), loan()]]),
        new Map([[key("loans", id(1)), 2]]),
        [entry("loans", id(1), loan(), null, 1)],
      ),
    (e) => e.code === "STALE_REVISION",
  );
});
function stock() {
  const type = { name: "Cable", brand: "", model: "", description: "" },
    item = {
      type_id: id(1),
      name: "USB",
      brand: "",
      model: "",
      code: "C1",
      description: "",
      location: "",
      total: 1,
      low_stock_threshold: 0,
    };
  return new Map([
    [key("stock_types", id(1)), type],
    [key("inventory_items", id(2)), item],
  ]);
}
const accessory = () => ({
  item_id: id(2),
  borrower: "Person",
  quantity: 1,
  returned: 0,
  missing: 0,
  lend_time: "2026-10-11T12:00:00",
  due_time: null,
  last_return_time: null,
  notes: "",
});
test("last-unit lending and over-return remain bounded", () => {
  const s = stock();
  s.set(key("inventory_loans", id(3)), accessory());
  assert.throws(
    () =>
      apply(s, new Map(), [
        entry("inventory_loans", id(4), null, accessory(), 0),
      ]),
    (e) => e.code === "INSUFFICIENT_STOCK",
  );
  const returned = { ...accessory(), returned: 1 };
  const r = apply(s, new Map(), [
    entry("inventory_loans", id(3), accessory(), returned),
  ]);
  assert.equal(r.candidate.get(key("inventory_loans", id(3))).returned, 1);
  assert.throws(
    () =>
      apply(r.candidate, new Map(), [
        entry("inventory_loans", id(3), accessory(), returned),
      ]),
    (e) => e.code === "OVER_RETURN",
  );
});
test("staff cannot edit stock metadata, viewers cannot write", () => {
  const s = stock(),
    item = s.get(key("inventory_items", id(2)));
  assert.throws(
    () =>
      apply(
        s,
        new Map(),
        [entry("inventory_items", id(2), item, { ...item, description: "x" })],
        "staff",
      ),
    (e) => e.code === "FORBIDDEN",
  );
  assert.throws(
    () =>
      apply(
        new Map(),
        new Map(),
        [entry("loans", id(1), null, loan())],
        "viewer",
      ),
    (e) => e.code === "FORBIDDEN",
  );
});
test("canonical payload hashing remains stable", () => {
  assert.equal(
    canonical({ z: "فارسی", a: [null, { b: 1, a: 2 }] }),
    '{"a":[null,{"a":2,"b":1}],"z":"فارسی"}',
  );
});
