import {
  Members,
  ReviewChanges,
  reviewDirectory,
  reviewMembers,
  type LastReview,
  type ExportReport,
  type Review,
} from "./export-members";
import { ScopeSummary } from "./scope-summary";
import { BackupPanel } from "./backup-panel";
import { ImportPanel } from "./import-panel";
import { ownerKey, type Announce, type FilePanel } from "./file-feedback";
import { DraftChoice, useCategorySelect, useDraftSelect } from "./controls";
import { categoryKey, useCategoryLabels } from "./category-labels";
import {
  scopeOwner,
  useScopeQuery,
  type FilterScope,
  type WorkspaceOwner,
} from "./filter-scope";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { FileDown } from "lucide-react";
import {
  call,
  available,
  errorMessage,
  useClock,
  useText,
  type WorkspaceMeta,
} from "./model";

function emptyOption(prompt: string, options: ReadonlyMap<string, string>) {
  const occupied = new Set(Array.from(options.values(), categoryKey));
  let label = prompt;
  for (let i = 1; occupied.has(categoryKey(label)); i++)
    label = i === 1 ? "— " + prompt + " —" : "— " + prompt + " (" + i + ") —";
  return label;
}

type ExportProps = {
  data: WorkspaceMeta;
  filterScope: FilterScope | undefined;
  feedback: FilePanel["feedback"];
  selected: string[] | null;
  lastReview: LastReview;
  refresh: () => void;
};

export function DataSettings({
  quickDraft,
  ...props
}: ExportProps & { quickDraft: boolean }) {
  const owner = scopeOwner(props.data),
    key = ownerKey(owner);
  // Preserve the kind of scope so a previously narrow choice never falls
  // back to everything. Actual choices, pickers and receipts are per writer.
  const [scope, setScope] = useState("all");
  const filePanel = { owner, refresh: props.refresh, feedback: props.feedback };
  return (
    <div className="page-stack">
      <ExportPanel
        key={"export" + key}
        {...props}
        scope={scope}
        setScope={setScope}
      />
      <ImportPanel key={"import" + key} {...filePanel} />
      <BackupPanel
        key={"backup" + key}
        {...filePanel}
        quickDraft={quickDraft}
      />
    </div>
  );
}

function ExportPanel({
  data,
  filterScope,
  feedback,
  selected,
  lastReview,
  refresh,
  scope,
  setScope,
}: ExportProps & { scope: string; setScope: (scope: string) => void }) {
  const t = useText(),
    labels = useCategoryLabels();
  const [chosenList, setList] = useState(scope === "list" ? "" : "inbox"),
    [chosenGroup, setGroup] = useState<string>();
  const [completed, setCompleted] = useState(true),
    [deleted, setDeleted] = useState(false),
    [files, setFiles] = useState(false),
    [series, setSeries] = useState(false);
  const [outdated, setOutdated] = useState<string>();
  const [busy, setBusy] = useState(false);
  const owner = scopeOwner(data);
  // The browser falls back to the first option if the highlighted category
  // disappears before change. Always keep that option empty. Reconcile only
  // a changed choice: deleting the old ID must not erase a new native selection.
  // Build the preview and request exclusively from live IDs.
  const lists = scope === "list" ? available(data.lists) : [],
    groups = scope === "group" ? available(data.groups) : [],
    list = lists.some((l) => l.id === chosenList) ? chosenList : "",
    group =
      chosenGroup && groups.some((g) => g.id === chosenGroup)
        ? chosenGroup
        : "";
  const scopeInput = useDraftSelect(scope);
  const placeholder = useMemo(
    () =>
      scope === "list"
        ? emptyOption(t("选择清单", "Choose list"), labels.lists)
        : scope === "group"
          ? emptyOption(t("选择分组", "Choose group"), labels.groups)
          : "",
    [scope, labels],
  );
  const groupInput = useCategorySelect(
    chosenGroup ?? "",
    labels.groups,
    "",
    setGroup,
  );
  const listInput = useCategorySelect(chosenList, labels.targets, "", setList);
  const current = useScopeQuery(filterScope);
  const clock = useClock();
  const { query, verifyClock, automaticDay } = current;
  const filter = scope === "filter" ? query : null;
  const canPreview =
    !feedback.blocked &&
    outdated !== data.revision &&
    (scope !== "filter" || !!filter) &&
    (scope !== "selected" || !!selected?.length) &&
    (scope !== "list" || !!list) &&
    (scope !== "group" || !!group);
  const options = {
    scope,
    include_completed: completed,
    include_deleted: deleted,
    include_attachments: files,
    include_series: series,
    ...(scope === "selected"
      ? { ids: selected }
      : scope === "filter"
        ? { query, automatic_day: automaticDay }
        : scope === "group"
          ? { group_id: group }
          : scope === "list"
            ? { list_id: list }
            : {}),
  };
  const scopeNames =
    scope === "group"
      ? labels.groups.get(group)
      : scope === "list"
        ? labels.lists.get(list)
        : undefined;
  const directoryChoice =
    scope === "group" ||
    scope === "list" ||
    scope === "selected" ||
    !!(filter?.list_ids?.length || filter?.tag_ids?.length);
  const key = JSON.stringify(options);
  // Every observed change retires the old preview, even a round trip back
  // to the same selection. An older request or picker cannot reinstate it.
  const binding = useMemo(
    () => ({ key, data, canPreview, lang: labels.lang }),
    [key, data, canPreview, labels.lang],
  );
  const [preview, setPreview] = useState<{
    binding: typeof binding;
    report: ExportReport;
    review: Review;
  } | null>(null);
  const valid = canPreview && preview?.binding === binding;
  const active = useRef<typeof binding | null>(null);
  useLayoutEffect(() => {
    active.current = binding;
    return () => {
      active.current = null;
    };
  }, [binding]);
  if (preview && !valid) setPreview(null);
  const ensureCurrent = () => {
    if (!feedback.current() || active.current !== binding)
      throw Error("export_scope_changed");
  };
  const run = async (fn: (say: Announce) => Promise<void>) => {
    setBusy(true);
    const say = feedback.begin("export");
    const setError = (message: string) => say(message, "alert");
    try {
      await fn(say);
    } catch (e) {
      const message = errorMessage(e);
      // An earlier reader must not publish a stale preview or a stale path
      // after another workspace has been adopted.
      if (!feedback.current() && message !== "workspace_changed") return;
      if (message === "export_scope_changed") {
        setPreview(null);
        // The host may reach midnight first, even after the last browser
        // check. Resolve the new day now, without consuming another preview.
        if (active.current === binding && scope === "filter" && automaticDay)
          clock.retry?.();
        setError(
          t(
            "导出范围已变化，请重新预览。",
            "The export scope changed. Preview it again.",
          ),
        );
      } else if (message === "workspace_changed") {
        refresh();
        setPreview(null);
        say(
          t(
            "工作区已切换，本次操作未执行。请核对后重试。",
            "Workspace changed. Nothing was applied. Review and try again.",
          ),
          "alert",
          "changed",
        );
      } else if (message === "workspace changed since preview") {
        setOutdated(data.revision);
        refresh();
        setError(
          t(
            "工作区内容已更新，请核对导出范围并重新预览。",
            "Workspace updated. Review the export scope and preview again.",
          ),
        );
      } else if (
        message.includes("list_not_found") ||
        message.includes("group_not_found") ||
        message.includes("tag_not_found")
      ) {
        setError(
          t(
            "分类已不可用，请重新选择导出范围。",
            "This category is unavailable. Choose the export scope again.",
          ),
        );
        refresh();
      } else if (message.includes("invalid_selection")) {
        refresh();
        setError(
          t(
            "有勾选的任务不可用。请核对选择后重试。",
            "Some checked tasks are unavailable. Review the selection and try again.",
          ),
        );
      } else
        setError(
          t(
            "请核对导出范围和文件路径后重试。",
            "Check the export scope and path, then try again.",
          ) +
            " " +
            message,
        );
    } finally {
      setBusy(false);
    }
  };
  const jsonFilter = [{ name: "ListCove JSON", extensions: ["json"] }];
  return (
    <fieldset
      aria-label={t("导出 JSON", "Export JSON")}
      disabled={busy || feedback.blocked}
      className="panel section-body export-panel"
    >
      <h2>
        <FileDown />
        {t("导出 JSON", "Export JSON")}
      </h2>
      <label>
        {t("范围", "Scope")}
        <select {...scopeInput} onChange={(e) => setScope(e.target.value)}>
          {[
            ["all", "全部", "Everything"],
            ["group", "分组", "Group"],
            ["list", "清单", "List"],
            ["filter", "当前筛选", "Current filter"],
            ["selected", "选中任务", "Selected tasks"],
          ].map(([id, zh, en]) => (
            <option key={id} value={id}>
              {t(zh, en)}
            </option>
          ))}
        </select>
      </label>
      {scope === "group" && (
        <select
          aria-label={t("选择分组", "Choose group")}
          {...groupInput}
          onChange={(e) => setGroup(e.target.value)}
        >
          <option value="">{placeholder}</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {labels.groups.get(g.id)}
            </option>
          ))}
        </select>
      )}
      {scope === "list" && (
        <select
          aria-label={t("选择清单", "Choose list")}
          {...listInput}
          onChange={(e) => setList(e.target.value)}
        >
          <option hidden={!!list} value="">
            {placeholder}
          </option>
          {lists.map((g) => (
            <option key={g.id} value={g.id}>
              {labels.lists.get(g.id)}
            </option>
          ))}
        </select>
      )}
      {((scope === "list" && !list) ||
        (scope === "group" && chosenGroup !== undefined && !group)) && (
        <p className="meta" role="status">
          {scope === "group" && chosenGroup === ""
            ? t(
                "未选择分组，请重新选择导出范围。",
                "No group selected. Choose the export scope again.",
              )
            : t(
                "所选分类已更改或不可用，请重新选择导出范围。",
                "This category changed or is unavailable. Choose the export scope again.",
              )}
        </p>
      )}
      {scope === "filter" && <ScopeSummary current={current} />}
      {scope === "selected" && (
        <p>
          {selected === null
            ? t("正在核对选中任务…", "Checking selected tasks…")
            : t(`${selected.length} 项已选任务`, `${selected.length} selected`)}
        </p>
      )}
      <div className="inline wrap">
        <label className="check">
          <DraftChoice
            type="checkbox"
            checked={completed}
            onChange={(e) => setCompleted(e.target.checked)}
          />
          {t("包含已完成任务", "Include completed tasks")}
        </label>
        <label className="check">
          <DraftChoice
            type="checkbox"
            checked={deleted}
            onChange={(e) => setDeleted(e.target.checked)}
          />
          {t("包含回收站中的任务", "Include tasks in Trash")}
        </label>
        <label className="check">
          <DraftChoice
            type="checkbox"
            checked={files}
            onChange={(e) => setFiles(e.target.checked)}
          />
          {t("包含附件", "Include attachments")}
        </label>
        <label className="check">
          <DraftChoice
            type="checkbox"
            checked={series}
            onChange={(e) => setSeries(e.target.checked)}
          />
          {t("包含所选系列的重复规则", "Include rules for selected series")}
        </label>
      </div>
      <p className="meta">
        {t(
          "JSON 适合按范围导出任务。要保留历史记录、冲突版本和全部附件，请使用下方的完整备份。",
          "Use JSON to export a selection of tasks. To keep history, conflicting versions and all attachments, use a full backup below.",
        )}
      </p>
      <div className="inline wrap export-actions">
        <button
          disabled={!canPreview}
          onClick={() =>
            void run(async () => {
              setPreview(null);
              if (scope === "filter" && query) await verifyClock();
              ensureCurrent();
              const result = await call<ExportReport>("preview_export", {
                ...options,
                ...owner,
              });
              ensureCurrent();
              const directory = await reviewDirectory(
                data,
                labels,
                result.revision,
                directoryChoice,
              );
              ensureCurrent();
              const review = reviewMembers(
                result,
                directory,
                key,
                lastReview.current,
                scope === "selected" ? (selected ?? undefined) : undefined,
              );
              lastReview.current = review.comparison;
              setPreview({ binding, report: result, review });
            })
          }
        >
          {t("预览范围", "Preview scope")}
        </button>
        {valid && (
          <>
            <span className="export-count">
              {scopeNames && <strong>{scopeNames} · </strong>}
              {scope === "selected" &&
                t(
                  `已选 ${preview.report.members.length} 项 · `,
                  `${preview.report.members.length} selected · `,
                )}
              {t("将导出 ", "Exporting ")}
              {preview.report.tasks}{" "}
              {t("项任务", preview.report.tasks === 1 ? "task" : "tasks")}
              {files && (
                <>
                  {" "}
                  · {preview.report.files}{" "}
                  {t(
                    "个附件文件",
                    preview.report.files === 1
                      ? "attachment file"
                      : "attachment files",
                  )}{" "}
                  ({preview.report.attachments}{" "}
                  {t(
                    "处引用",
                    preview.report.attachments === 1
                      ? "reference"
                      : "references",
                  )}
                  )
                </>
              )}
              {" · "}
              {t("排除 ", "Excluded ")}
              {preview.report.members.length - preview.report.tasks}
              {t(" 项", "")}
            </span>
            <button
              className="primary"
              onClick={() =>
                void run(async (say) => {
                  const path = await save({
                    defaultPath: "ListCove.json",
                    filters: jsonFilter,
                  });
                  if (path) {
                    try {
                      if (scope === "filter" && query) await verifyClock();
                      ensureCurrent();
                      await call("file_export", {
                        path,
                        ...owner,
                        expected_revision: preview.report.revision,
                        ...(preview.report.host_day
                          ? { expected_host_day: preview.report.host_day }
                          : {}),
                        ...options,
                      });
                    } catch (e) {
                      setPreview(null);
                      throw e;
                    }
                    say(
                      t(
                        `已导出 ${preview.report.tasks} 项任务`,
                        preview.report.tasks === 1
                          ? "Exported 1 task"
                          : `Exported ${preview.report.tasks} tasks`,
                      ) +
                        "\n" +
                        path,
                    );
                  }
                })
              }
            >
              {t("保存 JSON…", "Save JSON…")}
            </button>
          </>
        )}
      </div>
      {feedback.show("export")}
      {valid && (
        <>
          <ReviewChanges changes={preview.review.changes} />
          {preview.review.rows.length > 0 && (
            <details
              className="member-review"
              open={preview.review.rows.length <= 5}
            >
              <summary>
                {t("导出明细", "Export details")} ({preview.review.rows.length})
              </summary>
              <Members rows={preview.review.rows} />
            </details>
          )}
        </>
      )}
    </fieldset>
  );
}
