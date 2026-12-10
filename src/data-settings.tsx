import { useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { FileDown, FileUp, ArchiveRestore } from "lucide-react";
import {
  call,
  available,
  errorMessage,
  labelOf,
  useLanguage,
  useText,
  type Query,
  type WorkspaceMeta,
} from "./model";

type Counts = {
  tasks: number;
  groups: number;
  tags: number;
  lists: number;
  digest: string;
  warnings?: string[];
};
export function DataSettings({
  data,
  query,
  selected,
  refresh,
}: {
  data: WorkspaceMeta;
  query: Query;
  selected: string[];
  refresh: () => void;
}) {
  const t = useText(),
    lang = useLanguage();
  const [scope, setScope] = useState("all"),
    [list, setList] = useState("inbox"),
    [group, setGroup] = useState("");
  const [completed, setCompleted] = useState(true),
    [deleted, setDeleted] = useState(false),
    [files, setFiles] = useState(false),
    [series, setSeries] = useState(false);
  const [preview, setPreview] = useState<{
    key: string;
    count: number;
    files: number;
    revision: string;
    data: WorkspaceMeta;
  } | null>(null);
  const [incoming, setIncoming] = useState<{
    path: string;
    report: Counts;
    job: string;
  } | null>(null);
  const [restore, setRestore] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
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
  const key = JSON.stringify(options),
    valid = preview?.key === key && preview.data === data;
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
    } catch (e) {
      const message = errorMessage(e);
      setError(
        message.includes("restore_requires_fresh_workspace")
          ? t(
              "请在全新安装的空工作区恢复此备份。",
              "Restore this backup into an empty workspace in a fresh installation.",
            )
          : message.includes("invalid warnings")
            ? t(
                "文件中的 warnings 必须是字符串数组。请修正后重新选择文件。",
                "The warnings field must be an array of strings. Correct the file and choose it again.",
              )
            : message,
      );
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
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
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
            value={group}
            onChange={(e) => setGroup(e.target.value)}
          >
            <option value="">{t("选择分组", "Choose group")}</option>
            {available(data.groups).map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        )}
        {scope === "list" && (
          <select
            aria-label={t("选择清单", "Choose list")}
            value={list}
            onChange={(e) => setList(e.target.value)}
          >
            {available(data.lists).map((g) => (
              <option key={g.id} value={g.id}>
                {labelOf(g, lang)}
              </option>
            ))}
          </select>
        )}
        {scope === "selected" && (
          <p>
            {selected.length} {t("项已选任务", "selected tasks")}
          </p>
        )}
        <div className="inline wrap">
          <label className="check">
            <input
              type="checkbox"
              checked={completed}
              onChange={(e) => setCompleted(e.target.checked)}
            />
            {t("含已完成", "Include completed")}
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={deleted}
              onChange={(e) => setDeleted(e.target.checked)}
            />
            {t("含回收站", "Include trash")}
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={files}
              onChange={(e) => setFiles(e.target.checked)}
            />
            {t("含附件", "Include attachments")}
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={series}
              onChange={(e) => setSeries(e.target.checked)}
            />
            {t("包含所选系列的重复规则", "Include rules for selected series")}
          </label>
        </div>
        <p className="meta">
          {t(
            "JSON 交换当前值。原生备份保留历史、并发候选和附件。",
            "JSON exchanges current values. Native backups retain history, concurrent values and attachments.",
          )}
        </p>
        <div className="inline wrap">
          <button
            disabled={scope === "group" && !group}
            onClick={() =>
              void run(async () => {
                const result = await call<{
                  tasks: number;
                  files: number;
                  revision: string;
                }>("preview_export", options);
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
                        await call("file_export", {
                          path,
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
          {t("导入 JSON 副本", "Import JSON copies")}
        </h2>
        <button
          onClick={() =>
            void run(async () => {
              const path = await open({ multiple: false, filters: jsonFilter });
              if (path) {
                setIncoming(null);
                const report = await call<Counts>("file_preview", { path });
                setIncoming({ path, report, job: crypto.randomUUID() });
              }
            })
          }
        >
          {t("选择并预览…", "Choose and preview…")}
        </button>
        {incoming && (
          <div className="section-body">
            <code>{incoming.path}</code>
            <p>
              {incoming.report.tasks} {t("项任务", "tasks")} ·{" "}
              {incoming.report.lists} {t("个清单", "lists")} ·{" "}
              {incoming.report.tags} {t("个标签", "tags")}
            </p>
            {incoming.report.warnings?.map((w, index) => (
              <p key={index}>{w}</p>
            ))}
            <button
              className="primary"
              onClick={() =>
                void run(async () => {
                  await call("file_import", {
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
          {t("原生备份与恢复", "Native backup and restore")}
        </h2>
        <p>
          {t(
            "备份包含工作区历史和附件。请在全新工作区恢复，随后重新配对设备。",
            "Backups include workspace history and attachments. Restore into a fresh workspace, then pair your devices again.",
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
                  await call("backup", { path });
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
                if (path) setRestore(path);
              })
            }
          >
            {t("选择备份…", "Choose backup…")}
          </button>
        </div>
        {restore && (
          <>
            <code>{restore}</code>
            <div className="inline">
              <button onClick={() => setRestore("")}>
                {t("取消", "Cancel")}
              </button>
              <button
                className="primary"
                onClick={() =>
                  void run(async () => {
                    await call("restore_backup", { path: restore });
                    setRestore("");
                    refresh();
                    setMessage(
                      t(
                        "恢复完成，请重新配对设备",
                        "Restored. Pair your devices again.",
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
