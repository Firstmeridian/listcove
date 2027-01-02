import {
  chooseOutput,
  OutputRefusal,
  OutputResults,
  useOutputs,
} from "./file-outputs";
import { useOperation } from "./operation-state";
import { categoryKey } from "./category-labels";
import { useLayoutEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { ArchiveRestore } from "lucide-react";
import { useActivation } from "./activation";
import { restoreBackup, Unconfirmed } from "./checked-action";
import { ownerKey, type Announce, type FilePanel } from "./file-feedback";
import {
  call,
  errorMessage,
  actionMessage,
  isRefusal,
  useClock,
  useText,
} from "./model";
import {
  attachmentProblem,
  fileSize,
  fileWriteMessage,
  preventPickerRepeat,
  pickerFailure,
} from "./file-info";

const filters = [{ name: "ListCove backup", extensions: ["lcb"] }];
type Summary = {
  bytes: number;
  sha256: string;
  declared_workspace_id?: string;
};
type Selection = {
  path: string;
  label: string;
  check_id: string;
  summary?: Summary;
};

// Include the parent, and expose the whole path when a replacement could
// otherwise look identical. A backslash can be part of a POSIX filename.
function shortPath(path: string) {
  const separator = path.startsWith("/") ? "/" : "\\";
  const cut = path.lastIndexOf(separator, path.lastIndexOf(separator) - 1);
  return cut > 0 ? "…" + path.slice(cut) : path;
}

function validSummary(summary: Summary) {
  return (
    Number.isSafeInteger(summary?.bytes) &&
    summary.bytes >= 0 &&
    typeof summary.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(summary.sha256) &&
    (summary.declared_workspace_id === undefined ||
      typeof summary.declared_workspace_id === "string")
  );
}

export function BackupPanel({
  owner,
  refresh,
  feedback,
  quickDraft,
}: FilePanel & { quickDraft: boolean }) {
  const t = useText();
  const outputs = useOutputs();
  const { day, switching } = useClock();
  const key = ownerKey(owner);
  const [local, setBusy] = useState<"picker" | "backup">();
  const operation = useOperation("restore_backup");
  const unconfirmed = operation.uncertain;
  const busy = local || operation.pending || unconfirmed?.phase === "retiring";
  const [selection, select] = useState<Selection>();
  const active = useRef<typeof owner | null>(null);
  const pending = useRef<Selection | undefined>(undefined);
  const previousPath = useRef<string | undefined>(undefined);
  const createButton = useRef<HTMLButtonElement>(null);
  const chooser = useRef<HTMLButtonElement>(null);
  const cancelled = useRef(false);
  useLayoutEffect(() => {
    if (!selection && cancelled.current) {
      cancelled.current = false;
      chooser.current?.focus();
    }
  }, [selection]);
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
    previousPath.current = undefined;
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
  const changed = (say: Announce) => {
    refresh();
    say(
      t(
        "工作区已切换，本次操作未执行。请核对后重试。",
        "Workspace changed. Nothing was applied. Review and try again.",
      ),
      "alert",
      "changed",
    );
  };
  const report = (error: unknown, say: Announce) => {
    const message = actionMessage(error, t);
    if (isRefusal(error) && message === "workspace_changed") changed(say);
    else if (message.includes("restore_requires_fresh_workspace"))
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
        attachmentProblem(message, t) ||
          (message !== errorMessage(error)
            ? message
            : t(
                "无法使用此文件，请检查备份格式、文件内容与读取权限后重新选择。",
                "Check the backup format, file contents and read permissions, then choose the file again.",
              )),
        "alert",
      );
  };
  async function choose(create: boolean) {
    if (busy || pending.current) return;
    let say = feedback.begin("backup", true);
    setBusy("picker");
    let choice: Selection | undefined;
    let output: string | undefined;
    try {
      const selected = create
        ? await chooseOutput(
            {
              defaultPath: switching ? "ListCove.lcb" : `ListCove-${day}.lcb`,
              filters,
            },
            same,
          )
        : null;
      const path = create
        ? selected?.path
        : await open({ multiple: false, filters });
      if (!path) return;
      // Leaving the panel retires its picker, not the workspace. Only a
      // real owner change should invalidate other file operations.
      if (!feedback.current()) return changed(say);
      if (!active.current) return;
      say = feedback.begin("backup");
      select(undefined);
      if (selected) {
        setBusy("backup");
        output = path;
        await outputs.write<Summary & { path: string }>(
          "backup",
          { ...selected, ...owner },
          (result) => validSummary(result) && result.path === path,
          t("已保存完整备份", "Full backup saved"),
          t,
        );
        return;
      }
      outputs.clear("backup");
      const short = shortPath(path);
      const last = previousPath.current;
      const label =
        last &&
        last !== path &&
        categoryKey(shortPath(last)) === categoryKey(short)
          ? path
          : short;
      previousPath.current = path;
      choice = { path, label, check_id: crypto.randomUUID() };
      select(choice);
      pending.current = choice;
      setBusy(undefined);
      const summary = await call<Summary>("preview_backup", {
        path,
        check_id: choice.check_id,
        ...owner,
      });
      if (!same() || pending.current !== choice) return;
      if (!validSummary(summary)) throw Error("invalid_backup_preview");
      select({ ...choice, summary });
    } catch (error) {
      if (choice && pending.current !== choice) return;
      if (!output && !choice) {
        if (same()) say(pickerFailure(t), "alert");
        return;
      }
      select(undefined);
      if (
        output &&
        (!isRefusal(error) || error.message !== "workspace_changed")
      ) {
        const message = fileWriteMessage(error, output, t);
        if (error instanceof OutputRefusal) error.report(message);
        else if (feedback.current()) say(message, "alert");
      } else report(error, say);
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
          ref={createButton}
          disabled={!!busy || !!unconfirmed || (!!selection && !summary)}
          onKeyDown={preventPickerRepeat}
          onClick={() => void choose(true)}
        >
          {t("创建备份…", "Create backup…")}
        </button>
        <button
          ref={chooser}
          onKeyDown={preventPickerRepeat}
          disabled={!!busy || !!unconfirmed || (!!selection && !summary)}
          onClick={() => void choose(false)}
        >
          {t("选择备份…", "Choose backup…")}
        </button>
      </div>
      {local === "backup" && (
        <p role="status">{t("正在创建备份…", "Creating backup…")}</p>
      )}
      {selection && (
        <>
          <p className="file-choice">
            <strong>
              <bdi>{selection.label}</bdi>
            </strong>
            {summary && <> · {fileSize(summary.bytes)}</>}
          </p>
          {summary ? (
            <>
              <p className="meta">
                {t(
                  "已读取所选备份，恢复时将再次核对文件并校验内容。",
                  "Backup read. The file and its integrity will be checked when restoring.",
                )}
              </p>
              <details className="technical meta">
                <summary>
                  {t("文件及校验信息", "File and verification details")}
                </summary>
                <p>
                  <code>
                    <bdi>{selection.path}</bdi>
                  </code>
                </p>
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
              </details>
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
                cancelled.current = true;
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
      <OutputResults
        channel="backup"
        returnFocus={() => createButton.current?.focus()}
      />
      {feedback.show("backup")}
    </fieldset>
  );
}
