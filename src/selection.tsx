import { useEffect, useMemo, useState, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { Modal } from "./controls";
import type { RowIdentity } from "./row-decisions";
import { rowHints, useCategoryLabels } from "./category-labels";
import {
  Members,
  memberRows,
  distinguish,
  type ExportReport,
} from "./export-members";
import { previewRevision } from "./export-validation";
import { scopeOwner } from "./filter-scope";
import { call, errorMessage, useText, type WorkspaceMeta } from "./model";

type Props = {
  data: WorkspaceMeta;
  ids: string[] | null;
  count: number;
  exportSelected?: () => void;
  clear: (id?: string) => void;
  refresh: () => void;
};

// A selection is a set of IDs, not a frozen copy of the chosen tasks.
// Resolve it lazily, including trash and completed tasks, without attaching
// any file bytes or creating a preview that could authorize an export.
export function Selection({
  data,
  ids,
  count,
  clear,
  refresh,
  exportSelected,
}: Props) {
  const t = useText();
  const [open, setOpen] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);
  // An explicit removal in the review can collapse it. A checkbox in
  // the list (even the last one) must leave subsequent targets in place.
  function remove(id?: string) {
    if (!id || count === 1) {
      details.current!.open = false;
      setOpen(false);
    }
    clear(id);
  }
  return (
    <div className="selection-strip">
      <details
        ref={details}
        className={count || open ? "chosen-tasks" : "empty-choice"}
        onToggle={(e) => setOpen(e.currentTarget.open)}
      >
        <summary
          aria-disabled={!count && !open}
          tabIndex={count || open ? 0 : -1}
          onClick={(e) => {
            if (!count && !open) e.preventDefault();
          }}
        >
          {t(`已勾选 ${count} 项`, `${count} checked`)} ·{" "}
          {ids ? t("查看选择", "Review selection") : t("正在核对", "Checking")}
        </summary>
        {open && (
          <div className="section-body">
            <div className="inline wrap">
              <span className="meta">
                {t(
                  "选择会跨页面保留，导出后也不会自动清空。",
                  "Selections persist across views and after export.",
                )}
              </span>
              <button type="button" disabled={!count} onClick={() => remove()}>
                {t("清空选择", "Clear selection")}
              </button>
            </div>
            {!count ? (
              <p className="meta">
                {t("还没有勾选任务。", "No tasks selected.")}
              </p>
            ) : ids ? (
              <Reader ids={ids} data={data} remove={remove} refresh={refresh} />
            ) : (
              <p className="meta">
                {t(
                  "完成核对后显示全部已选任务。",
                  "The full selection will appear after verification.",
                )}
              </p>
            )}
          </div>
        )}
      </details>
      {exportSelected && (
        <button
          className="link"
          type="button"
          disabled={!ids?.length}
          onClick={exportSelected}
        >
          {t("导出已选…", "Export selected…")}
        </button>
      )}
    </div>
  );
}

type Result = {
  data: WorkspaceMeta;
  ids: string[];
  rows?: ReturnType<typeof memberRows>;
  lang: string;
  error?: string;
};
function Reader({
  ids,
  data,
  remove,
  refresh,
}: Pick<Props, "data" | "refresh"> & {
  ids: string[];
  remove: (id: string) => void;
}) {
  const t = useText(),
    labels = useCategoryLabels();
  const [result, setResult] = useState<Result>();
  const [attempt, retry] = useState(0);
  // Only removal can change a settled selection while the reader stays
  // mounted. Each addition passes through the checking state.
  const current =
    result?.data === data && result.lang === labels.lang ? result : undefined;
  const error = current?.ids === ids ? current.error : undefined;
  const rows = useMemo(() => {
    if (!current?.rows) return;
    if (current.ids === ids) return current.rows;
    const included = new Set(ids);
    const members = [];
    for (const row of current.rows) {
      if (included.has(row.task.id)) members.push({ ...row });
    }
    if (members.length !== ids.length) return;
    // Only the surviving captions can still collide. Preserve the original
    // snapshot and reuse its task data without another host request.
    distinguish(members);
    return members;
  }, [current, ids]);
  useEffect(() => {
    if (rows || error) return;
    let active = true;
    const options = {
      scope: "selected",
      ids,
      include_completed: true,
      include_deleted: true,
      include_attachments: false,
      include_series: false,
    };
    void call<ExportReport>("preview_export", {
      ...scopeOwner(data),
      ...options,
    })
      .then(async (report) => {
        if (!active) return;
        if ((await previewRevision(report)) !== data.revision)
          throw Error("stale_version");
        if (!active) return;
        setResult({
          data,
          ids,
          lang: labels.lang,
          rows: memberRows(report, labels, options),
        });
      })
      .catch((e) => {
        if (!active) return;
        const reason = errorMessage(e);
        if (reason === "stale_version" || reason === "workspace_changed")
          refresh();
        setResult({ data, ids, lang: labels.lang, error: reason });
      });
    return () => {
      active = false;
    };
  }, [data, ids, labels, attempt, rows, error, refresh]);
  if (error)
    return (
      <div className="inline wrap" role="alert">
        {t(
          "无法核对已选任务，请重试。",
          "Could not check the selection. Try again.",
        )}
        <button
          type="button"
          onClick={() => {
            setResult(undefined);
            retry((n) => n + 1);
          }}
        >
          {t("重试", "Retry")}
        </button>
      </div>
    );
  if (!rows)
    return (
      <p className="meta">
        {t("正在读取已选任务…", "Reading selected tasks…")}
      </p>
    );
  return <Members rows={rows} remove={remove} />;
}

export type SelectionFailure = {
  id: string;
  title: string;
  list?: string;
  identity: RowIdentity;
  stale: boolean;
};

// Keep only the facts seen when checking the row. A later directory
// revision must not silently relabel a failure as a different task.
export function SelectionNotice({
  failures,
  dismiss,
}: {
  failures: ReadonlyMap<string, SelectionFailure>;
  dismiss: (id: string) => void;
}) {
  const t = useText();
  const [show, setShow] = useState(false);
  const count = failures.size;
  const single = count === 1 ? failures.values().next().value : undefined;
  const summary = single
    ? (single.stale ? t("已更新，", "Task changed. ") : "") +
      t("未选中该任务。请重选。", "Not selected. Try again.")
    : t(`${count} 项未选中`, `${count} not selected`);
  return (
    <>
      <div role="alert" className="selection-alert">
        <button
          className="link"
          type="button"
          aria-haspopup="dialog"
          aria-label={t(
            `查看未选中的任务（${count}）`,
            `Review unselected tasks (${count})`,
          )}
          onClick={() => setShow(true)}
        >
          {single && <bdi title={single.title}>{single.title}</bdi>}
          <span>{summary}</span>
          <strong aria-hidden="true">
            {single ? t("未选中", "Not selected") : summary}
          </strong>
        </button>
        {single && (
          <button
            type="button"
            className="icon"
            aria-label={t("关闭错误", "Dismiss error")}
            onClick={() => dismiss(single.id)}
          >
            <X size={16} />
          </button>
        )}
      </div>
      {show &&
        createPortal(
          <Modal
            title={t("未选中的任务", "Unselected tasks")}
            close={() => setShow(false)}
            fallback={() => document.querySelector("main h1")}
          >
            <FailureList failures={failures} dismiss={dismiss} />
          </Modal>,
          document.body,
        )}
    </>
  );
}

function FailureList({
  failures,
  dismiss,
}: {
  failures: ReadonlyMap<string, SelectionFailure>;
  dismiss: (id: string) => void;
}) {
  const t = useText();
  const items = Array.from(failures.values(), (f) => {
    const r = f.identity;
    const details = [
      f.list ?? t("未归属清单", "Unassigned"),
      r &&
        "planned_date" in r &&
        r.planned_date &&
        t("计划 ", "Planned ") + r.planned_date,
      r &&
        "due_day" in r &&
        r.due_day &&
        t("截止 ", "Due ") +
          r.due_day +
          (r.due_minute ? " " + r.due_minute : ""),
      r && "code" in r && r.code,
    ]
      .filter(Boolean)
      .join(" · ");
    return { ...f, caption: f.title + " · " + details };
  });
  const hints = rowHints(items, (item) => item.caption);
  return (
    <div className="selection-failures">
      <p className="meta">
        {t(
          "请在任务列表中核对后重选。关闭提示不会勾选任务。",
          "Review these tasks in the list and select them again. Dismissing a notice does not select the task.",
        )}
      </p>
      {items.map(({ id, caption, stale }) => {
        const name = caption + (hints.has(id) ? " · " + hints.get(id) : "");
        return (
          <div className="line" key={id}>
            <div>
              <bdi>{name}</bdi>
              <p className="meta">
                {stale
                  ? t("任务已变化", "Task changed")
                  : t("未能完成核对", "Check failed")}
              </p>
            </div>
            <button
              type="button"
              className="icon"
              aria-label={t("关闭提示 ", "Dismiss ") + name}
              onClick={(event) => {
                const row = event.currentTarget.parentElement!;
                const next =
                  row.nextElementSibling ?? row.previousElementSibling;
                next?.querySelector("button")?.focus();
                dismiss(id);
              }}
            >
              <X size={16} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
