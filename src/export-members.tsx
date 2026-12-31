import { useState } from "react";
import {
  categoryLabels,
  identityCodes,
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
type Signature = {
  version: string;
  location: string;
  excluded: string;
  files: string;
  rule: boolean;
};
export type Comparison = { key: string; signatures: Map<string, Signature> };
export type LastReview = { current: Comparison | null };

// All and purely temporal filters have no stale directory choice to check.
// If a notification is late, obtain one matching directory rather than
// labelling the new result with names from an earlier revision.
export async function reviewDirectory(
  data: WorkspaceMeta,
  labels: Labels,
  revision: string,
  requiresCurrent: boolean,
) {
  if (revision === data.revision) return labels;
  if (requiresCurrent) throw Error("workspace changed since preview");
  const snapshot = await call<WorkspaceMeta>("workspace_meta");
  if (
    snapshot.workspace_id !== data.workspace_id ||
    snapshot.writer_id !== data.writer_id
  )
    throw Error("workspace_changed");
  if (snapshot.revision !== revision)
    throw Error("workspace changed since preview");
  return categoryLabels(snapshot, labels.lang);
}

type Difference =
  "added" | "included" | "excluded" | "location" | "files" | "changed";

export function memberRows(
  report: ExportReport,
  labels: Labels,
  ids?: string[],
) {
  const requested = ids && new Set(ids);
  const codes = identityCodes(report.members.map((m) => m.id));
  const rows = report.members.map((m, i) => {
    if (requested && !requested.delete(m.id)) throw Error("invalid_selection");
    const groupId = labels.groupForList(m.list_id);
    const list = m.unassigned ? undefined : labels.lists.get(m.list_id);
    const group =
      !m.unassigned && groupId ? labels.groups.get(groupId) : undefined;
    if (!m.unassigned && !list) throw Error("workspace changed since preview");
    return {
      task: m,
      code: codes[i],
      list,
      group,
      groupId,
      difference: undefined as Difference | undefined,
    };
  });
  if (requested?.size) throw Error("invalid_selection");
  return rows;
}

export function reviewMembers(
  report: ExportReport,
  labels: Labels,
  key: string,
  last: Comparison | null,
  ids?: string[],
) {
  const rows = memberRows(report, labels, ids);
  const signatures: Comparison["signatures"] = new Map();
  let removed = last?.signatures.size ?? 0,
    added = 0,
    changed = 0;
  for (const row of rows) {
    const { task: m, list, groupId, group } = row;
    const signature = {
      version: m.version,
      location: JSON.stringify([m.list_id, list, groupId, group]),
      excluded: m.excluded.join(","),
      rule: m.series_rule,
      files: JSON.stringify(m.attachments.map((a) => [a.id, a.name, a.sha256])),
    };
    const previous = last?.signatures.get(m.id);
    signatures.set(m.id, signature);
    let difference: Difference | undefined;
    if (previous) {
      removed--;
      if (previous.excluded !== signature.excluded)
        difference = m.excluded.length ? "excluded" : "included";
      else if (previous.location !== signature.location)
        difference = "location";
      else if (previous.files !== signature.files) difference = "files";
      else if (
        previous.version !== signature.version ||
        previous.rule !== signature.rule
      )
        difference = "changed";
      if (difference) changed++;
    } else if (last) {
      difference = "added";
      added++;
    }
    row.difference = difference;
  }
  return {
    rows,
    comparison: { key, signatures },
    changes:
      last && (last.key !== key || added || removed || changed)
        ? { added, removed, changed, options: last.key !== key }
        : null,
  };
}
export type Review = ReturnType<typeof reviewMembers>;

export function ReviewChanges({ changes }: { changes: Review["changes"] }) {
  const t = useText();
  if (!changes) return null;
  const { added, removed, changed, options } = changes;
  return (
    <p className="meta review-changes" role="note">
      {t("与上次预览相比", "Since the last preview")}
      {options && t(" · 范围或选项已变化", " · Scope or options changed")}
      {added > 0 && t(" · 新增 " + added + " 项", " · " + added + " added")}
      {removed > 0 &&
        t(" · 移出 " + removed + " 项", " · " + removed + " removed")}
      {changed > 0 &&
        t(" · 更新 " + changed + " 项", " · " + changed + " updated")}
    </p>
  );
}

const batch = 12;
export function Members({
  rows,
  remove,
}: {
  rows: Review["rows"];
  remove?: (id: string) => void;
}) {
  const t = useText();
  const [sheet, choose] = useState(0);
  const pages = Math.ceil(rows.length / batch);
  const first = Math.min(sheet, Math.max(pages - 1, 0)) * batch;
  const differences: Record<Difference, string> = {
    added: t("新加入范围", "New to scope"),
    included: t("本次纳入", "Now included"),
    excluded: t("排除情况已变化", "Exclusion changed"),
    location: t("归属已变化", "Location changed"),
    files: t("附件已变化", "Attachments changed"),
    changed: t("内容已更新", "Updated"),
  };
  return (
    <>
      {pages > 1 && (
        <div className="inline wrap review-pages">
          <button
            type="button"
            disabled={!first}
            onClick={() => choose(first / batch - 1)}
          >
            {t("上一页", "Previous")}
          </button>
          <span aria-live="polite">
            {first + 1}–{Math.min(first + batch, rows.length)} / {rows.length}
          </span>
          <button
            type="button"
            disabled={first + batch >= rows.length}
            onClick={() => choose(first / batch + 1)}
          >
            {t("下一页", "Next")}
          </button>
        </div>
      )}
      <ol className="review-members" start={first + 1}>
        {rows
          .slice(first, first + batch)
          .map(({ task: m, code, list, group, difference }) => (
            <li key={m.id} data-member={m.id}>
              <div className="inline wrap">
                <strong>
                  <bdi>{m.title}</bdi>
                </strong>
                <code>{code}</code>
                {remove ? (
                  <button
                    type="button"
                    className="link"
                    aria-label={
                      t("移出选择 ", "Deselect ") + m.title + " " + code
                    }
                    onClick={() => remove(m.id)}
                  >
                    {t("移出选择", "Deselect")}
                  </button>
                ) : (
                  <b className={m.excluded.length ? "meta" : "included"}>
                    {m.excluded.length
                      ? t("排除", "Excluded") +
                        " · " +
                        m.excluded
                          .map((k) =>
                            k === "deleted"
                              ? t("回收站", "Trash")
                              : t("已完成", "Completed"),
                          )
                          .join(" · ")
                      : t("将导出", "Included")}
                  </b>
                )}
                {difference && <b>{differences[difference]}</b>}
              </div>
              <div className="meta">
                {group && (
                  <span>
                    {t("分组", "Group")} <bdi>{group}</bdi> ·{" "}
                  </span>
                )}
                {list ? (
                  <span>
                    {t("清单", "List")} <bdi>{list}</bdi>
                  </span>
                ) : (
                  t("未归属清单", "Unassigned")
                )}
                {m.deleted &&
                  !m.excluded.includes("deleted") &&
                  t(" · 回收站", " · Trash")}
                {m.state === "completed" &&
                  !m.excluded.includes("completed") &&
                  t(" · 已完成", " · Completed")}
                {m.planned_date &&
                  t(" · 计划 ", " · Planned ") + m.planned_date}
                {m.due &&
                  t(" · 截止 ", " · Due ") +
                    ("date" in m.due
                      ? m.due.date
                      : m.due_day && m.due_minute
                        ? m.due_day + " " + m.due_minute + " (" + m.due.at + ")"
                        : m.due.at +
                          t(" · 来源时区 ", " · Original zone ") +
                          m.due.timezone)}
                {m.series_rule &&
                  t(" · 含重复规则", " · Includes recurrence rule")}
              </div>
              {m.attachments.map((a) => (
                <p key={a.id} className="meta">
                  {t("附件", "Attachment")} <bdi>{a.name}</bdi> · {a.size} B
                  <code>SHA-256 {a.sha256}</code>
                </p>
              ))}
            </li>
          ))}
      </ol>
    </>
  );
}
