import { test } from "node:test";
import assert from "node:assert/strict";
import {
  editTask,
  getTask,
  saveTask,
  readResult,
  saveResult,
  extensionResult,
} from "../../src/task-command.ts";
import {
  applyCommit,
  changedInputs,
  effectiveTags,
  tagCatalog,
  retryOverlaps,
  sameProjection,
  withList,
} from "../../src/detail-session.ts";

const list = { id: "L", name: "List", version: "L1" };
const owner = { expected_workspace_id: "w", expected_writer_id: "a" };
const read = { ...owner, id: "t", timezone: "UTC" };
const input = {
  ...owner,
  id: "t",
  expected_version: "v1",
  task: { notes: "B" },
  new_tags: [],
  idempotency_key: "k",
};
const basis = {
  ...owner,
  id: "t",
  expected_version: "v1",
  expected_list_version: "L1",
};
const raw = {
  id: "t",
  title: "Task",
  notes: "A",
  list_id: "L",
  tag_ids: ["active"],
  state: "open",
  completed_at: null,
  priority: "normal",
  planned_date: null,
  due: null,
  reminder: null,
  conflicts: {},
  steps: [],
  attachments: [],
  deleted: false,
  created_at: "2026-12-19T05:00:00Z",
  updated_at: "2026-12-19T05:00:00Z",
  version: "v1",
};
const times = { timezone: "UTC" };
const row = { ...raw, active_list: list, editor_times: times };
const detail = readResult(read, row);
const meta = {
  lists: [list],
  catalog: { deleted: new Set(["removed"]) },
  tags: [
    { id: "active", deleted: false },
    { id: "removed", deleted: true },
  ],
};

test("the editor rejects incomplete inputs before invoking the bridge", async () => {
  await assert.rejects(getTask({ ...owner, id: "t" }), /invalid_task_query/);
  for (const key of Object.keys(owner)) {
    await assert.rejects(getTask({ ...read, [key]: "" }), /invalid_task_query/);
    await assert.rejects(
      saveTask({ ...input, [key]: undefined }),
      /invalid_task_request/,
    );
  }
  for (const invalid of [
    { ...input, idempotency_key: undefined },
    { ...input, expected_version: null },
    { ...input, id: undefined },
  ])
    await assert.rejects(saveTask(invalid), /invalid_task_request/);
  for (const key of Object.keys(basis))
    await assert.rejects(
      editTask(
        "add_step",
        { ...basis, [key]: undefined },
        { title: "x" },
        "ticket",
      ),
      /invalid_task_basis/,
    );
});

test("a raw or mismatched response cannot open the editor or advance its basis", () => {
  assert.equal(detail.kind, "detail");
  const orphan = readResult(read, {
    ...row,
    active_list: null,
    unassigned: true,
  });
  assert.equal(orphan.active_list, null);
  for (const invalid of [
    raw,
    { ...row, active_list: null },
    { ...row, unassigned: true },
    { ...row, active_list: { ...list, id: "X" } },
    { ...row, active_list: { ...list, version: "" } },
    { ...row, active_list: { ...list, observed_at: false } },
    {
      ...row,
      active_list: {
        ...list,
        qualifiers: { en: { label: {}, group_id: "g" } },
      },
    },
    {
      ...row,
      active_list: {
        ...list,
        qualifiers: { en: { label: "Work / List", group_id: false } },
      },
    },
    { ...row, editor_times: { timezone: "GMT" } },
    { ...row, reminder: { at: "now", timezone: "UTC" } },
  ])
    assert.throws(() => readResult(read, invalid), /invalid_task_detail/);
  const saved = { ...row, notes: input.task.notes };
  assert.equal(saveResult(input, saved).kind, "saved");
  assert.throws(() => saveResult(input, row), /invalid_save_receipt/);
  for (const key of Object.keys(raw)) {
    const copy = { ...saved };
    delete copy[key];
    assert.throws(() => readResult(read, copy), /invalid_task_detail/, key);
    assert.throws(() => saveResult(input, copy), /invalid_save_receipt/, key);
  }
  for (const invalid of [
    { ...saved, id: "wrong" },
    { ...saved, attachments: [{}] },
    { ...saved, steps: [false] },
    { ...saved, conflicts: { title: 3 } },
  ]) {
    assert.throws(() => readResult(read, invalid));
    assert.throws(() => saveResult(input, invalid));
    assert.throws(() => extensionResult(basis, invalid));
  }
});

test("a complete save receipt must match the fields that were submitted", () => {
  const task = {
    title: "Submitted",
    list_id: "L2",
    priority: "important",
    planned_date: "2027-01-01",
    due: { date: "2027-01-03" },
    reminder: { at: "2027-01-02T16:00:00.000Z", timezone: "UTC" },
    notes: "submitted notes",
  };
  const request = { ...input, task };
  const delta = { ...input, task: { add_tags: ["new"], remove_tags: ["old"] } };
  const linked = { ...row, tag_ids: ["new", "other"] };
  assert.equal(saveResult(delta, linked).kind, "saved");
  for (const tag_ids of [["old", "new"], ["other"], ["new", "new"]]) {
    assert.throws(
      () => saveResult(delta, { ...row, tag_ids }),
      /invalid_save_receipt/,
    );
  }
  const create = {
    ...delta,
    id: undefined,
    task: { title: row.title, add_tags: ["new"] },
  };
  assert.throws(() => saveResult(create, linked), /invalid_save_receipt/);
  const withDraft = { ...create, new_tags: [{ name: "Draft" }] };
  assert.equal(saveResult(withDraft, linked).kind, "saved");
  assert.throws(
    () => saveResult(withDraft, { ...linked, tag_ids: ["new"] }),
    /invalid_save_receipt/,
  );
  const adding = {
    ...input,
    task: {},
    new_list: { name: "new" },
    new_tags: [{ name: "added" }],
  };
  const made = {
    ...row,
    list_id: "new-id",
    tag_ids: [...row.tag_ids, "added"],
  };
  assert.equal(saveResult(adding, made, row).kind, "saved");
  for (const fields of [
    { list_id: row.list_id },
    { list_id: "inbox" },
    { tag_ids: row.tag_ids },
  ])
    assert.throws(
      () => saveResult(adding, { ...made, ...fields }, row),
      /invalid_save_receipt/,
    );
  const accepted = { ...row, ...task };
  assert.equal(saveResult(request, accepted).kind, "saved");
  for (const key of Object.keys(task))
    assert.throws(
      () => saveResult(request, { ...accepted, [key]: row[key] }),
      /invalid_save_receipt/,
      key,
    );
  for (const fields of [
    { deleted: true },
    { reminder: { ...task.reminder, timezone: "Asia/Hong_Kong" } },
    { due: task.reminder },
  ])
    assert.throws(
      () => saveResult(request, { ...accepted, ...fields }),
      /invalid_save_receipt/,
    );
});

test("only confirmed deletions can remove a tag from either side of an edit", () => {
  const initial = ["pending", "removed", "active"];
  const selected = ["draft", "removed", "pending"];
  const { available, deleted } = tagCatalog(meta.tags);
  assert.deepEqual(
    available.map((t) => t.id),
    ["active"],
  );
  assert.deepEqual(effectiveTags(initial, deleted), ["pending", "active"]);
  assert.deepEqual(effectiveTags(selected, deleted), ["draft", "pending"]);
  assert.deepEqual(effectiveTags(initial, tagCatalog([]).deleted), [
    "pending",
    "removed",
    "active",
  ]);
  assert.deepEqual(selected, ["draft", "removed", "pending"]);

  // Projecting a series of selections from one catalog must not rescan
  // all tag records once per selected ID or once per edit.
  for (const size of [8, 128, 1024]) {
    let reads = 0;
    const rows = Array.from({ length: size }, (_, i) => ({
      id: String(i),
      get deleted() {
        reads++;
        return i % 2 === 0;
      },
    }));
    const catalog = tagCatalog(rows);
    const ids = rows.map((t) => t.id);
    for (const n of [1, size / 2, size])
      assert.deepEqual(
        effectiveTags(ids.slice(0, n), catalog.deleted),
        ids.slice(0, n).filter((_, i) => i % 2 !== 0),
      );
    assert.equal(reads, size);
  }
});

test("a clock projection carries the read zone even for equal local minutes", () => {
  const clock = {
    local: "2026-12-19T12:00",
    offset: "+00:00",
    ambiguous: false,
  };
  const timed = {
    ...row,
    reminder: { at: "2026-12-19T12:00:11Z", timezone: "UTC" },
    editor_times: { ...times, reminder: clock },
  };
  const current = readResult(read, timed);
  const other = structuredClone(current);
  other.editor_times.reminder.zone = "Europe/London";
  assert.equal(current.editor_times.reminder.zone, "UTC");
  assert.equal(sameProjection(current, other), false);
  for (const invalid of [
    { ...timed, editor_times: times },
    { ...timed, reminder: null },
    {
      ...timed,
      due: { date: "2026-12-19" },
      editor_times: { ...timed.editor_times, due: clock },
    },
    {
      ...timed,
      editor_times: { ...times, reminder: { ...clock, offset: null } },
    },
  ])
    assert.throws(() => readResult(read, invalid), /invalid_task_detail/);
});

test("only post-dispatch edits survive retry and concurrent edits are never silently overwritten", () => {
  const sent = {
    title: raw.title,
    notes: "B",
    categoryNames: ["", ""],
    list_id: list.id,
    tag_ids: raw.tag_ids,
    priority: false,
    planned_date: "",
    due: ["date", "", "", ""],
    reminder: ["", ""],
  };
  const saved = { ...raw, notes: "B", version: "v2" };
  assert.equal(changedInputs(sent, structuredClone(sent)).size, 0);
  for (const [key, value, remote] of [
    ["title", "C", "external"],
    ["notes", "C", "A"],
    ["list_id", "new-list", "other-list"],
    ["tag_ids", ["draft-tag"], []],
    ["priority", true, "important"],
    ["planned_date", "2026-12-19", "2026-12-20"],
    ["due", ["time", "", "2026-12-19T15:00", "UTC"], { date: "2026-12-20" }],
    [
      "reminder",
      ["2026-12-19T14:00", "UTC"],
      { at: "2026-12-20T10:00:00Z", timezone: "UTC" },
    ],
  ]) {
    const keep = changedInputs(sent, { ...sent, [key]: value });
    assert.deepEqual([...keep], [key]);
    const next = {
      ...detail,
      ...saved,
      version: "v3",
      steps: [{ id: "s", title: "S", completed: false }],
    };
    assert.equal(retryOverlaps(keep, saved, next, new Set()), false, key);
    assert.equal(
      retryOverlaps(keep, saved, { ...next, [key]: remote }, new Set()),
      true,
      key,
    );
    // A concurrent change to another field can be shown intact before Save.
    const other =
      key === "notes" ? { planned_date: "2026-12-20" } : { notes: "A" };
    assert.equal(
      retryOverlaps(keep, saved, { ...next, ...other }, new Set()),
      false,
      key,
    );
    assert.equal(
      retryOverlaps(keep, saved, { ...next, list_id: "moved" }, new Set()),
      true,
      key,
    );
  }
});

test("unconfirmed names survive replay without overriding observed category membership", () => {
  const saved = { ...raw, notes: "B", version: "v2" };
  const current = {
    ...detail,
    ...saved,
    version: "v3",
    tag_ids: ["another-tag"],
    notes: "newer",
  };
  const before = { categoryNames: ["", ""] };
  const filled = { categoryNames: ["list", "tag"] };
  assert.equal(changedInputs(filled, structuredClone(filled)).size, 0);
  assert.deepEqual(
    [...changedInputs(filled, { categoryNames: ["tag", "list"] })],
    ["categoryNames"],
  );
  for (const categoryNames of [
    ["list", ""],
    ["", "tag"],
    ["list", "tag"],
  ]) {
    const keep = changedInputs(before, { categoryNames });
    assert.deepEqual([...keep], ["categoryNames"]);
    assert.equal(retryOverlaps(keep, saved, current, new Set()), false);
    assert.equal(
      retryOverlaps(keep, saved, { ...current, title: "elsewhere" }, new Set()),
      true,
    );
  }
});

test("equal task versions can have different list, tag and time projections", () => {
  assert.ok(sameProjection(detail, structuredClone(detail)));
  for (const patch of [
    { active_list: { ...list, version: "L2" } },
    { active_list: { ...list, name: "D" } },
    {
      active_list: {
        ...list,
        qualifiers: { en: { label: "Work / List", group_id: "g" } },
      },
    },
    { unassigned: true, active_list: null },
    { tag_ids: [] },
    { editor_times: { timezone: "Asia/Tokyo" } },
  ])
    assert.ok(!sameProjection(detail, { ...detail, ...patch }));
  assert.equal(withList(detail, [{ ...list, group_id: "moved" }]), detail);
  const sameLabel = (group_id) => ({
    ...list,
    qualifiers: { en: { label: "Work / List", group_id } },
  });
  const qualified = withList(detail, [sameLabel("g")]);
  assert.equal(withList(qualified, [sameLabel("g")]), qualified);
  assert.ok(
    !sameProjection(qualified, withList(qualified, [sameLabel("other")])),
  );
  const deleted = withList(detail, [{ ...list, deleted: true }]);
  assert.equal(deleted.unassigned, true);
  const receipt = saveResult(input, {
    ...raw,
    notes: "B",
    version: "v2",
    tag_ids: ["active", "removed"],
  });
  assert.equal(receipt.kind, "saved");
  const result = applyCommit(deleted, { ...receipt, times }, meta);
  assert.deepEqual(result.tag_ids, ["active"]);
  assert.equal(result.unassigned, true);
  assert.equal(result.active_list, null);
  const created = saveResult(
    { ...input, new_list: { name: "New" } },
    { ...receipt.task, list_id: "N" },
  );
  const pending = applyCommit(deleted, { ...created, times }, meta);
  assert.equal(pending.unassigned, undefined);
  assert.equal(pending.active_list, undefined);
  assert.equal(
    withList(pending, [{ id: "N", name: "New", version: "n1" }]).active_list.id,
    "N",
  );
});

test("extension receipts advance only extension fields and never regress an observation", () => {
  const step = { id: "s", title: "check", completed: false };
  const change = extensionResult(basis, {
    ...raw,
    steps: [step],
    title: "ignored",
    tag_ids: ["removed"],
    version: "v2",
  });
  assert.equal(change.kind, "extension");
  assert.deepEqual(applyCommit(detail, change, meta), {
    ...detail,
    recurrence: undefined,
    version: "v2",
    steps: [step],
  });
  const advanced = { ...detail, version: "v3" };
  assert.equal(applyCommit(advanced, change, meta), advanced);
  const replay = saveResult(input, { ...raw, notes: "B", version: "v2" });
  assert.equal(applyCommit(advanced, { ...replay, times }, meta), advanced);
});

test("an editor cannot drop evidence for an edited tag or for the original list", async () => {
  const lists = { lang: "en", items: { L: { name: "List" } } };
  for (const invalid of [
    input,
    { ...input, expected_lists: { lang: "en", items: {} } },
    { ...input, expected_lists: lists, task: { list_id: "unobserved" } },
    { ...input, expected_lists: lists, task: { remove_tags: ["active"] } },
    {
      ...input,
      expected_lists: lists,
      task: { add_tags: ["new"] },
      expected_tags: { new: { name: "New" } },
    },
    {
      ...input,
      expected_lists: lists,
      task: { remove_tags: ["active"] },
      expected_tags: { unrelated: { name: "X", label: "X" } },
    },
  ])
    await assert.rejects(saveTask(invalid), /invalid_task_request/);
});
