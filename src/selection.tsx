import { useEffect, useMemo, useState } from "react";
import { useCategoryLabels } from "./category-labels";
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
  return (
    <div className="selection-strip">
      <details
        className={count ? "chosen-tasks" : "empty-choice"}
        onToggle={(e) => setOpen(e.currentTarget.open)}
      >
        <summary
          aria-disabled={!count}
          tabIndex={count ? 0 : -1}
          onClick={(e) => {
            if (!count) e.preventDefault();
          }}
        >
          {t(`已勾选 ${count} 项`, `${count} checked`)} ·{" "}
          {ids ? t("查看选择", "Review selection") : t("正在核对", "Checking")}
        </summary>
        {open && count > 0 && (
          <div className="section-body">
            <div className="inline wrap">
              <span className="meta">
                {t(
                  "选择会跨页面保留，导出后也不会自动清空。",
                  "Selections persist across views and after export.",
                )}
              </span>
              <button type="button" onClick={() => clear()}>
                {t("清空选择", "Clear selection")}
              </button>
            </div>
            {ids ? (
              <Reader ids={ids} data={data} remove={clear} refresh={refresh} />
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
