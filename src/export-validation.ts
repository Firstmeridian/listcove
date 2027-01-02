import type { useCategoryLabels } from "./category-labels";
import type { ExportReport } from "./export-members";
import type { Query } from "./model";

type Member = ExportReport["members"][number];
type Labels = ReturnType<typeof useCategoryLabels>;
export type ExportOptions = {
  scope: string;
  include_completed: boolean;
  include_deleted: boolean;
  include_attachments: boolean;
  include_series: boolean;
  ids?: string[] | null;
  list_id?: string;
  group_id?: string;
  query?: Query | null;
  automatic_day?: boolean;
};

export class InvalidExportReport extends Error {}
function check(ok: boolean) {
  if (!ok) throw new InvalidExportReport("invalid_export_preview");
}

const text = (value: unknown): value is string =>
  typeof value === "string" && /\P{White_Space}/u.test(value);
const id = (value: unknown) =>
  typeof value === "string" && /^[A-Za-z0-9_.-]{1,180}$/.test(value);
const digest = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const day = (value: unknown) =>
  typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value);

// Check the wire shape, not the host's clock calculation. Date.parse rejects
// valid stored leap seconds and can differ between WebViews.
const instant = (value: unknown) =>
  typeof value === "string" &&
  /^\d{4}-\d\d-\d\d[Tt ]\d\d:\d\d:\d\d(?:\.\d+)?(?:[zZ]|[+−-]\d\d:\d\d)$/.test(
    value,
  );

export function previewRevision(report: ExportReport) {
  check(typeof report?.revision === "string");
  const heads = report.revision.split(",");
  check(
    heads.every((head, i) => digest(head) && (i === 0 || head > heads[i - 1])),
  );
  return report.revision;
}

function checkMember(m: Member, labels: Labels, options: ExportOptions) {
  check(
    id(m?.id) &&
      id(m.list_id) &&
      text(m.title) &&
      digest(m.version) &&
      digest(m.content_digest) &&
      typeof m.deleted === "boolean" &&
      m.unassigned === !labels.lists.has(m.list_id) &&
      ((m.state === "open" && m.completed_at === null) ||
        (m.state === "completed" && instant(m.completed_at))) &&
      (m.planned_date === null || day(m.planned_date)) &&
      Array.isArray(m.attachments) &&
      Array.isArray(m.excluded) &&
      Array.isArray(m.tag_ids),
  );
  const { due, due_day, due_minute } = m;
  if (due !== null) {
    check(!!due && typeof due === "object" && !Array.isArray(due));
    if ("date" in due)
      check(day(due.date) && !("at" in due) && !("timezone" in due));
    else check(instant(due.at) && text(due.timezone));
  }
  if (options.scope === "filter" && due && "at" in due) {
    // Converting the extreme years to another zone may cross year 0/9999.
    check(
      typeof due_day === "string" &&
        /^[+-]?\d{4,5}-\d\d-\d\d$/.test(due_day) &&
        typeof due_minute === "string" &&
        /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(due_minute),
    );
  } else check(due_day === undefined && due_minute === undefined);

  if (options.scope === "list")
    check(!m.unassigned && m.list_id === options.list_id);
  if (options.scope === "group")
    check(!m.unassigned && labels.groupForList(m.list_id) === options.group_id);
  if (m.tag_ids.length) {
    const tags = new Set<string>();
    for (const tag of m.tag_ids) {
      check(labels.tags.has(tag) && !tags.has(tag));
      tags.add(tag);
    }
  }

  const trash = m.deleted && !options.include_deleted;
  const done = m.state === "completed" && !options.include_completed;
  check(
    m.excluded.length === Number(trash) + Number(done) &&
      m.excluded.includes("deleted") === trash &&
      m.excluded.includes("completed") === done,
  );
  const included = !m.excluded.length;
  check(!m.attachments.length || (included && options.include_attachments));
  check(
    m.series_rule === true
      ? included && options.include_series && digest(m.rule_digest)
      : m.series_rule === false && m.rule_digest === null,
  );
  return included;
}

// Rust alone resolves the scope. Check the independent counts, selected IDs
// and file references while building the rows, before publishing any of them.
export function checkedMembers<T>(
  report: ExportReport,
  labels: Labels,
  options: ExportOptions,
  project: (m: Member) => T,
) {
  check(
    Array.isArray(report.members) &&
      report.member_count === report.members.length,
  );
  if (options.automatic_day)
    check(day(report.host_day) && report.host_day === options.query?.today);
  else check(report.host_day === undefined);

  const selected = options.scope === "selected";
  const ids = new Set(selected ? options.ids : null);
  if (selected)
    check(
      ids.size > 0 &&
        ids.size === options.ids?.length &&
        ids.size === report.member_count,
    );
  const files = new Map<string, number>();
  let tasks = 0,
    references = 0;
  const rows: T[] = [];
  for (const m of report.members) {
    if (checkMember(m, labels, options)) tasks++;
    if (selected) check(ids.delete(m.id));
    else {
      check(!ids.has(m.id));
      ids.add(m.id);
    }
    if (m.attachments.length) {
      const associations = new Set<string>();
      for (const file of m.attachments) {
        check(
          id(file?.id) &&
            !associations.has(file.id) &&
            text(file.name) &&
            digest(file.sha256) &&
            Number.isSafeInteger(file.size) &&
            file.size >= 0,
        );
        associations.add(file.id);
        const size = files.get(file.sha256);
        if (size === undefined) files.set(file.sha256, file.size);
        else check(size === file.size);
        references++;
      }
    }
    rows.push(project(m));
  }
  check(
    tasks === report.tasks &&
      references === report.attachments &&
      files.size === report.files,
  );
  return rows;
}
