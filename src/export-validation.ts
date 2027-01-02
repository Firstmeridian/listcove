import type { useCategoryLabels } from "./category-labels";
import type { ExportReport } from "./export-members";
import { storedName, type Query } from "./model";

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

// Check civil fields without Date.parse: it normalizes impossible dates,
// rejects leap seconds and depends on the WebView. A projected local day
// can cross either boundary of the four-digit years stored by the core.
const monthLengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
function day(value: unknown, projected = false) {
  if (typeof value !== "string" || (!projected && value.length !== 10))
    return false;
  const parts = /^(\d{4}|-0001|\+10000)-(\d\d)-(\d\d)$/.exec(value);
  if (!parts) return false;
  const year = Number(parts[1]),
    month = Number(parts[2]),
    date = Number(parts[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const last = month === 2 && leap ? 29 : monthLengths[month - 1];
  return !!last && date > 0 && date <= last;
}

// Match the core's chrono RFC 3339 input, including :60, lowercase t/z,
// a space separator, fractional seconds and offsets up to ±23:59.
function instant(value: unknown) {
  if (typeof value !== "string") return false;
  const parts =
    /^(.{10})[Tt ](?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60)(?:\.\d+)?(?:[zZ]|[+−-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      value,
    );
  return !!parts && day(parts[1]);
}

// UTF-8 takes at most three bytes per UTF-16 code unit. Short strings
// require no encoding or temporary buffer.
const utf8 = new TextEncoder();
function fits(value: string, bytes: number) {
  return (
    value.length <= bytes &&
    (value.length * 3 <= bytes || utf8.encode(value).length <= bytes)
  );
}
function title(value: unknown) {
  if (typeof value !== "string") return false;
  const trimmed = storedName(value);
  return !!trimmed && fits(trimmed, 2048) && !/\p{Cs}/u.test(trimmed);
}

// transfer::clean_name and exchange's per-file and distinct byte limits.
const maxFileBytes = 16 * 1024 * 1024;
const maxTotalBytes = 80 * 1024 * 1024;
function fileName(value: unknown) {
  return (
    text(value) &&
    value !== "." &&
    value !== ".." &&
    !/[/:\\\p{Cc}\p{Cs}]/u.test(value) &&
    fits(value, 255)
  );
}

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
      title(m.title) &&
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
    check(
      day(due_day, true) &&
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
    bytes = 0,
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
            fileName(file.name) &&
            digest(file.sha256) &&
            Number.isSafeInteger(file.size) &&
            file.size >= 0 &&
            file.size <= maxFileBytes,
        );
        associations.add(file.id);
        const size = files.get(file.sha256);
        if (size === undefined) {
          bytes += file.size;
          check(bytes <= maxTotalBytes);
          files.set(file.sha256, file.size);
        } else check(size === file.size);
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
