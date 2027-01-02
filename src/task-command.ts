import type { CategoryEvidence } from "./category-labels";
import type { scopeOwner } from "./filter-scope";
import { invoke } from "@tauri-apps/api/core";
import type {
  Category,
  CivilTime,
  EditorTimes,
  Lang,
  ListQualifier,
  Query,
  StoredCategory,
  Task,
} from "./model";

// Only a read can attest the current list, visible tags and local times.
// A newly created list can still be unknown while its metadata is in flight.
export type ActiveList = Pick<
  StoredCategory,
  "id" | "name" | "version" | "qualifiers"
> & { observed_at?: string };
export type Detail = Task & {
  kind: "detail";
  generated_through?: string | null;
  editor_times: EditorTimes;
  active_list: ActiveList | null | undefined;
};
type RawTask = Omit<
  Task,
  "unassigned" | "editor_times" | "due_day" | "due_minute"
>;
type Owner = ReturnType<typeof scopeOwner>;
type ReadInput = { id: string; timezone: string; expected_query?: Query };
export type Fields = Partial<
  Pick<
    Task,
    | "title"
    | "notes"
    | "priority"
    | "planned_date"
    | "due"
    | "reminder"
    | "list_id"
  >
> & { add_tags?: string[]; remove_tags?: string[] };
export type SaveBody = {
  new_list?: Pick<Category, "name">;
  new_tags: Pick<Category, "name">[];
} & (
  | { id: string; expected_version: string; task: Fields }
  | { id?: never; expected_version?: never; task: Fields & { title: string } }
);
export type SaveInput = SaveBody &
  Owner & {
    idempotency_key: string;
    expected_lists?: {
      lang: Lang;
      items: Record<string, { name: string; qualifier?: ListQualifier } | null>;
    };
    expected_tags?: Record<string, CategoryEvidence>;
  };
export type SaveReceipt = { kind: "saved"; input: SaveInput; task: RawTask };
export type Basis = {
  id: string;
  expected_version: string;
  expected_list_version: string | null;
};
export type Edits = {
  add_step: { title: string };
  set_step: { step_id: string; completed: boolean };
  remove_step: { step_id: string };
  resolve_step: { step_id: string; candidate: unknown };
  add_attachment: { path: string };
  remove_attachment: { attachment_id: string };
  set_recurrence: NonNullable<Task["recurrence"]>;
};
export type ExtensionReceipt = {
  kind: "extension";
  basis: Basis;
  patch: Pick<
    Task,
    | "version"
    | "steps"
    | "attachments"
    | "recurrence"
    | "conflicts"
    | "updated_at"
  >;
};

const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const instant = (v: unknown) => object(v) && text(v.at) && text(v.timezone);
const clock = (v: unknown): v is CivilTime =>
  object(v) &&
  text(v.local) &&
  text(v.offset) &&
  typeof v.ambiguous === "boolean";
function qualifiers(value: unknown) {
  return (
    value === undefined ||
    (object(value) &&
      Object.values(value).every(
        (entry) =>
          object(entry) &&
          text(entry.label) &&
          (entry.group_id == null || text(entry.group_id)),
      ))
  );
}

// Validate the wire shape used by the editor. Rust owns domain validation.
function extensions(v: Record<string, unknown>) {
  const rule = v.recurrence;
  return (
    text(v.version) &&
    text(v.updated_at) &&
    object(v.conflicts) &&
    Object.values(v.conflicts).every(Array.isArray) &&
    Array.isArray(v.steps) &&
    v.steps.every(
      (s) =>
        object(s) &&
        text(s.id) &&
        text(s.title) &&
        typeof s.completed === "boolean",
    ) &&
    Array.isArray(v.attachments) &&
    v.attachments.every(
      (a) =>
        object(a) &&
        text(a.id) &&
        text(a.name) &&
        text(a.sha256) &&
        Number.isSafeInteger(a.size),
    ) &&
    (rule == null ||
      (object(rule) &&
        text(rule.frequency) &&
        text(rule.start) &&
        text(rule.timezone) &&
        Number.isInteger(rule.interval) &&
        (rule.until == null || text(rule.until))))
  );
}
export function taskRow(v: unknown): v is RawTask & Record<string, unknown> {
  return (
    object(v) &&
    text(v.id) &&
    text(v.list_id) &&
    text(v.title) &&
    typeof v.notes === "string" &&
    typeof v.deleted === "boolean" &&
    text(v.created_at) &&
    (v.priority === "normal" || v.priority === "important") &&
    ((v.state === "open" && v.completed_at === null) ||
      (v.state === "completed" && text(v.completed_at))) &&
    (v.planned_date === null || text(v.planned_date)) &&
    (v.reminder === null || instant(v.reminder)) &&
    (v.due === null || instant(v.due) || (object(v.due) && text(v.due.date))) &&
    Array.isArray(v.tag_ids) &&
    v.tag_ids.every(text) &&
    extensions(v)
  );
}
export function readResult(input: ReadInput, value: unknown): Detail {
  if (object(value) && taskRow(value) && value.id === input.id) {
    const { active_list: list, unassigned, editor_times: times } = value;
    if (
      object(times) &&
      text(times.timezone) &&
      times.timezone === input.timezone &&
      (times.due === undefined || clock(times.due)) &&
      (times.reminder === undefined || clock(times.reminder)) &&
      !!(value.due && "at" in value.due) === (times.due !== undefined) &&
      !!value.reminder === (times.reminder !== undefined) &&
      (list === null
        ? unassigned === true
        : object(list) &&
          list.id === value.list_id &&
          text(list.name) &&
          text(list.version) &&
          (list.observed_at === undefined || text(list.observed_at)) &&
          qualifiers(list.qualifiers) &&
          unassigned === undefined)
    )
      return {
        ...value,
        kind: "detail",
        active_list: list as ActiveList | null,
        editor_times: {
          timezone: input.timezone,
          due: times.due && { ...times.due, zone: input.timezone },
          reminder: times.reminder && {
            ...times.reminder,
            zone: input.timezone,
          },
        },
      };
  }
  throw Error("invalid_task_detail");
}
function sameTime(expected: unknown, saved: Task["due"]) {
  if (!saved || !object(expected)) return saved === expected;
  return "date" in saved
    ? saved.date === expected.date
    : saved.at === expected.at && saved.timezone === expected.timezone;
}
function sameRule(expected: unknown, saved: Task["recurrence"]) {
  if (!saved || !object(expected)) return !saved && expected === null;
  return (
    saved.frequency === expected.frequency &&
    saved.start === expected.start &&
    saved.timezone === expected.timezone &&
    saved.interval === (expected.interval ?? 1) &&
    (saved.until ?? null) === (expected.until ?? null)
  );
}

// Compare against the actual selected event, not its formatted preview or a
// later read. Tag restoration replaces an unordered set, not a sequence.
export function restoredField(
  row: RawTask,
  field: string | undefined,
  expected: unknown,
) {
  if (row.deleted) return false;
  switch (field) {
    case "title":
    case "list_id":
    case "notes":
    case "priority":
    case "planned_date":
      return row[field] === expected;
    case "due":
    case "reminder":
      return sameTime(expected, row[field]);
    case "recurrence":
      return sameRule(expected, row.recurrence);
    case "decision":
      return (
        object(expected) &&
        row.state === expected.state &&
        row.completed_at === expected.completed_at
      );
    case "tag_ids": {
      if (!Array.isArray(expected)) return false;
      const tags = new Set(expected);
      return (
        row.tag_ids.length === tags.size &&
        row.tag_ids.every((id) => tags.delete(id))
      );
    }
    default:
      return false;
  }
}

type Previous = Pick<Task, "list_id" | "tag_ids">;
export function saveResult(
  input: SaveInput,
  value: unknown,
  previous?: Previous,
): SaveReceipt {
  if (
    !taskRow(value) ||
    value.deleted ||
    (input.id && value.id !== input.id) ||
    (input.new_list &&
      (value.list_id === "inbox" ||
        value.list_id === previous?.list_id ||
        Object.hasOwn(input.expected_lists?.items ?? {}, value.list_id))) ||
    (["list_id", "title", "notes", "priority", "planned_date"] as const).some(
      (field) =>
        input.task[field] !== undefined && input.task[field] !== value[field],
    ) ||
    (["due", "reminder"] as const).some(
      (field) =>
        input.task[field] !== undefined &&
        !sameTime(input.task[field], value[field]),
    )
  )
    throw Error("invalid_save_receipt");
  // Only submitted links are known for edits. Unrelated links may have
  // changed. A new task has no other source of associations.
  const added = input.task.add_tags ?? [];
  const tags = new Set(value.tag_ids);
  const requested = added.length + input.new_tags.length;
  if (
    tags.size !== value.tag_ids.length ||
    tags.size < requested ||
    (!input.id && tags.size !== requested) ||
    added.some((id) => !tags.has(id)) ||
    input.task.remove_tags?.some((id) => tags.has(id))
  )
    throw Error("invalid_save_receipt");
  if (previous && input.new_tags.length) {
    const known = new Set(previous.tag_ids);
    for (const id of added) known.add(id);
    let fresh = 0;
    for (const id of tags) if (!known.has(id)) fresh++;
    if (fresh < input.new_tags.length) throw Error("invalid_save_receipt");
  }
  return { kind: "saved", input, task: value };
}
export function extensionResult(
  basis: Basis,
  value: unknown,
): ExtensionReceipt {
  if (!object(value) || value.id !== basis.id || !extensions(value))
    throw Error("invalid_extension_receipt");
  const { version, steps, attachments, recurrence, conflicts, updated_at } =
    value as ExtensionReceipt["patch"];
  return {
    kind: "extension",
    basis,
    patch: { version, steps, attachments, recurrence, conflicts, updated_at },
  };
}

const bound = (input: Owner) =>
  text(input.expected_workspace_id) && text(input.expected_writer_id);

// A post-retirement fact check needs no editor clock or view membership.
export async function readTaskState(input: Owner & { id: string }) {
  if (!bound(input) || !text(input.id)) throw Error("invalid_task_query");
  const row = await invoke("dispatch", { op: "get_task", input });
  if (!taskRow(row) || row.id !== input.id) throw Error("invalid_task_receipt");
  return row;
}

export async function getTask(input: ReadInput & Owner) {
  if (!bound(input) || !text(input.id) || !text(input.timezone))
    throw Error("invalid_task_query");
  return readResult(
    input,
    await invoke("dispatch", {
      op: "get_task",
      input: { ...input, include_list: true, include_list_revision: true },
    }),
  );
}
function saveTargets(input: SaveInput) {
  const { expected_lists: lists, expected_tags: tags, task } = input;
  if (input.id || !input.new_list) {
    if (
      !lists ||
      !object(lists.items) ||
      !Object.keys(lists.items).length ||
      (!input.id && !text(task.list_id)) ||
      (task.list_id !== undefined && !text(lists.items[task.list_id]?.name))
    )
      return false;
  }
  const delta = [...(task.add_tags ?? []), ...(task.remove_tags ?? [])];
  return (
    delta.length === Object.keys(tags ?? {}).length &&
    delta.every((id) => text(tags?.[id]?.name) && text(tags?.[id]?.label))
  );
}
export async function saveTask(input: SaveInput, previous?: Previous) {
  if (
    !bound(input) ||
    !text(input.idempotency_key) ||
    !object(input.task) ||
    !saveTargets(input) ||
    (input.id === undefined
      ? !text(input.task.title) || input.expected_version !== undefined
      : !text(input.id) || !text(input.expected_version))
  )
    throw Error("invalid_task_request");
  return saveResult(
    input,
    await invoke("dispatch", { op: "save_task", input }),
    previous,
  );
}
export async function editTask<K extends keyof Edits>(
  op: K,
  basis: Basis & Owner,
  change: Edits[K],
  ticket: string,
) {
  if (
    !text(ticket) ||
    !bound(basis) ||
    !text(basis.id) ||
    !text(basis.expected_version) ||
    !(basis.expected_list_version === null || text(basis.expected_list_version))
  )
    throw Error("invalid_task_basis");
  const receipt = extensionResult(
    basis,
    await invoke("dispatch", { op, input: { ...change, ...basis }, ticket }),
  );
  if (op === "set_recurrence" && !sameRule(change, receipt.patch.recurrence))
    throw Error("invalid_extension_receipt");
  return receipt;
}
