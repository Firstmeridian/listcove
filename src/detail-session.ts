import type {
  Lang,
  EditorTimes,
  StoredCategory,
  Task,
  WorkspaceMeta,
} from "./model";
import type {
  Basis,
  Detail,
  ExtensionReceipt,
  SaveInput,
  SaveReceipt,
} from "./task-command";

export type Commit = ExtensionReceipt | (SaveReceipt & { times: EditorTimes });
export type EditorSnapshot = WorkspaceMeta & {
  catalog: ReturnType<typeof tagCatalog>;
};
export type Refresh = (
  commit?: Commit | "verify" | { missingAttachment: string },
) => { task: Detail; deletedTags: ReadonlySet<string> } | undefined;

// Index each directory snapshot once for selection, version checks and
// submission. An unknown ID can be a local draft or a pending read.
export function tagCatalog(tags: StoredCategory[]) {
  const available: StoredCategory[] = [],
    deleted = new Set<string>();
  for (const tag of tags) {
    if (tag.deleted) deleted.add(tag.id);
    else available.push(tag);
  }
  return { available, deleted };
}

export function effectiveTags(ids: string[], deleted: ReadonlySet<string>) {
  return deleted.size ? ids.filter((id) => !deleted.has(id)) : ids;
}

function sameTags(
  before: string[],
  now: string[],
  deleted: ReadonlySet<string>,
) {
  if (before.length === now.length && before.every((id, i) => id === now[i]))
    return true;
  if (!deleted.size) return false;
  const a = effectiveTags(before, deleted),
    b = effectiveTags(now, deleted);
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

const editorConflicts = (row: Task) =>
  Object.entries(row.conflicts).filter(
    ([key]) => key !== "recurrence" && !key.startsWith("step."),
  );

// Keep what the user has edited since dispatch, including an invalid or
// unfinished time. These UI values cannot be reconstructed from the wire.
export type Intent = {
  title: string;
  notes: string;
  // Names in the pickers are local input until explicitly confirmed.
  categoryNames: [list: string, tag: string];
  list_id: string;
  tag_ids: string[];
  priority: boolean;
  planned_date: string;
  due: [string, string, string, string];
  reminder: [string, string];
};
export function changedInputs(submitted: Intent, draft: Intent) {
  return new Set(
    (Object.keys(submitted) as (keyof Intent)[]).filter((key) => {
      const before = submitted[key],
        now = draft[key];
      if (before === now) return false;
      // Every composite input is an ordered sequence of strings. Compare
      // in place instead of serializing names, notes and selected tag IDs.
      return (
        !Array.isArray(before) ||
        !Array.isArray(now) ||
        before.length !== now.length ||
        before.some((value, i) => value !== now[i])
      );
    }),
  );
}
export function retryOverlaps(
  keep: Set<keyof Intent>,
  saved: SaveReceipt["task"],
  current: Detail,
  deletedTags: ReadonlySet<string>,
) {
  if (saved.version === current.version) return false;
  if (
    saved.title !== current.title ||
    saved.list_id !== current.list_id ||
    current.deleted ||
    JSON.stringify(editorConflicts(saved)) !==
      JSON.stringify(editorConflicts(current))
  )
    return true;
  for (const key of keep) {
    // A pending name does not select a list or tag. Use the latest real
    // associations, even when a name remains open for editing.
    if (key === "categoryNames") continue;
    if (
      key === "tag_ids"
        ? !sameTags(saved.tag_ids, current.tag_ids, deletedTags)
        : JSON.stringify(saved[key]) !== JSON.stringify(current[key])
    )
      return true;
  }
  return false;
}

export function ordinaryVersion(
  original: Detail,
  current: Detail,
  deletedTags: ReadonlySet<string>,
) {
  if (original.version === current.version) return original.version;
  const unchanged =
    (
      [
        "id",
        "title",
        "notes",
        "list_id",
        "priority",
        "planned_date",
        "deleted",
      ] as const
    ).every((key) => original[key] === current[key]) &&
    JSON.stringify(original.due) === JSON.stringify(current.due) &&
    JSON.stringify(original.reminder) === JSON.stringify(current.reminder) &&
    JSON.stringify(editorConflicts(original)) ===
      JSON.stringify(editorConflicts(current)) &&
    sameTags(original.tag_ids, current.tag_ids, deletedTags);
  return unchanged ? current.version : original.version;
}

function listById(id: string, lists: StoredCategory[]) {
  const list = lists.find((item) => item.id === id);
  return list?.deleted ? null : list;
}

// Metadata can arrive ahead of the task read. In particular, a list created
// with the task is unknown until either read supplies its actual identity.
export function withList(task: Detail, lists: StoredCategory[]): Detail {
  const list = listById(task.list_id, lists);
  if (
    list === undefined ||
    (list === null
      ? task.active_list === null
      : list.version === task.active_list?.version &&
        list.name === task.active_list.name &&
        sameQualifiers(list, task.active_list))
  )
    return task;
  return { ...task, active_list: list, unassigned: list === null || undefined };
}

export function sameQualifiers(
  a: Detail["active_list"],
  b: Detail["active_list"],
) {
  return (["zh-CN", "en"] as const).every(
    (lang) =>
      a?.qualifiers?.[lang]?.label === b?.qualifiers?.[lang]?.label &&
      a?.qualifiers?.[lang]?.group_id === b?.qualifiers?.[lang]?.group_id,
  );
}

export function sameProjection(a: Detail, b: Detail) {
  return (
    a.id === b.id &&
    a.version === b.version &&
    a.generated_through === b.generated_through &&
    a.editor_times.timezone === b.editor_times.timezone &&
    (["due", "reminder"] as const).every((key) => {
      const first = a.editor_times[key],
        second = b.editor_times[key];
      return (
        first?.local === second?.local &&
        first?.zone === second?.zone &&
        first?.ambiguous === second?.ambiguous &&
        first?.offset === second?.offset
      );
    }) &&
    a.active_list?.version === b.active_list?.version &&
    a.active_list?.name === b.active_list?.name &&
    sameQualifiers(a.active_list, b.active_list) &&
    a.unassigned === b.unassigned &&
    a.tag_ids.length === b.tag_ids.length &&
    a.tag_ids.every((id, index) => b.tag_ids[index] === id)
  );
}

// Versions are equality tokens. Only the exact caller's precondition can
// advance. A full read of the result already has better projection evidence.
export function applyCommit(
  current: Detail,
  commit: Commit,
  meta: EditorSnapshot,
): Detail {
  const basis = commit.kind === "extension" ? commit.basis : commit.input;
  if (basis.id !== current.id || basis.expected_version !== current.version)
    return current;
  if (commit.kind === "extension") {
    const next = { ...current, ...commit.patch };
    if (JSON.stringify(next.recurrence) !== JSON.stringify(current.recurrence))
      delete next.generated_through;
    return next;
  }
  const { task, times } = commit;
  const active =
    task.list_id === current.list_id
      ? current.active_list
      : listById(task.list_id, meta.lists);
  return {
    ...task,
    kind: "detail",
    editor_times: times,
    active_list: active,
    unassigned: active === null || undefined,
    tag_ids: effectiveTags(task.tag_ids, meta.catalog.deleted),
  };
}

type Target = {
  id: string;
  title: string;
  list: string;
  name: string | null;
  qualifier?: string;
};
function target(task: Detail, lang: Lang): Target | undefined {
  if (task.active_list === undefined) return;
  return {
    id: task.id,
    title: task.title,
    list: task.list_id,
    name: task.active_list?.name ?? null,
    qualifier: JSON.stringify(task.active_list?.qualifiers?.[lang]),
  };
}
function matches(a: Target, b: Target) {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.list === b.list &&
    a.name === b.name &&
    a.qualifier === b.qualifier
  );
}

type Proposal = {
  key: string;
  // Once the submitted target has been observed, a move back to the
  // pre-save target is another change, even before the receipt arrives.
  from?: Target;
  to: Target;
  creating: boolean;
  // Locally disambiguated draft labels are not evidence of the live name.
  simpleName?: boolean;
};
export type Review = {
  accepted?: Target;
  pending: boolean;
  confirmed: boolean;
  proposal?: Proposal;
  created?: { workspace: string; writer: string; lang: Lang };
};
export const initialReview: Review = { pending: false, confirmed: false };

// Only a deliberate change of title or list can establish a new basis.
// Remember what was actually chosen while a read and its receipt race.
export function propose(
  review: Review,
  task: Detail,
  input: SaveInput,
  lists: StoredCategory[],
  lang: Lang = "zh-CN",
  simpleName = true,
): Review {
  // A second save can start before the newly created list is read back.
  // Its confirmed ID and submitted name are usable as an editing intent,
  // never as the list version required by writeBasis.
  const before = target(task, lang) ?? review.accepted;
  if (
    !before ||
    before.id !== task.id ||
    before.title !== task.title ||
    before.list !== task.list_id ||
    input.id !== task.id ||
    input.expected_version !== task.version
  )
    return review;
  const list = input.task.list_id;
  if (!list && !input.new_list && (!input.task.title || review.pending))
    return review;
  const destination = list ? listById(list, lists) : undefined;
  const name = input.new_list?.name ?? (list ? destination?.name : before.name);
  if (name === undefined || (list && !name)) return review;
  return {
    ...review,
    proposal: {
      key: input.idempotency_key,
      from: before,
      to: {
        ...before,
        title: input.task.title ?? before.title,
        list: list ?? before.list,
        name,
        qualifier: input.new_list
          ? undefined
          : list
            ? JSON.stringify(destination?.qualifiers?.[lang])
            : before.qualifier,
      },
      creating: !!input.new_list,
      simpleName,
    },
  };
}

export function observe(
  review: Review,
  task: Detail,
  obscured: boolean,
  lang: Lang = "zh-CN",
): Review {
  const seen = target(task, lang);
  if (!seen) return review;
  const { accepted, proposal } = review;
  if (!accepted) return { ...initialReview, accepted: seen };
  if (proposal && (!proposal.from || !matches(seen, proposal.from))) {
    const intended = proposal.creating
      ? { ...proposal.to, list: seen.list }
      : proposal.to;
    if (!matches(seen, intended)) review = { ...review, proposal: undefined };
    else if (proposal.from)
      review = {
        ...review,
        proposal: { key: proposal.key, to: seen, creating: false },
      };
  }
  if (review.pending || matches(seen, accepted)) return review;
  const visibleRename =
    !obscured &&
    accepted.name !== null &&
    seen.name !== null &&
    seen.id === accepted.id &&
    seen.title === accepted.title &&
    seen.list === accepted.list;
  return visibleRename
    ? { ...review, accepted: seen }
    : { ...review, pending: true };
}

export function finishSave(
  review: Review,
  receipt: SaveReceipt,
  current: Detail,
  lang: Lang = "zh-CN",
): Review {
  const { proposal } = review;
  if (!proposal || proposal.key !== receipt.input.idempotency_key)
    return review;
  const ended = { ...review, proposal: undefined };
  const to = { ...proposal.to, list: receipt.task.list_id };
  // The receipt proves the submitted identity, not the current projection.
  // Later notes can change the task version without changing that identity.
  // Unknown metadata still blocks writes until the real list is observed.
  if (
    (!proposal.creating && to.list !== proposal.to.list) ||
    receipt.task.id !== to.id ||
    receipt.task.title !== to.title ||
    current.deleted ||
    current.id !== to.id ||
    current.title !== to.title ||
    current.list_id !== to.list
  )
    return ended;
  const seen = target(current, lang);
  if (seen && !matches(seen, to)) return ended;
  const created =
    !seen && proposal.creating && proposal.simpleName
      ? {
          workspace: receipt.input.expected_workspace_id,
          writer: receipt.input.expected_writer_id,
          lang,
        }
      : undefined;
  return { ...initialReview, accepted: to, created };
}

// A receipt can attest the submitted name of this one newly-created list,
// never a live list version or any disambiguation invented by a later read.
export function receiptSource(
  review: Review,
  task: Detail,
  owner: Pick<WorkspaceMeta, "workspace_id" | "writer_id">,
  lang: Lang,
) {
  const { created, accepted } = review;
  if (
    task.active_list !== undefined ||
    !created ||
    review.pending ||
    created.workspace !== owner.workspace_id ||
    created.writer !== owner.writer_id ||
    created.lang !== lang ||
    accepted?.id !== task.id ||
    accepted.title !== task.title ||
    accepted.list !== task.list_id ||
    !accepted.name ||
    accepted.qualifier !== undefined
  )
    return;
  return { name: accepted.name };
}
export function confirm(
  review: Review,
  task: Detail,
  lang: Lang = "zh-CN",
): Review {
  const accepted = target(task, lang);
  return accepted && !task.deleted
    ? { ...initialReview, accepted, confirmed: true }
    : review;
}
export function writeBasis(
  review: Review,
  task: Detail,
  lang: Lang = "zh-CN",
): Basis | undefined {
  const seen = target(task, lang);
  if (
    task.deleted ||
    review.pending ||
    !seen ||
    !review.accepted ||
    !matches(seen, review.accepted)
  )
    return;
  return {
    id: task.id,
    expected_version: task.version,
    expected_list_version: task.active_list?.version ?? null,
  };
}
