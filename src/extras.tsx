import { useState, useEffect, useMemo } from "react";
import { ZonePicker } from "./zone-picker";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  Paperclip,
  History,
  ListChecks,
  Repeat,
  Trash2,
  Download,
} from "lucide-react";
import {
  call,
  errorMessage,
  useClock,
  labelOf,
  useLanguage,
  type WorkspaceMeta,
  useText,
  type Task,
} from "./model";

import { TaskHistory, displayValue } from "./task-history";

export type PendingExtra = "edit" | "close" | null;
type Rule = NonNullable<Task["recurrence"]>;
export function useExtraDrafts() {
  const [step, setStep] = useState("");
  const [draft, setDraft] = useState<{ basis: string; rule: Rule } | null>(
    null,
  );
  return { step, setStep, draft, setDraft };
}

export function TaskExtras({
  task,
  original,
  snapshot,
  drafts,
  editorVersion,
  hasDraft,
  busy,
  setPending,
  refresh,
  close,
}: {
  task: Task;
  original: Task;
  snapshot: WorkspaceMeta;
  drafts: ReturnType<typeof useExtraDrafts>;
  editorVersion: string;
  hasDraft: boolean;
  busy: boolean;
  setPending: (action: PendingExtra) => void;
  refresh: (savedExtension?: Task) => void;
  close: () => void;
}) {
  const t = useText(),
    lang = useLanguage();
  const { step, setStep, draft, setDraft } = drafts;
  const [err, setErr] = useState("");
  const stepConflicts = Object.entries(task.conflicts ?? {}).filter(([key]) =>
    key.startsWith("step."),
  );
  const { zone, day, switching } = useClock();
  const [chosenThrough, setThrough] = useState<string>();
  const through = chosenThrough ?? day;
  const rule = draft?.rule ??
    task.recurrence ?? {
      frequency: "weekly",
      start: task.planned_date || day,
      timezone: zone,
      interval: 1,
      until: null,
    };
  // A step or attachment can advance the task version without changing the
  // rule being edited. Include concurrent alternatives even if the winner
  // is unchanged, then check the latest observed task version at commit.
  const basis = JSON.stringify([task.recurrence, task.conflicts?.recurrence]);
  const staleRule = !!draft && draft.basis !== basis;
  // Generation copies title, notes, list, priority and tags. The editor may
  // still show the prior values after a background refresh of the rule.
  const staleSource = editorVersion !== task.version;
  const invalidInterval =
    !Number.isInteger(rule.interval) ||
    rule.interval < 1 ||
    rule.interval > 365;
  function editRule(fields: Partial<Rule>) {
    const next = { ...rule, ...fields };
    setDraft(
      !staleRule && JSON.stringify(next) === JSON.stringify(task.recurrence)
        ? null
        : { basis: draft?.basis ?? basis, rule: next },
    );
  }
  const [historyOpen, setHistoryOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const list = useMemo(
    () => snapshot.lists.find((l) => l.id === task.list_id),
    [snapshot.lists, task.list_id],
  );
  const currentList = list?.deleted ? undefined : list;
  // A new list can arrive in a save receipt before workspace_meta refreshes.
  // Only send null for an explicitly unassigned task or a known tombstone.
  const pendingList = !list && !task.unassigned;
  // The editor keeps its original values while a background refresh updates
  // the task used for independent operations. Review only the changed target,
  // never upgrade the editor's version for a save, restore or generation.
  const identityChanged =
    task.title !== original.title ||
    task.list_id !== original.list_id ||
    (!currentList && !original.unassigned);
  const targetKey =
    identityChanged && !pendingList
      ? JSON.stringify([
          task.id,
          task.title,
          task.list_id,
          currentList?.version,
        ])
      : null;
  const [reviewed, setReviewed] = useState<string | null>(null);
  useEffect(() => {
    setReviewed(null);
  }, [targetKey]);
  const checkTarget = targetKey !== null && targetKey !== reviewed;
  const reviewList = useMemo(() => {
    if (!targetKey || !currentList) return null;
    const name = labelOf(currentList, lang);
    const duplicate = snapshot.lists.some(
      (l) => !l.deleted && l.id !== currentList.id && labelOf(l, lang) === name,
    );
    return duplicate ? name + " · " + currentList.id : name;
  }, [currentList, lang, snapshot.lists, targetKey]);
  const blockChanges = pendingList || checkTarget || task.deleted;
  const targetVersion = {
    expected_version: task.version,
    expected_list_version: currentList?.version ?? null,
  };
  const discardWarning = (hasDraft || draft || step.trim()) && (
    <p className="meta" role="status">
      {t(
        "此操作将关闭详情并放弃草稿。要保留修改，请先分别保存。",
        "This closes the task and discards drafts. Save each change first to keep it.",
      )}
    </p>
  );
  const run = async (
    fn: () => Promise<void>,
    action: PendingExtra = "edit",
  ) => {
    if (busy) return;
    setPending(action);
    setErr("");
    setNotice("");
    try {
      await fn();
    } catch (error) {
      setErr(errorMessage(error));
    } finally {
      setPending(null);
    }
  };
  const mutate = async (op: string, input: Record<string, unknown>) => {
    const result = await call<Task | { ids: string[] }>(op, {
      id: task.id,
      ...input,
    });
    const extension =
      op === "set_recurrence" ||
      op.endsWith("_step") ||
      op.endsWith("_attachment");
    refresh(
      extension &&
        input.expected_version === task.version &&
        "version" in result
        ? result
        : undefined,
    );
    setNotice(t("本机已保存", "Saved on this device"));
  };
  const changeItem = async (
    op:
      | "add_step"
      | "set_step"
      | "remove_step"
      | "resolve_step"
      | "add_attachment"
      | "remove_attachment",
    input: Record<string, unknown>,
  ) => {
    try {
      await mutate(op, { ...input, ...targetVersion });
    } catch (error) {
      if (!errorMessage(error).includes("stale_version")) throw error;
      refresh();
      throw new Error(
        op.endsWith("_attachment")
          ? t(
              "任务已更新，附件操作未执行。请核对最新内容。",
              "The task changed. Review the latest attachments before trying again.",
            )
          : t(
              "任务已更新，步骤未保存。请核对最新内容。",
              "The task changed. Review the latest steps before trying again.",
            ),
      );
    }
  };
  const applyRule = async (op: "set_recurrence" | "generate_occurrences") => {
    const saving = op === "set_recurrence";
    try {
      await mutate(
        op,
        saving
          ? { ...rule, ...targetVersion }
          : { through, expected_version: editorVersion },
      );
      if (saving) setDraft(null);
    } catch (error) {
      if (errorMessage(error).includes("recurrence_list_unavailable")) {
        refresh();
        throw new Error(
          t(
            "原清单已不可用，未生成实例。请重新选择清单并保存任务。",
            "The original list is unavailable. Choose a list and save the task before generating occurrences.",
          ),
        );
      }
      if (!errorMessage(error).includes("stale_version")) throw error;
      refresh();
      throw new Error(
        saving
          ? t(
              "任务已更新，重复规则未保存。",
              "The task changed before the rule could be saved.",
            )
          : t(
              "任务已更新，未生成实例。请核对任务内容和重复规则后重试。",
              "The task changed. No occurrences were generated. Review the task and its rule before trying again.",
            ),
      );
    }
  };
  const confirmChange = async (
    op: "delete_task" | "restore_field",
    version: string,
    restoration?: { event_id: string; field: string },
  ) => {
    try {
      await mutate(op, {
        expected_version: version,
        ...restoration,
      });
      close();
    } catch (error) {
      const message = errorMessage(error);
      if (
        message.includes("restore_tag_unavailable") ||
        message.includes("restore_list_unavailable")
      ) {
        refresh();
        throw new Error(
          message.includes("restore_tag_unavailable")
            ? t(
                "原标签已不可用，未恢复。请重新选择标签。",
                "An original tag is unavailable. No changes made. Choose tags again.",
              )
            : t(
                "原清单已不可用，未恢复。请重新选择清单。",
                "The original list is unavailable. No changes made. Choose a list again.",
              ),
        );
      }
      if (!message.includes("stale_version")) throw error;
      setConfirmation(null);
      refresh();
      throw new Error(
        t(
          "任务已更新，本次操作未执行。请重新打开任务，核对后再确认。",
          "The task changed. No action was taken. Reopen the task and review it before confirming.",
        ),
      );
    }
  };
  return (
    <fieldset
      className="extras"
      disabled={busy}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      <legend className="meta">
        {t("以下操作单独保存", "These actions save immediately")}
      </legend>
      {task.deleted ? (
        <p role="status" className="conflict">
          {t(
            "任务已移至回收站。请先恢复任务。",
            "This task is in the trash. Restore it first.",
          )}
        </p>
      ) : pendingList ? (
        <p role="status" className="meta">
          {t("正在更新清单信息…", "Updating list details…")}
        </p>
      ) : (
        targetKey && (
          <div role="status" className="conflict">
            <strong>{t("当前任务", "Current task")}</strong> · {task.title} ·{" "}
            {reviewList ?? t("未归属清单", "Unassigned")}
            {checkTarget ? (
              <>
                <p>
                  {t(
                    "标题或清单已在其他位置更改。请先核对，再修改步骤、附件或重复规则。",
                    "The title or list changed elsewhere. Review this task before editing steps, attachments or its rule.",
                  )}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setReviewed(targetKey);
                    setErr("");
                  }}
                >
                  {t("确认当前任务", "Confirm current task")}
                </button>
              </>
            ) : (
              <p>
                {t(
                  "已核对。上方的输入保留原样。",
                  "Confirmed. Your entries above are unchanged.",
                )}
              </p>
            )}
          </div>
        )
      )}
      <details>
        <summary>
          <ListChecks size={17} />
          {t("任务步骤", "Steps")} <small>{task.steps?.length || 0}</small>
          {stepConflicts.length > 0 && (
            <small>{t("有冲突待处理", "Review conflicts")}</small>
          )}
        </summary>
        <div className="section-body">
          {stepConflicts.map(([key, choices]) => (
            <div className="conflict" key={key + ":" + task.version}>
              {t(
                "步骤冲突，请选择保留的结果",
                "Step conflict. Choose the result to keep.",
              )}
              {choices.map((candidate, i) => (
                <div key={i} className="line">
                  <span id={key + "-" + i}>
                    {displayValue(key, candidate, t)}
                  </span>
                  <button
                    type="button"
                    disabled={blockChanges}
                    aria-describedby={key + "-" + i}
                    onClick={() =>
                      void run(() =>
                        changeItem("resolve_step", {
                          step_id: key.slice("step.".length),
                          candidate,
                        }),
                      )
                    }
                  >
                    {candidate === null
                      ? t("确认移除", "Keep removed")
                      : t("保留此版本", "Keep this version")}
                  </button>
                </div>
              ))}
            </div>
          ))}
          {task.steps?.map((s) =>
            task.conflicts?.["step." + s.id] ? null : (
              <div className="line" key={s.id}>
                <label className="check">
                  <input
                    type="checkbox"
                    disabled={blockChanges}
                    checked={s.completed}
                    onChange={(e) =>
                      void run(() =>
                        changeItem("set_step", {
                          step_id: s.id,
                          completed: e.target.checked,
                        }),
                      )
                    }
                  />
                  {s.title}
                </label>
                <button
                  type="button"
                  className="icon"
                  disabled={blockChanges}
                  aria-label={t("移除步骤", "Remove step")}
                  onClick={() =>
                    void run(() => changeItem("remove_step", { step_id: s.id }))
                  }
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ),
          )}
          <div className="inline">
            <input
              aria-label={t("步骤名称", "Step title")}
              value={step}
              onChange={(e) => setStep(e.target.value)}
              placeholder={t("添加一个步骤…", "Add a step…")}
            />
            <button
              type="button"
              disabled={blockChanges || !step.trim()}
              onClick={() =>
                void run(async () => {
                  await changeItem("add_step", { title: step });
                  setStep("");
                })
              }
            >
              {t("添加", "Add")}
            </button>
          </div>
        </div>
      </details>
      <details>
        <summary>
          <Paperclip size={17} />
          {t("附件", "Attachments")}{" "}
          <small>{task.attachments?.length || 0}</small>
        </summary>
        <div className="section-body">
          {task.attachments?.map((a) => (
            <div className="line" key={a.id}>
              <span>
                {a.name} <small>{a.size.toLocaleString()} B</small>
              </span>
              <div className="inline">
                <button
                  type="button"
                  className="icon"
                  aria-label={t("保存附件副本", "Save attachment copy")}
                  onClick={() =>
                    void run(async () => {
                      const path = await save({ defaultPath: a.name });
                      if (!path) return;
                      await call("file_attachment", {
                        id: task.id,
                        attachment_id: a.id,
                        path,
                      });
                      setNotice(t("文件已保存", "File saved"));
                    })
                  }
                >
                  <Download size={16} />
                </button>
                <button
                  type="button"
                  className="icon"
                  disabled={blockChanges}
                  aria-label={t("移除附件", "Remove attachment")}
                  onClick={() =>
                    void run(() =>
                      changeItem("remove_attachment", { attachment_id: a.id }),
                    )
                  }
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          ))}
          <button
            type="button"
            disabled={blockChanges}
            onClick={() =>
              void run(async () => {
                const path = await open({ multiple: false });
                if (path) await changeItem("add_attachment", { path });
              })
            }
          >
            {t("选择文件…", "Choose file…")}
          </button>
        </div>
      </details>
      {task.series_id ? (
        <p className="meta">
          {t("重复实例的原计划日期", "Original occurrence date")} ·{" "}
          {task.original_date}
        </p>
      ) : (
        <details>
          <summary>
            <Repeat size={17} />
            {t("重复任务", "Recurrence")}
          </summary>
          <fieldset className="bare section-body" disabled={switching}>
            <div className="columns">
              <label>
                {t("频率", "Frequency")}
                <select
                  value={rule.frequency}
                  onChange={(e) => editRule({ frequency: e.target.value })}
                >
                  {[
                    ["daily", "每天", "Daily"],
                    ["weekly", "每周", "Weekly"],
                    ["monthly", "每月", "Monthly"],
                    ["yearly", "每年", "Yearly"],
                  ].map(([id, zh, en]) => (
                    <option key={id} value={id}>
                      {t(zh, en)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t("起始日期", "Starts on")}
                <input
                  type="date"
                  value={rule.start}
                  onChange={(e) => editRule({ start: e.target.value })}
                />
              </label>
            </div>
            <div className="columns">
              <label>
                {t("间隔", "Interval")}
                <input
                  type="number"
                  min={1}
                  max={365}
                  aria-invalid={invalidInterval}
                  value={rule.interval || ""}
                  onChange={(e) =>
                    editRule({ interval: Number(e.target.value) })
                  }
                />
                {invalidInterval && (
                  <span className="meta" role="alert">
                    {t(
                      "请输入 1 到 365 的整数",
                      "Enter a whole number from 1 to 365",
                    )}
                  </span>
                )}
              </label>
              <label>
                {t("结束日期（可选）", "End date (optional)")}
                <input
                  type="date"
                  value={rule.until ?? ""}
                  onChange={(e) => editRule({ until: e.target.value || null })}
                />
              </label>
            </div>
            <ZonePicker
              label={t("规则时区", "Rule time zone")}
              value={rule.timezone}
              change={(timezone) => editRule({ timezone })}
            />
            <p className="meta">
              {t(
                "保存后的规则不随显示时区改变。选择生成截止日后，点击「生成实例」创建任务。新任务有计划日期，不继承截止要求和提醒。",
                "Saved rules keep their time zone. Choose an end date and click Generate occurrences. Each new task gets a planned date without a due date or reminder.",
              )}
            </p>
            {task.conflicts?.recurrence && (
              <p role="status">
                {t(
                  "重复规则有多个版本。请确认并保存一条规则后再生成。",
                  "Concurrent rules require a decision. Save the intended rule before generating occurrences.",
                )}
              </p>
            )}
            {staleRule && (
              <div>
                <p role="status">
                  {t(
                    "重复规则已更新。载入最新规则后可重新编辑。",
                    "The recurrence rule changed. Load the latest rule to edit it.",
                  )}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setDraft(null);
                    setErr("");
                  }}
                >
                  {t(
                    "放弃草稿并载入最新规则",
                    "Discard draft and load latest rule",
                  )}
                </button>
              </div>
            )}
            <button
              type="button"
              disabled={blockChanges || staleRule || invalidInterval}
              onClick={() => void run(() => applyRule("set_recurrence"))}
            >
              {t("保存重复规则", "Save recurrence rule")}
            </button>
            {draft && !staleRule && !task.conflicts?.recurrence && (
              <p className="meta">
                {t(
                  "保存重复规则后可生成实例。",
                  "Save the rule before generating occurrences.",
                )}
              </p>
            )}
            <label>
              {t("生成实例至", "Generate occurrences through")}
              <input
                type="date"
                value={through}
                onChange={(e) => setThrough(e.target.value)}
              />
            </label>
            {pendingList ? null : !currentList ? (
              <p className="meta" role="status">
                {t(
                  "请重新选择清单并保存任务后再生成实例。",
                  "Choose a list and save the task before generating occurrences.",
                )}
              </p>
            ) : staleSource ? (
              <p className="meta" role="status">
                {t(
                  "任务内容已更新。请重新打开任务，核对标题、清单等内容后再生成实例。",
                  "The task changed. Reopen it to review the title, list and other details before generating occurrences.",
                )}
              </p>
            ) : hasDraft && task.recurrence ? (
              <p className="meta" role="status">
                {t(
                  "生成实例将使用已保存的任务内容，不含当前草稿。要使用修改后的内容，请先保存任务。",
                  "Occurrences use the saved task details. Save the task first to include your edits.",
                )}
              </p>
            ) : null}
            <button
              type="button"
              disabled={
                !currentList ||
                task.deleted ||
                staleSource ||
                !!draft ||
                !task.recurrence ||
                !!task.conflicts?.recurrence
              }
              onClick={() => void run(() => applyRule("generate_occurrences"))}
            >
              {t("生成实例", "Generate occurrences")}
            </button>
          </fieldset>
        </details>
      )}
      <details onToggle={(e) => setHistoryOpen(e.currentTarget.open)}>
        <summary>
          <History size={17} />
          {t("历史与字段恢复", "History and field recovery")}
        </summary>
        {historyOpen && (
          <TaskHistory
            key={task.id + ":" + task.version}
            task={task}
            snapshot={snapshot}
            stale={staleSource || task.deleted}
            discardWarning={discardWarning}
            refresh={refresh}
            restore={(event_id, field) =>
              void run(
                () =>
                  confirmChange("restore_field", task.version, {
                    event_id,
                    field,
                  }),
                "close",
              )
            }
          />
        )}
      </details>
      {notice && <p role="status">{notice}</p>}
      {err && (
        <p role="alert" className="error">
          {err}
        </p>
      )}
      {confirmation && discardWarning}
      {confirmation ? (
        <div className="actions">
          <button type="button" onClick={() => setConfirmation(null)}>
            {t("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="danger"
            onClick={() =>
              void run(
                () => confirmChange("delete_task", confirmation),
                "close",
              )
            }
          >
            {discardWarning
              ? t("放弃草稿并移至回收站", "Discard drafts and move to trash")
              : t("移至回收站", "Move to trash")}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="danger"
          onClick={() => setConfirmation(editorVersion)}
        >
          <Trash2 size={15} />
          {t("删除任务", "Delete task")}
        </button>
      )}
    </fieldset>
  );
}
