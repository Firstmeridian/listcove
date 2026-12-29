import { DraftChoice, useCategorySelect, useDraftSelect } from "./controls";
import { useCategoryLabels } from "./category-labels";
import {
  scopeOwner,
  useScopeQuery,
  type FilterScope,
  type WorkspaceOwner,
} from "./filter-scope";
import { useLayoutEffect, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { FileDown, FileUp, ArchiveRestore } from "lucide-react";
import {
  call,
  available,
  errorMessage,
  useText,
  type WorkspaceMeta,
} from "./model";

type FileChoice = { path: string; owner: WorkspaceOwner };

type Counts = {
  tasks: number;
  groups: number;
  tags: number;
  lists: number;
  completed: number;
  deleted: number;
  attachments: number;
  files: number;
  series_rules: number;
  digest: string;
  warnings?: string[];
};
export function DataSettings({
  quickDraft,
  data,
  filterScope,
  selected,
  refresh,
}: {
  quickDraft: boolean;
  data: WorkspaceMeta;
  filterScope: FilterScope | undefined;
  selected: string[] | null;
  refresh: () => void;
}) {
  const t = useText(),
    labels = useCategoryLabels();
  const count = (n: number, zh: string, en: string) =>
    `${n} ${t(zh, n === 1 ? en : en + "s")}`;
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
    data: WorkspaceMeta;
  } | null>(null);
  const [incoming, setIncoming] = useState<
    | (FileChoice & {
        report: Counts;
        job: string;
      })
    | null
  >(null);
  const [restore, setRestore] = useState<FileChoice | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  // Native pickers and their previews may outlive the original installation.
  // Preserve the decision across task edits, never across a change of writer.
  const owner = scopeOwner(data);
  const belongs = (other: WorkspaceOwner | null) =>
    other?.expected_workspace_id === owner.expected_workspace_id &&
    other.expected_writer_id === owner.expected_writer_id;
  const current = useRef<WorkspaceOwner | null>(null);
  useLayoutEffect(() => {
    current.current = owner;
    return () => {
      current.current = null;
    };
  }, [data.workspace_id, data.writer_id]);
  const pickerOwner = () => {
    if (!belongs(current.current)) throw Error("workspace_changed");
    return owner;
  };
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
  const { query, notice, verifyClock } = useScopeQuery(filterScope);
  const filter = scope === "filter" ? query : null;
  const canPreview =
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
        ? { query }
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
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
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
        setIncoming(null);
        setRestore(null);
        refresh();
        setError(
          t(
            "工作区已切换，本次操作未执行。请核对后重试。",
            "Workspace changed. Nothing was applied. Review and try again.",
          ),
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
      } else if (message.includes("restore_requires_fresh_workspace"))
        setError(
          t(
            "此工作区已使用过。请在尚未使用过的空工作区恢复备份。",
            "This workspace has already been used. Restore the backup in a new, unused workspace.",
          ),
        );
      else if (message.includes("invalid warnings"))
        setError(
          t(
            "文件中的 warnings 必须是字符串数组。请修正后重新选择文件。",
            "The warnings field must be an array of strings. Correct the file and choose it again.",
          ),
        );
      else if (message.includes("duplicate_tag"))
        setError(
          t(
            "文件中有任务重复引用同一个标签。请修正后重新选择文件。",
            "A task references the same tag more than once. Correct the file and choose it again.",
          ),
        );
      else if (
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
  const jsonFilter = [{ name: "ListCove JSON", extensions: ["json"] }],
    backupFilter = [{ name: "ListCove backup", extensions: ["lcb"] }];
  return (
    <div className="page-stack">
      <fieldset disabled={busy} className="panel section-body">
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
                  void run(async () => {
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
                          ...options,
                        });
                      } catch (e) {
                        setPreview(null);
                        throw e;
                      }
                      setMessage(path);
                    }
                  })
                }
              >
                {t("保存 JSON…", "Save JSON…")}
              </button>
            </>
          )}
        </div>
      </fieldset>
      <fieldset disabled={busy} className="panel section-body">
        <h2>
          <FileUp />
          {t("导入 JSON", "Import JSON")}
        </h2>
        <button
          onClick={() =>
            void run(async () => {
              const path = await open({ multiple: false, filters: jsonFilter });
              if (path) {
                setIncoming(null);
                const choice = { path, owner: pickerOwner() };
                const report = await call<Counts>("file_preview", {
                  path,
                  ...choice.owner,
                });
                setIncoming({
                  ...choice,
                  report,
                  job: crypto.randomUUID(),
                });
              }
            })
          }
        >
          {t("选择并预览…", "Choose and preview…")}
        </button>
        {incoming && belongs(incoming.owner) && (
          <div className="section-body">
            <code>{incoming.path}</code>
            <p>
              {count(incoming.report.tasks, "项任务", "task")} ·{" "}
              {count(incoming.report.groups, "个分组", "group")} ·{" "}
              {count(incoming.report.lists, "个清单", "list")} ·{" "}
              {count(incoming.report.tags, "个标签", "tag")}
            </p>
            <p>
              {t(
                `已完成 ${incoming.report.completed} 项`,
                `Completed ${incoming.report.completed}`,
              )}{" "}
              ·{" "}
              {t(
                `回收站 ${incoming.report.deleted} 项`,
                `In trash ${incoming.report.deleted}`,
              )}{" "}
              ·{" "}
              {t(
                `附件 ${incoming.report.attachments} 个（${incoming.report.files} 个独立文件）`,
                `Attachments ${incoming.report.attachments} (${count(incoming.report.files, "个独立文件", "distinct file")})`,
              )}
            </p>
            {incoming.report.series_rules > 0 && (
              <p>
                {t(
                  `含 ${incoming.report.series_rules} 条重复规则`,
                  `Recurrence rules ${incoming.report.series_rules}`,
                )}
              </p>
            )}
            <p className="meta">
              {t(
                "导入会创建副本，不会覆盖已有任务。副本只保留导出时的内容，不包含冲突版本、历史记录和共享视图。",
                "Importing creates copies without overwriting existing tasks. Copies retain the exported values and omit conflicting versions, history and shared views.",
              )}
            </p>
            {incoming.report.warnings
              ?.filter(
                (w) => w !== "snapshot_without_history_conflicts_or_views",
              )
              .map((w, index) => (
                <p key={index}>{w}</p>
              ))}
            <button
              className="primary"
              onClick={() =>
                void run(async () => {
                  await call("file_import", {
                    ...incoming.owner,
                    path: incoming.path,
                    digest: incoming.report.digest,
                    job_id: incoming.job,
                  });
                  setIncoming(null);
                  refresh();
                  setMessage(t("导入完成", "Import complete"));
                })
              }
            >
              {t("导入为副本", "Import as copies")}
            </button>
          </div>
        )}
      </fieldset>
      <fieldset disabled={busy} className="panel section-body">
        <h2>
          <ArchiveRestore />
          {t("完整备份与恢复", "Full backup and restore")}
        </h2>
        <p>
          {t(
            "完整备份包含工作区历史和附件。只能在尚未使用过的空工作区恢复。恢复后，请重新配对设备并重新授权 AI 客户端。",
            "A full backup includes workspace history and attachments. Restore it only in a new, unused workspace. After restoring, pair your devices again and reauthorize AI clients.",
          )}
        </p>
        <div className="inline wrap">
          <button
            onClick={() =>
              void run(async () => {
                const path = await save({
                  defaultPath:
                    "ListCove-" +
                    new Date().toISOString().slice(0, 10) +
                    ".lcb",
                  filters: backupFilter,
                });
                if (path) {
                  await call("backup", { path, ...pickerOwner() });
                  setMessage(path);
                }
              })
            }
          >
            {t("创建备份…", "Create backup…")}
          </button>
          <button
            onClick={() =>
              void run(async () => {
                const path = await open({
                  multiple: false,
                  filters: backupFilter,
                });
                if (path) setRestore({ path, owner: pickerOwner() });
              })
            }
          >
            {t("选择备份…", "Choose backup…")}
          </button>
        </div>
        {restore && belongs(restore.owner) && (
          <>
            <code>{restore.path}</code>
            {quickDraft && (
              <p role="status" className="meta">
                {t(
                  "快速新增中有未保存的草稿。恢复后仅供核对和复制，关闭窗口后不保留。",
                  "Your unsaved quick task will be available to review and copy after restoring, until you close this window.",
                )}
              </p>
            )}
            <div className="inline">
              <button onClick={() => setRestore(null)}>
                {t("取消", "Cancel")}
              </button>
              <button
                className="primary"
                onClick={() =>
                  void run(async () => {
                    await call("restore_backup", {
                      path: restore.path,
                      ...restore.owner,
                    });
                    setIncoming(null);
                    setRestore(null);
                    refresh();
                    setMessage(
                      t(
                        "恢复完成。请重新配对设备并重新授权 AI 客户端。",
                        "Backup restored. Pair your devices again and reauthorize AI clients.",
                      ),
                    );
                  })
                }
              >
                {t("恢复到本机", "Restore on this device")}
              </button>
            </div>
          </>
        )}
      </fieldset>
      {message && <p role="status">{message}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
