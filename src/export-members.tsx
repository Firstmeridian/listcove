import { useLayoutEffect, useRef, useState } from "react";
import { attachmentHints, fileSize } from "./file-info";
import { checkedMembers, type ExportOptions } from "./export-validation";
import {
  categoryKey,
  categoryLabels,
  listLabel,
  rowHints,
  useCategoryLabels,
} from "./category-labels";
import {
  call,
  useText,
  type Lang,
  type Task,
  type WorkspaceMeta,
} from "./model";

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
  | "completed_at"
  | "tag_ids"
  | "attachments"
> & {
  excluded: ("deleted" | "completed")[];
  series_rule: boolean;
  content_digest: string;
  rule_digest: string | null;
};
export type ExportReport = {
  revision: string;
  member_count: number;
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
  | "tags"
  | "tagNames"
  | "files"
  | "changed"
  | "state"
  | "completionTime"
  | "rule";
type Row = {
  id: string;
  task: Member;
  description: string;
  location: ReturnType<typeof locationOf>;
  code?: string;
  differences: Difference[];
  fileHints?: ReadonlyMap<string, string>;
};
type Comparison = {
  key: string;
  options: Options;
  members: Map<string, Row>;
  tagNames: Map<string, string>;
};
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

// Keep the names and both presentations once per referenced list. A previous
// member can leave the scope just as the language or directory changes.
function locationOf(m: Member, labels: Labels) {
  const source = m.unassigned ? undefined : labels.listSource(m.list_id);
  if (!m.unassigned && !source)
    throw new ReviewError("workspace changed since preview");
  const groupId = source?.group_id;
  const group = groupId && labels.groupEvidence(groupId);
  const display = (lang: Lang) => {
    const en = lang === "en";
    if (!source) return en ? "Unassigned" : "未归属清单";
    const list = (en ? "List " : "清单 ") + listLabel(source, lang);
    if (!group || !groupId || source.qualifiers?.[lang]?.group_id) return list;
    return (
      (en ? "Group " : "分组 ") +
      labels.groupLabel(groupId, lang) +
      " · " +
      list
    );
  };
  return {
    // A translated inbox or a new namesake changing the qualifier isn't a move.
    key: JSON.stringify([
      m.list_id,
      source?.name,
      groupId,
      group && group.name,
    ]),
    "zh-CN": display("zh-CN"),
    en: display("en"),
  };
}

function describe(m: Member, location: Row["location"], lang: Lang) {
  const t = (zh: string, en: string) => (lang === "en" ? en : zh);
  const parts = [location[lang]];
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
  return parts.join(" · ");
}

const caption = (row: Row) => row.task.title + " · " + row.description;
export function distinguish(rows: Row[]) {
  const hints = rowHints(rows, (row) => categoryKey(caption(row)));
  for (const row of rows) row.code = hints.get(row.id);
}

function collect(report: ExportReport, labels: Labels, options: ExportOptions) {
  const locations = new Map<string, Row["location"]>();
  return checkedMembers<Row>(report, labels, options, (m) => {
    let location = locations.get(m.list_id);
    if (!location) {
      location = locationOf(m, labels);
      locations.set(m.list_id, location);
    }
    return {
      id: m.id,
      task: m,
      description: describe(m, location, labels.lang),
      location,
      differences: [],
      fileHints:
        m.attachments.length > 1 ? attachmentHints(m.attachments) : undefined,
    };
  });
}

export function memberRows(
  report: ExportReport,
  labels: Labels,
  options: ExportOptions,
) {
  const rows = collect(report, labels, options);
  distinguish(rows);
  return rows;
}

function compare(
  row: Row,
  old: Row,
  options: Options,
  tagNames: Map<string, string>,
  last: Comparison,
) {
  const { task: m, differences: diff } = row,
    before = old.task,
    previous = last.options;
  if (m.excluded.length && !before.excluded.length) diff.push("excluded");
  else if (!m.excluded.length && before.excluded.length) diff.push("included");
  else if (m.excluded.join() !== before.excluded.join()) diff.push("reason");
  // Exclusion already explains a matching state transition. A different
  // state change or a new completion time can coexist with an option change.
  if (
    (m.state !== before.state &&
      m.excluded.includes("completed") ===
        before.excluded.includes("completed")) ||
    (m.deleted !== before.deleted &&
      m.excluded.includes("deleted") === before.excluded.includes("deleted"))
  )
    diff.push("state");
  if (m.state === before.state && m.completed_at !== before.completed_at)
    diff.push("completionTime");
  if (row.location.key !== old.location.key) diff.push("location");
  if (m.tag_ids.length || before.tag_ids.length) {
    const was = new Set(before.tag_ids);
    if (m.tag_ids.length !== was.size || m.tag_ids.some((id) => !was.has(id)))
      diff.push("tags");
    if (
      m.tag_ids.some(
        (id) => was.has(id) && tagNames.get(id) !== last.tagNames.get(id),
      )
    )
      diff.push("tagNames");
  }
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
      m.rule_digest !== before.rule_digest
    )
      diff.push("rule");
  }
  if (m.content_digest !== before.content_digest) diff.push("changed");
}

export function reviewMembers(
  report: ExportReport,
  labels: Labels,
  key: string,
  options: ExportOptions,
  last: Comparison | null,
) {
  const rows = collect(report, labels, options);
  const members = new Map<string, Row>();
  const tagNames = new Map<string, string>();
  const changes: Row[] = [];
  let added = 0,
    removed = 0,
    projected = 0;
  for (const row of rows) {
    members.set(row.id, row);
    for (const id of row.task.tag_ids) {
      if (!tagNames.has(id)) tagNames.set(id, labels.tagEvidence(id)!.name);
    }
    if (!last) continue;
    const before = last.members.get(row.id);
    if (before) {
      compare(row, before, options, tagNames, last);
      // A changed option can include or exclude an otherwise identical task.
      // Count that decision once, separately from underlying edits.
      if (
        row.differences.length === 1 &&
        row.task.excluded.join() !== before.task.excluded.join() &&
        row.task.state === before.task.state &&
        row.task.deleted === before.task.deleted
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
        changes.push({
          ...before,
          description: describe(before.task, before.location, labels.lang),
          differences: ["removed"],
        });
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
    comparison: { key, options, members, tagNames },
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
    tags: t("标签关联已变化", "Assigned tags changed"),
    tagNames: t("标签名称已变化", "Tag names changed"),
    state: t("状态已变化", "Status changed"),
    completionTime: t("完成时间已变化", "Completion time changed"),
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
