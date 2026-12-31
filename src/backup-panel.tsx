import { useOperation } from "./operation-state";
import { useLayoutEffect, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { ArchiveRestore } from "lucide-react";
import { useActivation } from "./activation";
import { restoreBackup, Unconfirmed } from "./checked-action";
import { ownerKey, type Announce, type FilePanel } from "./file-feedback";
import { call, errorMessage, actionMessage, useText } from "./model";

const filters = [{ name: "ListCove backup", extensions: ["lcb"] }];
type Summary = {
  bytes: number;
  sha256: string;
  declared_workspace_id?: string;
};
type Selection = { path: string; check_id: string; summary?: Summary };

export function BackupPanel({
  owner,
  refresh,
  feedback,
  quickDraft,
}: FilePanel & { quickDraft: boolean }) {
  const t = useText();
  const key = ownerKey(owner);
  const [local, setBusy] = useState<"picker" | "backup">();
  const operation = useOperation("restore_backup");
  const unconfirmed = operation.uncertain;
  const busy = local || operation.pending || unconfirmed?.phase === "retiring";
  const [selection, select] = useState<Selection>();
  const active = useRef<typeof owner | null>(null);
  const pending = useRef<Selection | undefined>(undefined);
  const { guard, interruption } = useActivation();
  const cancel = () => {
    const current = pending.current;
    pending.current = undefined;
    if (current)
      void call("cancel_backup_preview", {
        ...owner,
        check_id: current.check_id,
      }).catch(() => {});
  };
  useLayoutEffect(() => {
    active.current = owner;
    select(undefined);
    return () => {
      active.current = null;
      cancel();
    };
  }, [key]);
  const same = () =>
    active.current !== null &&
    ownerKey(active.current) === key &&
    feedback.current();
  const report = (error: unknown, say: Announce) => {
    const message = actionMessage(error, t);
    if (message === "workspace_changed") {
      refresh();
      say(
        t(
          "工作区已切换，本次操作未执行。请核对后重试。",
          "Workspace changed. Nothing was applied. Review and try again.",
        ),
        "alert",
        "changed",
      );
    } else if (message.includes("restore_requires_fresh_workspace"))
      say(
        t(
          "此工作区已使用过。请在尚未使用过的空工作区恢复备份。",
          "This workspace has already been used. Restore the backup in a new, unused workspace.",
        ),
        "alert",
      );
    else if (message === "backup_changed")
      say(
        t(
          "备份内容已变化，请重新选择并核对。",
          "The backup has changed. Select and review it again.",
        ),
        "alert",
      );
    else if (message === "choose a file outside the active workspace")
      say(
        t(
          "请选择当前工作区以外的文件。",
          "Choose a file outside the active workspace.",
        ),
        "alert",
      );
    else
      say(
        t("请核对文件后重试。", "Check the file and try again.") +
          " " +
          message,
        "alert",
      );
  };
  async function choose(create: boolean) {
    if (busy || pending.current) return;
    const say = feedback.begin("backup");
    setBusy("picker");
    select(undefined);
    let choice: Selection | undefined;
    try {
      const path = create
        ? await save({
            defaultPath:
              "ListCove-" + new Date().toISOString().slice(0, 10) + ".lcb",
            filters,
          })
        : await open({ multiple: false, filters });
      if (!path) return;
      if (!same()) throw Error("workspace_changed");
      if (create) {
        setBusy("backup");
        await call("backup", { path, ...owner });
        if (same()) say(t("已保存完整备份", "Full backup saved") + "\n" + path);
        return;
      }
      choice = { path, check_id: crypto.randomUUID() };
      select(choice);
      pending.current = choice;
      setBusy(undefined);
      const summary = await call<Summary>("preview_backup", {
        path,
        check_id: choice.check_id,
        ...owner,
      });
      if (!same() || pending.current !== choice) return;
      if (
        !Number.isSafeInteger(summary?.bytes) ||
        summary.bytes < 0 ||
        !/^[0-9a-f]{64}$/.test(summary.sha256)
      )
        throw Error("invalid_backup_preview");
      select({ ...choice, summary });
    } catch (error) {
      if (choice && pending.current !== choice) return;
      select(undefined);
      report(error, say);
    } finally {
      if (!choice) setBusy(undefined);
      else if (pending.current === choice) pending.current = undefined;
    }
  }
  async function verify(result: Unconfirmed, say: Announce) {
    operation.setUncertain({ result, phase: "retiring" });
    say(t("尚未确认结果，正在核对。", "Result unconfirmed. Checking now."));
    try {
      const state = await result.retire();
      if (!state) throw Error("invalid_workspace_receipt");
      refresh();
      operation.setUncertain({ result, phase: "reading" });
      say(
        t("无法确认本次恢复结果。", "This restore could not be confirmed. ") +
          (state.fresh
            ? t(
                "核对时本机工作区尚未使用。",
                "The local workspace was unused at the time of the check.",
              )
            : t(
                "核对时本机工作区已使用，请核对任务。",
                "The local workspace was already in use at the time of the check. Review its tasks.",
              )) +
          " " +
          state.workspace_id,
        "alert",
        ownerKey({
          expected_workspace_id: state.workspace_id,
          expected_writer_id: state.writer_id,
        }),
      );
    } catch (error) {
      if (errorMessage(error) === "workspace_changed") refresh();
      operation.setUncertain({ result, phase: "failed" });
      say(
        t(
          "恢复结果尚未确认，请重新核对。",
          "Restore result unconfirmed. Check again.",
        ),
        "alert",
        active.current ? ownerKey(active.current) : undefined,
      );
    }
  }
  async function restore() {
    if (busy || !selection?.summary || !same()) return;
    const say = feedback.begin("backup");
    operation.setPending("close");
    select(undefined);
    try {
      const restored = await restoreBackup({
        ...owner,
        path: selection.path,
        expected_backup_sha256: selection.summary.sha256,
      });
      refresh();
      say(
        t(
          "恢复完成。请重新配对设备并重新授权 AI 客户端。",
          "Backup restored. Pair your devices again and reauthorize AI clients.",
        ),
        "status",
        ownerKey({
          expected_workspace_id: restored.workspace_id,
          expected_writer_id: restored.writer_id,
        }),
      );
    } catch (error) {
      if (error instanceof Unconfirmed) {
        await verify(error, say);
        return;
      }
      report(error, say);
    } finally {
      operation.setPending(null);
    }
  }
  const summary = selection?.summary;
  return (
    <fieldset disabled={feedback.blocked} className="panel section-body">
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
          disabled={!!busy || !!unconfirmed || (!!selection && !summary)}
          onClick={() => void choose(true)}
        >
          {t("创建备份…", "Create backup…")}
        </button>
        <button
          disabled={!!busy || !!unconfirmed || (!!selection && !summary)}
          onClick={() => void choose(false)}
        >
          {t("选择备份…", "Choose backup…")}
        </button>
      </div>
      {selection && (
        <>
          <code>{selection.path}</code>
          {summary ? (
            <>
              <p>
                {summary.bytes.toLocaleString()} B · SHA-256{" "}
                <code>{summary.sha256}</code>
              </p>
              {summary.declared_workspace_id && (
                <p>
                  {t("文件声明的工作区", "Workspace declared by file")} ·{" "}
                  <code>{summary.declared_workspace_id}</code>
                </p>
              )}
              <p className="meta">
                {t(
                  "请核对所选文件。恢复时将检查备份格式与内容完整性。",
                  "Check this file before restoring. Format and integrity will be checked during restoration.",
                )}
              </p>
              {quickDraft && (
                <p role="status" className="meta">
                  {t(
                    "快速新增中有未保存的草稿。恢复后仅供核对和复制，关闭窗口后不保留。",
                    "Your unsaved quick task will be available to review and copy after restoring, until you close this window.",
                  )}
                </p>
              )}
            </>
          ) : (
            <p role="status">{t("正在读取备份…", "Reading backup…")}</p>
          )}
          <div className="inline wrap">
            <button
              onClick={() => {
                cancel();
                select(undefined);
              }}
            >
              {t("取消", "Cancel")}
            </button>
            {summary && (
              <button
                className="primary"
                {...guard(
                  () => [key, selection.check_id, summary.sha256, quickDraft],
                  () => void restore(),
                )}
              >
                {t("恢复到本机", "Restore on this device")}
              </button>
            )}
          </div>
        </>
      )}
      {operation.pending && !unconfirmed && (
        <p role="status">{t("正在恢复…", "Restoring…")}</p>
      )}
      {unconfirmed?.phase === "reading" && (
        <button onClick={() => operation.setUncertain()}>
          {t("已核对当前工作区", "Reviewed current workspace")}
        </button>
      )}
      {unconfirmed?.phase === "failed" && (
        <button
          disabled={!!busy}
          onClick={() =>
            void verify(unconfirmed.result, feedback.begin("backup"))
          }
        >
          {t("重新核对", "Check again")}
        </button>
      )}
      {interruption}
      {feedback.show("backup")}
    </fieldset>
  );
}
