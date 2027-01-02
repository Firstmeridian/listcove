import { categoryKey, rowHints } from "./category-labels";
import { isRefusal, type Attachment, type useText } from "./model";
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

// Use only after dispatch. A picker failure cannot imply a lost write,
// and a transport error can have exactly the text of a host refusal.
export function fileWriteMessage(error: unknown, path: string, t: Text) {
  if (!isRefusal(error))
    return (
      t(
        "暂未收到保存结果，请先检查目标文件。",
        "Save result unknown. Check the destination file first.",
      ) +
      "\n" +
      path
    );
  const message = error.message;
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
    attachmentProblem(message, t) ||
    t(
      "保存时出错，请检查目标文件、写入权限和可用空间。",
      "Save error. Check the destination file, write permissions and free space.",
    ) +
      "\n" +
      path
  );
}
