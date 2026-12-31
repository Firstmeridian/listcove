import { BackupPanel } from "./backup-panel";
import { ImportPanel } from "./import-panel";
import { ownerKey, type Announce, type FilePanel } from "./file-feedback";
import { DraftChoice, useCategorySelect, useDraftSelect } from "./controls";
import { useCategoryLabels } from "./category-labels";
import {
  scopeOwner,
  useScopeQuery,
  type FilterScope,
  type WorkspaceOwner,
} from "./filter-scope";
import { useLayoutEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { FileDown } from "lucide-react";
import {
  call,
  available,
  errorMessage,
  useText,
  type WorkspaceMeta,
} from "./model";

export function DataSettings({
  quickDraft,
  data,
  filterScope,
  feedback,
  selected,
  refresh,
}: {
  quickDraft: boolean;
  data: WorkspaceMeta;
  filterScope: FilterScope | undefined;
  feedback: FilePanel["feedback"];
  selected: string[] | null;
  refresh: () => void;
}) {
  const t = useText(),
    labels = useCategoryLabels();
  const [scope, setScope] = useState("all"),
    [chosenList, setList] = useState("inbox"),
    [chosenGroup, setGroup] = useState<string>();
  const [completed, setCompleted] = useState(true),
    [deleted, setDeleted] = useState(false),
    [files, setFiles] = useState(false),
    [series, setSeries] = useState(false);
  const [outdated, setOutdated] = useState<string>();
  const [preview, setPreview] = useState<{
    key: string;
    count: number;
    files: number;
    revision: string;
    host_day?: string;
    data: WorkspaceMeta;
  } | null>(null);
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
  const groupInput = useCategorySelect(
    chosenGroup ?? "",
    labels.groups,
    "",
    setGroup,
  );
  const listInput = useCategorySelect(chosenList, labels.targets, "", setList);
  const { query, notice, verifyClock, automaticDay } =
    useScopeQuery(filterScope);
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
        : filter
          ? [
              ...(filter.list_ids ?? []).map((id) => labels.lists.get(id)),
              ...(filter.tag_ids ?? []).map((id) => labels.tags.get(id)),
            ].join("、")
          : undefined;
  const key = JSON.stringify(options),
    valid = canPreview && preview?.key === key && preview.data === data;
  // A native dialog may stay open across a clock change or workspace
  // switch. The host's revision check alone cannot detect a new local day.
  const activePreview = useRef<typeof preview>(null);
  useLayoutEffect(() => {
    activePreview.current = valid ? preview : null;
    return () => {
      activePreview.current = null;
    };
  }, [valid, preview]);
  const run = async (fn: (say: Announce) => Promise<void>) => {
    setBusy(true);
    const say = feedback.begin("export");
    const setError = (message: string) => say(message, "alert");
    try {
      await fn(say);
    } catch (e) {
      const message = errorMessage(e);
      if (message === "export_scope_changed") {
        setPreview(null);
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
        message.includes("group_not_found")
      ) {
        setError(
          t(
            "分类已不可用，请重新选择导出范围。",
            "This category is unavailable. Choose the export scope again.",
          ),
        );
        refresh();
      } else setError(message);
    } finally {
      setBusy(false);
    }
  };
  const jsonFilter = [{ name: "ListCove JSON", extensions: ["json"] }];
  return (
    <div className="page-stack">
      <fieldset
        aria-label={t("导出 JSON", "Export JSON")}
        disabled={busy || feedback.blocked}
        className="panel section-body"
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
            <option value="">{t("选择分组", "Choose group")}</option>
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
              {t("选择清单", "Choose list")}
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
        {scope === "filter" && notice && <p className="meta">{notice}</p>}
        {scope === "selected" && (
          <p>
            {selected === null
              ? t("正在核对选中任务…", "Checking selected tasks…")
              : `${selected.length} ${t("项已选任务", "selected tasks")}`}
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
        <div className="inline wrap">
          <button
            disabled={!canPreview}
            onClick={() =>
              void run(async () => {
                setPreview(null);
                if (scope === "filter" && query) await verifyClock();
                const result = await call<{
                  tasks: number;
                  files: number;
                  revision: string;
                  host_day?: string;
                }>("preview_export", {
                  ...options,
                  ...owner,
                });
                // Category labels and selected rows describe an earlier
                // snapshot. A date-only query uses no names from that snapshot.
                if (
                  (scopeNames || scope === "selected") &&
                  result.revision !== data.revision
                )
                  throw Error("workspace changed since preview");
                setPreview({
                  key,
                  data,
                  count: result.tasks,
                  files: result.files,
                  revision: result.revision,
                  host_day: result.host_day,
                });
              })
            }
          >
            {t("预览范围", "Preview scope")}
          </button>
          {valid && (
            <>
              <span>
                {scopeNames && <strong>{scopeNames} · </strong>}
                {preview.count} {t("项任务", "tasks")}
                {files && (
                  <>
                    {" "}
                    · {preview.files} {t("个附件文件", "attachment files")}
                  </>
                )}
              </span>
              <button
                onClick={() =>
                  void run(async (say) => {
                    const path = await save({
                      defaultPath: "ListCove.json",
                      filters: jsonFilter,
                    });
                    if (path) {
                      try {
                        if (scope === "filter" && query) await verifyClock();
                        if (activePreview.current !== preview)
                          throw Error("export_scope_changed");
                        await call("file_export", {
                          path,
                          ...owner,
                          expected_revision: preview.revision,
                          ...(preview.host_day
                            ? { expected_host_day: preview.host_day }
                            : {}),
                          ...options,
                        });
                      } catch (e) {
                        setPreview(null);
                        throw e;
                      }
                      say(path);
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
      </fieldset>
      <ImportPanel
        key={ownerKey(owner)}
        owner={owner}
        refresh={refresh}
        feedback={feedback}
      />
      <BackupPanel
        owner={owner}
        feedback={feedback}
        refresh={refresh}
        quickDraft={quickDraft}
      />
    </div>
  );
}
