import { categoryKey, rowHints } from "./category-labels";
import { type Attachment, type useText } from "./model";
import type { KeyboardEvent } from "react";

type Text = ReturnType<typeof useText>;

// Returning focus after Cancel or Done must not turn a held Enter
// into another native picker.
export function preventPickerRepeat(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "Enter" && event.repeat) event.preventDefault();
}

export function pickerFailure(t: Text) {
  return t(
    "无法选择文件，请重新打开文件选择器。",
    "Could not select a file. Open the file picker again.",
  );
}
export function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  const units = ["KiB", "MiB", "GiB", "TiB", "PiB"];
  let size = bytes / 1024,
    i = 0;
  while (size >= 1023.95 && i < units.length - 1) {
    size /= 1024;
    i++;
  }
  return size.toFixed(1) + " " + units[i];
}

export function attachmentHints(files: Attachment[]) {
  return rowHints(
    files,
    (f) => categoryKey(f.name) + " · " + fileSize(f.size),
    (f) => "SHA-256 " + f.sha256.slice(0, 8),
  );
}

export function attachmentProblem(message: string, t: Text) {
  const hash =
    /(?:attachment size or digest mismatch|missing_attachment|attachment_(?:digest|size|manifest)_mismatch): (?:expected )?([a-f0-9]{64})/.exec(
      message,
    )?.[1];
  return (
    hash &&
    t(
      "附件缺失或校验未通过，请核对原文件。",
      "Attachment missing or verification failed. Check the original file.",
    ) +
      "\nSHA-256 " +
      hash
  );
}

export function exportProblem(message: string, t: Text) {
  if (message === "export_scope_changed")
    return t(
      "导出范围已变化，请重新预览。",
      "The export scope changed. Preview it again.",
    );
  if (message === "workspace changed since preview")
    return t(
      "工作区内容已更新，请核对导出范围并重新预览。",
      "Workspace updated. Review the export scope and preview again.",
    );
  if (missingCategory(message))
    return t(
      "分类已不可用，请重新选择导出范围。",
      "This category is unavailable. Choose the export scope again.",
    );
  if (message === "resolve_recurrence_conflict")
    return t(
      "请先解决重复规则冲突，或取消包含重复规则后重新预览。",
      "Resolve conflicting recurrence rules or exclude the rules and preview again.",
    );
  if (message === "export attachment size_limit")
    return t(
      "附件去重后超过 80 MiB，请缩小范围或取消包含附件后重新预览。",
      "Distinct attachments exceed 80 MiB. Narrow the scope or exclude attachments and preview again.",
    );
  if (message.includes("invalid_selection"))
    return t(
      "有勾选的任务不可用。请核对选择后重试。",
      "Some checked tasks are unavailable. Review the selection and try again.",
    );
  return attachmentProblem(message, t);
}

export function missingCategory(message: string) {
  return /(?:list|group|tag)_not_found/.test(message);
}

export function attachmentChanged(message: string) {
  return [
    "stale_version",
    "deleted_task",
    "not_found",
    "attachment_not_found",
  ].includes(message);
}

export function attachmentChangedMessage(t: Text) {
  return t(
    "任务已更新，附件操作未执行。请核对最新内容。",
    "The task changed. Review the latest attachments before trying again.",
  );
}

// Only a host refusal carries a domain message. Transport failures are
// reported separately even when an exception has exactly the same text.
export function fileWriteMessage(message: string, t: Text) {
  if (attachmentChanged(message)) return attachmentChangedMessage(t);
  if (message === "output_changed")
    return t(
      "此文件已有新的保存操作，或选择已过期。请重新选择文件后再保存。",
      "Another save intervened or this selection expired. Choose the file again.",
    );
  if (message === "output_pending")
    return t(
      "选择时此文件仍有保存操作，本次未写入。请稍后重试或另选文件名。",
      "Another save was pending. Nothing was written this time. Retry or choose another name.",
    );
  if (
    [
      "action_not_issued",
      "action_expired",
      "action_changed",
      "pending_action_limit",
    ].includes(message)
  )
    return t(
      "本次保存未执行，请稍后重试。",
      "The save did not run. Try again later.",
    );
  if (message === "choose a file outside the active workspace")
    return t(
      "请选择当前工作区以外的文件。",
      "Choose a file outside the active workspace.",
    );
  if (message.includes("choose a new filename"))
    return t(
      "无法创建备份，请选择新的文件名。",
      "Could not create the backup. Choose a new filename.",
    );
  if (message.includes("128 MiB interchange limit"))
    return t(
      "导出超过 128 MiB，请缩小范围或取消包含附件。",
      "Export exceeds 128 MiB. Reduce the scope or exclude attachments.",
    );
  // A directory flush can fail after the file was replaced.
  return (
    exportProblem(message, t) ||
    t(
      "保存时出错，请检查目标文件、写入权限和可用空间。",
      "Save error. Check the destination file, write permissions and free space.",
    )
  );
}
