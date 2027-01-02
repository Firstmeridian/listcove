import { useEffect, useState, useSyncExternalStore } from "react";
import { Inbox } from "lucide-react";
import { Modal } from "./controls";
import { isRefusal, useText, type Category } from "./model";
import { saveTask, type SaveInput, type Detail } from "./task-command";
import { retryOverlaps, type Intent } from "./detail-session";
import type { timeField } from "./editor-clock";
import "./save-feedback.css";

// Retain just the submitted editor's inputs and their basis in this renderer.
// No directory, entire component, DOM node or attachment bytes are needed.
export type ClosedDraft = {
  destination?: string;
  tags: string[];
  input: SaveInput;
  intent: Intent;
  original?: Detail;
  newLists: Category[];
  newTags: Category[];
  dueField: ReturnType<typeof timeField>;
  alarmField: ReturnType<typeof timeField>;
};

// Merge only fields actually submitted. The user may have left the form
// before another writer changed an untouched field, including a tag link.
export function recoverDraft(
  source: ClosedDraft,
  current: Detail | undefined,
  deleted: ReadonlySet<string>,
) {
  if (!current || !source.original) return { ...source, review: false };
  const { input, intent, original } = source;
  const fields = input.task;
  const keys = new Set<keyof Intent>();
  for (const field of [
    "title",
    "notes",
    "priority",
    "planned_date",
    "due",
    "reminder",
    "list_id",
  ] as const)
    if (field in fields) keys.add(field);
  if (input.new_list) keys.add("list_id");
  // Changing destination hides the source in the list picker. Even at
  // the same task version it may have been renamed or become ambiguous.
  // Compare the original command's language, including its group evidence.
  const basis = input.expected_lists;
  const from = basis?.items[original.list_id];
  const now = current.active_list;
  const qualifier = basis && now?.qualifiers?.[basis.lang];
  const hiddenChange =
    keys.has("list_id") &&
    (from === undefined ||
      now === undefined ||
      from?.name !== now?.name ||
      from?.qualifier?.label !== qualifier?.label ||
      from?.qualifier?.group_id !== qualifier?.group_id);
  const remove = new Set(fields.remove_tags);
  const add = new Set(fields.add_tags);
  for (const item of source.newTags) add.add(item.id);
  const tags = new Set(current.tag_ids.filter((id) => !remove.has(id)));
  for (const id of intent.tag_ids) if (add.has(id)) tags.add(id);
  return {
    ...source,
    review: hiddenChange || retryOverlaps(keys, original, current, deleted),
    intent: {
      ...intent,
      title: keys.has("title") ? intent.title : current.title,
      notes: keys.has("notes") ? intent.notes : current.notes,
      priority: keys.has("priority")
        ? intent.priority
        : current.priority === "important",
      planned_date: keys.has("planned_date")
        ? intent.planned_date
        : (current.planned_date ?? ""),
      list_id: keys.has("list_id") ? intent.list_id : current.list_id,
      tag_ids: [...tags],
      due: keys.has("due") ? intent.due : undefined,
    },
    dueField: keys.has("due") ? source.dueField : undefined,
    alarmField: keys.has("reminder") ? source.alarmField : undefined,
  };
}

type Text = ReturnType<typeof useText>;
export function refusalText(message: string, creating: boolean, t: Text) {
  if (message.startsWith("workspace_changed"))
    return t(
      "工作区已变更，未提交旧草稿。请刷新工作区。",
      "Workspace changed. The previous draft was not saved. Refresh the workspace.",
    );
  if (/^(stale_version|not_found)\b/.test(message))
    return creating
      ? t(
          "清单或标签已变化，本次新增未执行。请核对后重试。",
          "The list or tags changed. Review them before adding the task again.",
        )
      : t(
          "任务已更新，本次保存未执行。请核对最新内容。",
          "The task changed. Review its latest contents before saving.",
        );
  if (message.startsWith("invalid_field: title"))
    return t(
      "标题过长，请缩短后再保存。",
      "Title too long. Shorten it and save again.",
    );
  if (message.startsWith("invalid_field: notes"))
    return t(
      "备注过长，请缩短后再保存。",
      "Notes too long. Shorten them and save again.",
    );
  if (message.startsWith("invalid_field: name"))
    return t(
      "分类名称过长，请缩短后再保存。",
      "Category name too long. Shorten it and save again.",
    );
  if (message.startsWith("deleted_task"))
    return t(
      "任务已移入回收站。请先核对任务。",
      "This task is in the trash. Review it first.",
    );
  if (message.includes("invalid_local_time"))
    return t(
      "此本地时间不存在，请另选时刻",
      "This local time does not exist. Choose a different time.",
    );
  return creating
    ? t(
        "未能新增任务，请核对输入后重试。",
        "Could not add the task. Review your input and try again.",
      )
    : t(
        "未能保存修改，请核对输入后重试。",
        "Could not save changes. Review your input and try again.",
      );
}

type Waiting = { draft: ClosedDraft; state: "pending" | "unknown" };
export type Refused = { draft: ClosedDraft; state: "refused"; reason: string };
type Result = Waiting | Refused | { state: "saved"; title: string };
type Notice = { number: number; destination?: string } & Pick<
  Intent,
  "planned_date" | "due"
> &
  Result;
export type RecoveredSave = Notice & Refused;

// Only active creations participate. A replay keeps its own original key.
// Number, title and launch order alone cannot identify a duplicate.
export function sameCreation(a: SaveInput, b: SaveInput) {
  if (
    a.id ||
    b.id ||
    a.expected_workspace_id !== b.expected_workspace_id ||
    a.expected_writer_id !== b.expected_writer_id
  )
    return false;
  for (const k of [
    "title",
    "list_id",
    "priority",
    "planned_date",
    "notes",
  ] as const)
    if (a.task[k] !== b.task[k]) return false;
  const sameSet = (first: string[], second: string[]) => {
    if (first.length !== second.length) return false;
    const count = new Map<string, number>();
    for (const value of first) count.set(value, (count.get(value) ?? 0) + 1);
    for (const value of second) {
      const n = count.get(value);
      if (!n) return false;
      count.set(value, n - 1);
    }
    return true;
  };
  return (
    a.new_list?.name === b.new_list?.name &&
    JSON.stringify(a.task.due) === JSON.stringify(b.task.due) &&
    JSON.stringify(a.task.reminder) === JSON.stringify(b.task.reminder) &&
    sameSet(a.task.add_tags ?? [], b.task.add_tags ?? []) &&
    sameSet(
      a.new_tags.map((x) => x.name),
      b.new_tags.map((x) => x.name),
    )
  );
}
export function saveFailure(
  draft: ClosedDraft,
  error: unknown,
): Waiting | Refused {
  return isRefusal(error)
    ? { state: "refused", draft, reason: error.message }
    : { state: "unknown", draft };
}

// One store per window + workspace + writer. The editor owns the operation
// until dismissal. Each handoff is synchronous, including rapid close/reopen.
export class SaveInbox {
  private items: Notice[] = [];
  private creating = new Set<SaveInput>();
  private listeners = new Set<() => void>();
  private number = 0;
  snapshot = () => this.items;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private update(items: Notice[]) {
    this.items = items;
    for (const fn of this.listeners) fn();
  }
  park(draft: ClosedDraft, state: Waiting["state"]) {
    if (
      this.items.some(
        (item) => item.state !== "saved" && item.draft.input === draft.input,
      )
    )
      return;
    const { planned_date, due } = draft.intent;
    this.update([
      ...this.items,
      {
        number: ++this.number,
        state,
        draft,
        destination: draft.destination,
        planned_date,
        due,
      },
    ]);
  }
  duplicate(input: SaveInput) {
    if (!input.id)
      for (const previous of this.creating)
        if (sameCreation(input, previous)) return previous;
  }
  begin(input: SaveInput) {
    if (!input.id) this.creating.add(input);
  }
  abandon(input: SaveInput) {
    this.creating.delete(input);
  }
  finish(input: SaveInput, result: Result) {
    if (result.state !== "unknown") this.abandon(input);
    if (!this.items.length) return false;
    const previous = this.items.find(
      (item) => item.state === "pending" && item.draft.input === input,
    );
    if (!previous) return false;
    const { number, destination, planned_date, due } = previous;
    // Drop the draft, request and original task once saving is confirmed.
    this.update(
      this.items.map((item) =>
        item === previous
          ? { ...result, number, destination, planned_date, due }
          : item,
      ),
    );
    return true;
  }
  dismiss(item: Notice) {
    if (item.state !== "pending" && this.items.includes(item)) {
      if (item.state === "unknown") this.abandon(item.draft.input);
      this.update(this.items.filter((current) => item !== current));
    }
  }
  dismissSaved(saved: Set<Notice>) {
    this.update(
      this.items.filter(
        (current) => current.state !== "saved" || !saved.has(current),
      ),
    );
  }
  async retry(item: Notice, refresh: () => void) {
    if (item.state !== "unknown" || !this.items.includes(item)) return;
    const { draft } = item;
    this.update(
      this.items.map((current) =>
        current === item ? { ...item, state: "pending" } : current,
      ),
    );
    try {
      const { task } = await saveTask(draft.input, draft.original);
      this.finish(draft.input, { state: "saved", title: task.title });
    } catch (error) {
      this.finish(draft.input, saveFailure(draft, error));
    }
    refresh();
  }
}

export function SaveFeedback({
  inbox,
  restore,
  refresh,
}: {
  inbox: SaveInbox;
  restore: (notice: Notice & Refused) => void;
  refresh: () => void;
}) {
  const t = useText();
  const items = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const [open, setOpen] = useState(false);
  const [brief, setBrief] = useState<Notice>();
  const latest = items.at(-1);
  useEffect(() => {
    if (latest?.state !== "saved") return;
    setBrief(latest);
    const timer = setTimeout(() => setBrief(undefined), 3500);
    return () => clearTimeout(timer);
  }, [latest]);
  if (!items.length) return null;
  const unknown = items.some((item) => item.state === "unknown");
  const failed = items.some((item) => item.state === "refused");
  const status = unknown
    ? t("保存结果未确认", "Save unconfirmed")
    : failed
      ? t("未能保存", "Save failed")
      : brief && brief === latest
        ? t("上一笔编辑 · 本机已保存", "Previous edit saved on this device")
        : items.every((item) => item.state === "pending")
          ? t("正在保存…", "Saving…")
          : t("保存结果", "Save results");
  const title = t("保存结果", "Save results");
  const saved = open ? items.filter((item) => item.state === "saved") : [];
  return (
    <>
      <button
        type="button"
        className="save-feedback save-inbox"
        aria-haspopup="dialog"
        aria-label={title + " · " + items.length}
        aria-description={status}
        title={status}
        onClick={() => setOpen(true)}
      >
        <Inbox size={16} aria-hidden="true" />
        <span role={failed || unknown ? "alert" : "status"}>{status}</span>
        <b>{items.length}</b>
      </button>
      {open && (
        <Modal
          title={title}
          className="save-results"
          close={() => setOpen(false)}
          fallback={() =>
            document.querySelector(".page-heading > button, input[type=search]")
          }
        >
          {saved.length > 1 && (
            <button
              key={saved.map((item) => item.number).join(",")}
              onClick={() => {
                if (saved.length === items.length) setOpen(false);
                inbox.dismissSaved(new Set(saved));
              }}
            >
              {t(
                `清除 ${saved.length} 条已保存提示`,
                `Dismiss ${saved.length} successful saves`,
              )}
            </button>
          )}
          <ol className="page-stack">
            {items.map((item) => {
              const { state, number } = item;
              const label = "save-result-" + number;
              const description =
                label + " " + label + "-where " + label + "-status";
              const input =
                item.state !== "saved" ? item.draft.intent : undefined;
              return (
                <li className="section-body" key={number}>
                  <bdi id={label}>
                    {item.state === "saved"
                      ? item.title
                      : item.draft.intent.title}
                  </bdi>
                  <div className="meta" id={label + "-where"}>
                    {[
                      item.destination,
                      item.planned_date &&
                        t("计划日期", "Planned") + " " + item.planned_date,
                      item.due[0] === "time"
                        ? item.due[2] &&
                          t("截止", "Due") +
                            " " +
                            item.due[2] +
                            " " +
                            item.due[3]
                        : item.due[1] && t("截止", "Due") + " " + item.due[1],
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                  <p
                    id={label + "-status"}
                    className="meta"
                    role={
                      state === "refused" || state === "unknown"
                        ? "alert"
                        : "status"
                    }
                  >
                    {t("第 " + number + " 笔", "Save " + number)} ·{" "}
                    {item.state === "saved"
                      ? t("本机已保存", "Saved on this device")
                      : item.state === "pending"
                        ? t("正在保存…", "Saving…")
                        : item.state === "refused"
                          ? refusalText(item.reason, !item.draft.input.id, t)
                          : t(
                              "保存结果未确认。用原请求重试不会重复写入。",
                              "Save unconfirmed. Retrying the same request will not duplicate it.",
                            )}
                  </p>
                  {input && item.state !== "saved" && (
                    <details>
                      <summary>{t("查看输入", "View input")}</summary>
                      <p>{input.notes || t("无备注", "No notes")}</p>
                      {input.reminder[0] && (
                        <p>
                          {t("提醒时间", "Reminder")} ·{" "}
                          {input.reminder.join(" ")}
                        </p>
                      )}
                      {input.priority && <p>{t("重要", "Important")}</p>}
                      {item.draft.tags.length > 0 && (
                        <p>
                          {t("标签", "Tags")} · {item.draft.tags.join(" · ")}
                        </p>
                      )}
                    </details>
                  )}
                  {state !== "pending" && (
                    <div className="actions">
                      {item.state === "unknown" && (
                        <button
                          aria-describedby={description}
                          onClick={() => void inbox.retry(item, refresh)}
                        >
                          {t("重试上次保存", "Retry previous save")}
                        </button>
                      )}
                      {item.state === "refused" && (
                        <button
                          aria-describedby={description}
                          aria-haspopup="dialog"
                          onClick={() => {
                            setOpen(false);
                            restore(item);
                          }}
                        >
                          {t("恢复草稿", "Restore draft")}
                        </button>
                      )}
                      <button
                        aria-describedby={description}
                        onClick={() => {
                          if (items.length === 1) setOpen(false);
                          inbox.dismiss(item);
                        }}
                      >
                        {state === "saved"
                          ? t("知道了", "Dismiss")
                          : state === "unknown"
                            ? t("放弃重试", "Discard retry")
                            : t("放弃草稿", "Discard draft")}
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </Modal>
      )}
    </>
  );
}
