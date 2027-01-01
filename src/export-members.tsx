import { useLayoutEffect, useRef, useState } from "react";
import { attachmentHints, fileSize } from "./file-info";
import {
  categoryKey,
  categoryLabels,
  rowHints,
  useCategoryLabels,
} from "./category-labels";
import { call, useText, type Task, type WorkspaceMeta } from "./model";

type Member = Pick<
  Task,
  | "id"
  | "version"
  | "title"
  | "list_id"
  | "unassigned"
  | "planned_date"
  | "due"
  | "due_day"
  | "due_minute"
  | "deleted"
  | "state"
  | "attachments"
> & {
  excluded: ("deleted" | "completed")[];
  series_rule: boolean;
};
export type ExportReport = {
  revision: string;
  tasks: number;
  files: number;
  attachments: number;
  host_day?: string;
  members: Member[];
};
type Labels = ReturnType<typeof useCategoryLabels>;
type Options = { include_attachments: boolean; include_series: boolean };
type Difference =
  | "added"
  | "removed"
  | "included"
  | "excluded"
  | "reason"
  | "location"
  | "files"
  | "changed"
  | "state"
  | "rule";
type Row = {
  id: string;
  task: Member;
  description: string;
  location: string;
  code?: string;
  differences: Difference[];
  fileHints?: ReadonlyMap<string, string>;
};
type Comparison = { key: string; options: Options; members: Map<string, Row> };
export type LastReview = { current: Comparison | null };

// All and purely temporal filters have no stale directory choice to check.
// If a notification is late, obtain one matching directory rather than
// labelling the new result with names from an earlier revision.
export class ReviewError extends Error {}

export async function reviewDirectory(
  data: WorkspaceMeta,
  labels: Labels,
  revision: string,
  requiresCurrent: boolean,
) {
  if (revision === data.revision) return labels;
  if (requiresCurrent) throw new ReviewError("workspace changed since preview");
  const snapshot = await call<WorkspaceMeta>("workspace_meta");
  if (
    snapshot.workspace_id !== data.workspace_id ||
    snapshot.writer_id !== data.writer_id
  )
    throw new ReviewError("workspace_changed");
  if (snapshot.revision !== revision)
    throw new ReviewError("workspace changed since preview");
  return categoryLabels(snapshot, labels.lang);
}

// Match the visible fields, including the projected deadline when available.
// Raw times and identifiers are still accessible in the technical disclosure.
function describe(m: Member, labels: Labels): Row {
  const t = (zh: string, en: string) => (labels.lang === "en" ? en : zh);
  const source = m.unassigned ? undefined : labels.listSource(m.list_id);
  const list = m.unassigned ? undefined : labels.lists.get(m.list_id);
  if (!m.unassigned && !list)
    throw new ReviewError("workspace changed since preview");
  const groupId = source?.group_id;
  const group = groupId && labels.groupEvidence(groupId);
  const qualified = source?.qualifiers?.[labels.lang]?.group_id;
  const parts: string[] = [];
  if (group && !qualified) parts.push(t("分组 ", "Group ") + group.label);
  parts.push(list ? t("清单 ", "List ") + list : t("未归属清单", "Unassigned"));
  if (m.planned_date) parts.push(t("计划 ", "Planned ") + m.planned_date);
  if (m.due) {
    const date =
      "date" in m.due
        ? m.due.date
        : m.due_day && m.due_minute
          ? m.due_day + " " + m.due_minute
          : m.due.at.replace("T", " ").replace(/(:00)?Z$/, " UTC");
    parts.push(t("截止 ", "Due ") + date);
  }
  return {
    id: m.id,
    task: m,
    description: parts.join(" · "),
    // A translated inbox name or a new namesake changing the display
    // qualifier is not a move. Only compare the underlying path.
    location: JSON.stringify([
      m.list_id,
      source?.name,
      group && groupId,
      group && group.name,
    ]),
    differences: [],
    fileHints:
      m.attachments.length > 1 ? attachmentHints(m.attachments) : undefined,
  };
}

const caption = (row: Row) => row.task.title + " · " + row.description;
function distinguish(rows: Row[]) {
  const hints = rowHints(rows, (row) => categoryKey(caption(row)));
  for (const row of rows) row.code = hints.get(row.id);
}

function collect(report: ExportReport, labels: Labels, ids?: string[]) {
  const requested = ids && new Set(ids);
  const rows = report.members.map((m) => {
    if (requested && !requested.delete(m.id))
      throw new ReviewError("invalid_selection");
    return describe(m, labels);
  });
  if (requested?.size) throw new ReviewError("invalid_selection");
  return rows;
}

export function memberRows(
  report: ExportReport,
  labels: Labels,
  ids?: string[],
) {
  const rows = collect(report, labels, ids);
  distinguish(rows);
  return rows;
}

function compare(row: Row, old: Row, options: Options, previous: Options) {
  const { task: m, differences: diff } = row,
    before = old.task;
  if (m.excluded.length && !before.excluded.length) diff.push("excluded");
  else if (!m.excluded.length && before.excluded.length) diff.push("included");
  else if (m.excluded.join() !== before.excluded.join()) diff.push("reason");
  else if (m.state !== before.state || m.deleted !== before.deleted)
    diff.push("state");
  if (row.location !== old.location) diff.push("location");
  // The host only reports attachments/rules for included tasks when
  // requested. Missing evidence on either side cannot establish a change.
  if (!m.excluded.length && !before.excluded.length) {
    if (
      options.include_attachments &&
      previous.include_attachments &&
      (m.attachments.length !== before.attachments.length ||
        m.attachments.some((a, i) => {
          const b = before.attachments[i];
          return (
            a.id !== b.id ||
            a.name !== b.name ||
            a.size !== b.size ||
            a.sha256 !== b.sha256
          );
        }))
    )
      diff.push("files");
    if (
      options.include_series &&
      previous.include_series &&
      m.series_rule !== before.series_rule
    )
      diff.push("rule");
  }
  if (
    m.version !== before.version &&
    (!diff.length ||
      m.title !== before.title ||
      m.planned_date !== before.planned_date ||
      JSON.stringify(m.due) !== JSON.stringify(before.due))
  )
    diff.push("changed");
}

export function reviewMembers(
  report: ExportReport,
  labels: Labels,
  key: string,
  options: Options,
  last: Comparison | null,
  ids?: string[],
) {
  const rows = collect(report, labels, ids);
  const members = new Map<string, Row>();
  const changes: Row[] = [];
  let added = 0,
    removed = 0,
    projected = 0;
  for (const row of rows) {
    members.set(row.id, row);
    if (!last) continue;
    const before = last.members.get(row.id);
    if (before) {
      compare(row, before, options, last.options);
      // A changed option can include or exclude an otherwise identical task.
      // Count that decision once, separately from underlying edits.
      if (
        row.task.version === before.task.version &&
        row.location === before.location &&
        row.task.excluded.join() !== before.task.excluded.join()
      )
        projected++;
    } else {
      row.differences.push("added");
      added++;
    }
    if (row.differences.length) changes.push(row);
  }
  // Removed members are only shown in the comparison. Never retain an
  // earlier comparison recursively or expose its members to the writer.
  if (last)
    for (const before of last.members.values()) {
      if (!members.has(before.id)) {
        changes.push({ ...before, differences: ["removed"] });
        removed++;
      }
    }
  distinguish(removed ? rows.concat(changes.slice(-removed)) : rows);
  return {
    rows,
    changes,
    added,
    removed,
    projected,
    changed: changes.length - added - removed - projected,
    optionsChanged: !!last && key !== last.key,
    comparison: { key, options, members },
  };
}
export type Review = ReturnType<typeof reviewMembers>;

export function ExportReview({ review }: { review: Review }) {
  const t = useText();
  const { added, removed, changed, projected, optionsChanged, changes, rows } =
    review;
  const [only, setOnly] = useState<boolean>();
  const details = useRef<HTMLDetailsElement>(null);
  const filtered = only && changes.length > 0;
  const shown = filtered ? changes : rows;
  return (
    <>
      {(optionsChanged || changes.length > 0) && (
        <div className="inline wrap review-changes">
          <span className="meta" role="note">
            {t("与上次预览相比", "Since the last preview")}
            {optionsChanged &&
              t(" · 范围或选项已变化", " · Scope or options changed")}
            {added > 0 &&
              t(" · 新增 " + added + " 项", " · " + added + " added")}
            {removed > 0 &&
              t(" · 移出 " + removed + " 项", " · " + removed + " removed")}
            {projected > 0 &&
              t(
                " · 选项影响 " + projected + " 项",
                " · Inclusion changed for " + projected,
              )}
            {changed > 0 &&
              t(" · 更新 " + changed + " 项", " · " + changed + " updated")}
          </span>
          {changes.length > 0 && (
            <button
              type="button"
              className="link"
              onClick={() => {
                setOnly(!filtered);
                if (details.current) details.current.open = true;
              }}
            >
              {filtered
                ? t("查看全部明细", "Show all details")
                : t("仅查看变化", "Show changes only")}
            </button>
          )}
        </div>
      )}
      {shown.length > 0 && (
        <details
          ref={details}
          className="member-review"
          open={only !== undefined || shown.length <= 5}
        >
          <summary>
            {filtered
              ? t("变化明细", "Changes")
              : t("导出明细", "Export details")}{" "}
            ({shown.length})
          </summary>
          <Members key={filtered ? "changes" : "all"} rows={shown} />
        </details>
      )}
    </>
  );
}

const batch = 12;
export function Members({
  rows,
  remove,
}: {
  rows: Row[];
  remove?: (id: string) => void;
}) {
  const t = useText();
  const [sheet, choose] = useState(0);
  const pages = Math.ceil(rows.length / batch);
  const first = Math.min(sheet, Math.max(pages - 1, 0)) * batch;
  const range = useRef<HTMLSpanElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const next = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (next.current === undefined) return;
    const index = Math.min(next.current, rows.length - 1) - first;
    next.current = undefined;
    if (document.activeElement === document.body)
      list.current?.children[index]?.querySelector("button")?.focus();
  }, [first, rows]);
  function show(page: number) {
    // At the edge the invoking button is disabled. Leave keyboard focus
    // on the position, not the opposite action under a repeating Enter.
    if (page === 0 || page === pages - 1) range.current?.focus();
    choose(page);
  }
  const differences: Record<Difference, string> = {
    added: t("新加入范围", "New to scope"),
    removed: t(
      "已移出范围 · 上次预览",
      "No longer in scope · previous preview",
    ),
    included: t("本次将导出", "Now included"),
    excluded: t("本次排除", "Now excluded"),
    reason: t("排除原因已变化", "Exclusion reason changed"),
    location: t("归属已变化", "Location changed"),
    state: t("状态已变化", "Status changed"),
    files: t("附件已变化", "Attachments changed"),
    rule: t("重复规则已变化", "Recurrence changed"),
    changed: t("内容已更新", "Updated"),
  };
  return (
    <>
      {pages > 1 && (
        <div className="inline wrap review-pages">
          <button
            type="button"
            disabled={!first}
            onClick={() => show(first / batch - 1)}
          >
            {t("上一页", "Previous")}
          </button>
          <span ref={range} tabIndex={-1} aria-live="polite">
            {first + 1}–{Math.min(first + batch, rows.length)} / {rows.length}
          </span>
          <button
            type="button"
            disabled={first + batch >= rows.length}
            onClick={() => show(first / batch + 1)}
          >
            {t("下一页", "Next")}
          </button>
        </div>
      )}
      <ol className="review-members" start={first + 1} ref={list}>
        {rows.slice(first, first + batch).map((row, i) => {
          const { task: m, code, description, differences: diff } = row;
          const removed = diff.includes("removed");
          const target = caption(row) + (code ? " · " + code : "");
          const files = removed ? [] : m.attachments;
          const hints = row.fileHints;
          const reasons = m.excluded.map((k) =>
            k === "deleted" ? t("回收站", "Trash") : t("已完成", "Completed"),
          );
          return (
            <li key={row.id} data-member={row.id}>
              <div className="inline wrap">
                <strong>
                  <bdi>{m.title}</bdi>
                </strong>
                {code && <code>{code}</code>}
                {remove ? (
                  <button
                    type="button"
                    className="link"
                    aria-label={t("移出选择 ", "Deselect ") + target}
                    onKeyDown={(event) => {
                      // Focus follows removal. Holding Enter must not also
                      // activate the next task under the same keystroke.
                      if (event.repeat && event.key === "Enter")
                        event.preventDefault();
                    }}
                    onClick={() => {
                      next.current = first + i;
                      remove(row.id);
                    }}
                  >
                    {t("移出选择", "Deselect")}
                  </button>
                ) : (
                  !removed && (
                    <b className={reasons.length ? "meta" : "included"}>
                      {reasons.length
                        ? [
                            diff.includes("excluded")
                              ? differences.excluded
                              : t("排除", "Excluded"),
                            ...reasons,
                          ].join(" · ")
                        : diff.includes("included")
                          ? differences.included
                          : t("将导出", "Included")}
                    </b>
                  )
                )}
                {diff.map(
                  (kind) =>
                    kind !== "excluded" &&
                    kind !== "included" && (
                      <b key={kind}>{differences[kind]}</b>
                    ),
                )}
              </div>
              <div className="meta">
                <bdi>{description}</bdi>
                {!removed && (
                  <>
                    {m.deleted &&
                      !m.excluded.includes("deleted") &&
                      t(" · 回收站", " · Trash")}
                    {m.state === "completed" &&
                      !m.excluded.includes("completed") &&
                      t(" · 已完成", " · Completed")}
                    {m.series_rule &&
                      t(" · 含重复规则", " · Includes recurrence rule")}
                  </>
                )}
              </div>
              {files.map((a) => (
                <p key={a.id} className="meta">
                  {t("附件", "Attachment")} <bdi>{a.name}</bdi> ·{" "}
                  {fileSize(a.size)}
                  {hints?.has(a.id) && " · " + hints.get(a.id)}
                </p>
              ))}
              <details className="technical meta">
                <summary
                  aria-label={t("技术详情 ", "Technical details ") + target}
                >
                  {t("技术详情", "Technical details")}
                </summary>
                <code>
                  {t("任务", "Task")} ID {m.id}
                </code>
                {m.due && "at" in m.due && (
                  <code>
                    {m.due.at} · {m.due.timezone}
                  </code>
                )}
                {files.map((a) => (
                  <p key={a.id}>
                    <bdi>{a.name}</bdi> · {a.size} B<code>ID {a.id}</code>
                    <code>SHA-256 {a.sha256}</code>
                  </p>
                ))}
              </details>
            </li>
          );
        })}
      </ol>
    </>
  );
}
