import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyCommit,
  confirm,
  finishSave,
  initialReview,
  receiptSource,
  observe,
  ordinaryVersion,
  propose,
  withList,
  writeBasis,
} from "../../src/detail-session.ts";

const task = {
  id: "t",
  title: "Task",
  list_id: "A",
  version: "v1",
  notes: "",
  deleted: false,
  conflicts: {},
  tag_ids: [],
};
const times = { timezone: "UTC" };
const catalog = { deleted: new Set() };
const category = (id) => ({ id, name: id, version: id + "1" });
const detail = (row, list) => ({
  ...row,
  kind: "detail",
  active_list: list && { ...list },
  unassigned: list === null ? true : undefined,
  editor_times: times,
});
function saved(before, patch, version, new_list) {
  const input = {
    id: before.id,
    expected_version: before.version,
    task: patch,
    new_list,
    new_tags: [],
    idempotency_key: "save-" + version,
  };
  return {
    kind: "saved",
    input,
    times,
    task: { ...before, ...patch, version },
  };
}

// Limit the model to one task with a pending step. Opening a fresh session
// starts a new step. React owns the text itself (steps.spec.mjs). The oracle
// advances from business events only, including after a refused note save.
function play(start, ...actions) {
  const lists = { A: category("A"), B: category("B"), C: category("C") };
  if (start === "orphan") lists.A = null;
  let row = task;
  let mode = start === "unknown" ? "waiting" : "ready";
  const active = () => (mode === "waiting" ? undefined : lists[row.list_id]);
  const name = () => [row.list_id, active()?.name ?? null];
  let accepted = mode === "waiting" ? undefined : name();
  let current = detail(row, active());
  let form = detail(row, active());
  let review = observe(initialReview, current, true);
  let path = start;
  function check() {
    // Attempt an independent write at every prefix, including when the UI
    // would disable it. A known deleted list requires an explicit null.
    const expected =
      mode === "ready"
        ? {
            id: "t",
            expected_version: row.version,
            expected_list_version: active()?.version ?? null,
          }
        : undefined;
    assert.deepEqual(writeBasis(review, current), expected, path);
    assert.equal(review.pending, mode === "review", path);
    const seen = review.accepted;
    assert.deepEqual(seen && [seen.list, seen.name], accepted, path);
    assert.deepEqual(current, detail(row, active()), path);
  }
  check();
  for (const [index, action] of actions.entries()) {
    path += " → " + action;
    const version = "v" + (index + 2);
    const list = lists[row.list_id];
    if (action === "confirm") {
      review = confirm(review, current);
      mode = "ready";
    } else if (action === "save") {
      // Only a move can invalidate this form. Confirmation of an independent
      // write cannot also authorize overwriting another editor's move.
      const valid = row.list_id === form.list_id;
      assert.equal(
        ordinaryVersion(form, current, catalog.deleted),
        valid ? row.version : form.version,
        path,
      );
      if (valid) {
        const receipt = saved(row, { notes: "draft-" + version }, version);
        row = { ...row, notes: "draft-" + version, version };
        review = propose(review, current, receipt.input, []);
        current = applyCommit(current, receipt, { lists: [], catalog });
        review = finishSave(review, receipt, current);
        form = detail(row, active());
      }
    } else {
      if (action === "move") {
        const destination = Object.values(lists).find(
          (l) => l && l.id !== row.list_id,
        );
        row = { ...row, list_id: destination.id, version };
      } else if (action === "delete") {
        lists[row.list_id] = null;
      } else if (action === "rename" || action === "visible-rename") {
        lists[row.list_id] = { ...list, name: list.name + "!", version };
      } else if (action === "group") {
        lists[row.list_id] = { ...list, version };
      } else if (action === "notes") {
        row = { ...row, notes: "external", version };
      } else if (action === "unseen-roundtrip") {
        row = { ...row, version };
      } else assert.ok(action === "read" || action === "reopen");

      if (action === "reopen" || mode === "waiting") mode = "ready";
      else if (["move", "rename", "delete"].includes(action)) mode = "review";
      current = detail(row, active());
      if (action === "reopen") {
        form = detail(row, active());
        review = initialReview;
      }
    }
    if (mode === "ready") accepted = name();
    review = observe(review, current, action !== "visible-rename");
    check();
  }
  // Only the model constrains the next action. No production predicate is
  // consulted when deciding which traces are reachable.
  const choices = ["move", "read", "reopen", "save"];
  if (lists[row.list_id]) choices.push("rename", "delete");
  if (mode === "review") choices.push("confirm");
  return choices;
}

test("return-to-origin", () => play("active", "move", "move"));
test("unrelated-refresh", () => play("active", "notes"));

test("confirmed and unseen moves, drafts and visible names", () => {
  play("active", "move", "confirm", "move", "confirm");
  play("active", "unseen-roundtrip");
  play("active", "rename", "save", "confirm", "group");
  play("active", "visible-rename", "group");
  play("orphan", "save");
  play("active", "delete", "save", "confirm");
});

test("reachable adjacent actions in a detail session", (t) => {
  const paths = [["active"], ["orphan"], ["unknown"]];
  const pairs = new Set();
  // Breadth first. Include a setup event for pairs starting in review.
  for (const path of paths) {
    const choices = play(...path);
    if (path.length > 2) pairs.add(path.slice(-2).join(" → "));
    if (path.length < 4)
      for (const action of choices) paths.push([...path, action]);
  }
  // A deleted list cannot be renamed/deleted. Neither confirmation nor
  // reopening leaves another confirmation outstanding.
  const impossible = [
    "delete → delete",
    "delete → rename",
    "confirm → confirm",
    "reopen → confirm",
  ];
  const events = [
    "move",
    "read",
    "reopen",
    "save",
    "rename",
    "delete",
    "confirm",
  ];
  const adjacent = events.flatMap((a) => events.map((b) => a + " → " + b));
  assert.deepEqual(
    pairs,
    new Set(adjacent.filter((pair) => !impossible.includes(pair))),
  );
  t.diagnostic(`${paths.length} prefixes, ${pairs.size} adjacent pairs`);
});

test("a requested move needs a matching commit and a current destination", () => {
  const a = category("A"),
    b = category("B"),
    c = category("C");
  const move = saved(task, { list_id: "B" }, "v2");
  const b2 = detail(move.task, b);
  const a3 = detail({ ...task, version: "v3" }, a);
  const c3 = detail({ ...task, list_id: "C", version: "v3" }, c);
  const b4 = detail({ ...move.task, notes: "external", version: "v4" }, b);
  // Only the last two traces end with a later version in B. Seeing the task
  // leave and return to B requires review even with proof of the earlier save.
  for (const [order, observations, allowed] of [
    ["success", [], true],
    ["lost then replay", [b2], true],
    ["rejected", [c3], false],
    ["late", [b2, c3], false],
    ["unrelated", [b2, b4], true],
    ["returned", [b2, a3, b4], false],
  ]) {
    let current = detail(task, a);
    let review = propose(
      observe(initialReview, current, true),
      current,
      move.input,
      [a, b, c],
    );
    for (const row of observations) {
      current = row;
      review = observe(review, current, true);
      assert.equal(writeBasis(review, current), undefined, order);
    }
    if (order !== "rejected") {
      current = applyCommit(current, move, { lists: [a, b, c], catalog });
      review = observe(finishSave(review, move, current), current, true);
    }
    const latest = observations.at(-1) ?? b2;
    assert.deepEqual(current, latest, order);
    if (!allowed) {
      assert.equal(review.pending, true, order);
      assert.equal(writeBasis(review, current), undefined, order);
      review = confirm(review, current);
    }
    assert.deepEqual(
      writeBasis(review, current),
      {
        id: "t",
        expected_version: latest.version,
        expected_list_version: latest.active_list.version,
      },
      order,
    );
  }
});

test("a follow-up note save cannot lose the chosen list while metadata is in flight", () => {
  const a = category("A"),
    b = category("B");
  const create = saved(task, {}, "v2", { name: b.name });
  create.task.list_id = b.id;
  const note = saved(create.task, { notes: "new" }, "v3");
  for (const order of ["immediate", "renamed", "deleted", "after note"]) {
    let current = detail(task, a);
    let review = observe(initialReview, current, true);
    for (const receipt of order === "immediate" ? [create] : [create, note]) {
      review = propose(review, current, receipt.input, [a]);
      current = applyCommit(current, receipt, { lists: [a], catalog });
      review = observe(finishSave(review, receipt, current), current, true);
      assert.equal(current.active_list, undefined, order);
      assert.equal(writeBasis(review, current), undefined, order);
    }
    const actual =
      order === "renamed"
        ? { ...b, name: "D", version: "B2" }
        : order === "deleted"
          ? { ...b, deleted: true, version: "B2" }
          : b;
    current = withList(current, [a, actual]);
    review = observe(review, current, true);
    const valid = order === "immediate" || order === "after note";
    assert.deepEqual(
      writeBasis(review, current),
      valid
        ? {
            id: "t",
            expected_version: order === "immediate" ? "v2" : "v3",
            expected_list_version: "B1",
          }
        : undefined,
      order,
    );
  }
});

test("receipt-only source evidence is scoped to one owner, task, language and sufficient name", () => {
  const a = category("A"),
    b = category("B");
  const create = saved(task, {}, "v2", { name: b.name });
  create.input.expected_workspace_id = "w";
  create.input.expected_writer_id = "alpha";
  create.task.list_id = b.id;
  const before = detail(task, a),
    owner = { workspace_id: "w", writer_id: "alpha" };
  const current = applyCommit(before, create, { lists: [a], catalog });
  for (const simple of [true, false]) {
    let review = propose(
      observe(initialReview, before, true),
      before,
      create.input,
      [a],
      "zh-CN",
      simple,
    );
    review = finishSave(review, create, current);
    assert.deepEqual(
      receiptSource(review, current, owner, "zh-CN"),
      simple ? { name: "B" } : undefined,
    );
    for (const identity of [{ writer_id: "beta" }, { workspace_id: "other" }])
      assert.equal(
        receiptSource(review, current, { ...owner, ...identity }, "zh-CN"),
        undefined,
      );
    for (const change of [
      { id: "other" },
      { list_id: "other" },
      { active_list: null },
      { title: "Changed" },
    ])
      assert.equal(
        receiptSource(review, { ...current, ...change }, owner, "zh-CN"),
        undefined,
      );
    assert.equal(receiptSource(review, current, owner, "en"), undefined);
    assert.equal(writeBasis(review, current), undefined);
  }
});
