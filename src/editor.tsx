import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronDown, Plus, Star } from "lucide-react";
import { Picker } from "./controls";
import {
  available,
  call,
  errorMessage,
  timezone,
  useDate,
  useText,
  type Category,
  type Due,
  type WorkspaceMeta,
  type Task,
} from "./model";
import { useEditorTime } from "./editor-clock";
import { TaskExtras } from "./extras";

type Props = {
  snapshot: WorkspaceMeta;
  task?: Task;
  quick?: boolean;
  defaultList?: string;
  planned?: string;
  due?: string;
  close: () => void;
  saved: () => void;
  refresh: (savedRule?: Task) => void;
};
export function Editor({
  snapshot,
  task,
  quick,
  defaultList,
  planned,
  due,
  close,
  saved,
  refresh,
}: Props) {
  const t = useText(),
    formatDate = useDate();
  const original = useRef(task).current;
  const [title, setTitle] = useState(original?.title ?? ""),
    [notes, setNotes] = useState(original?.notes ?? "");
  const pageList = defaultList ?? "inbox";
  const [chosenList, setChosenList] = useState(original?.list_id),
    [draftOrigin, setDraftOrigin] = useState(pageList),
    [tags, setTags] = useState(original?.tag_ids ?? []);
  const [newLists, setNewLists] = useState<Category[]>([]),
    [newTags, setNewTags] = useState<Category[]>([]);
  const [important, setImportant] = useState(
    original?.priority === "important",
  );
  const [plan, setPlan] = useState(original?.planned_date ?? planned ?? "");
  const originalDue = original?.due ?? null,
    timedDue = originalDue && "at" in originalDue ? originalDue : null;
  const [dueMode, setDueMode] = useState(timedDue ? "time" : "date");
  const [dueDate, setDueDate] = useState(
    originalDue && "date" in originalDue ? originalDue.date : (due ?? ""),
  );
  // Keep the zone that the displayed wall times came from. Empty drafts
  // follow the system until the first time is entered.
  const initialTimes = original?.editor_times;
  const [dueTime, setDueTime] = useState(initialTimes?.due?.local ?? ""),
    [reminder, setReminder] = useState(initialTimes?.reminder?.local ?? "");
  const systemZone = timezone();
  const [enteredZone, setEnteredZone] = useState<string>();
  const editZone =
    initialTimes?.due || initialTimes?.reminder
      ? initialTimes.timezone
      : (enteredZone ?? systemZone);
  const deadline = useEditorTime(
    dueMode === "time" ? dueTime : "",
    editZone,
    initialTimes?.due,
    timedDue,
  );
  const alarm = useEditorTime(
    reminder,
    editZone,
    initialTimes?.reminder,
    original?.reminder,
  );
  const resolving = deadline.pending || alarm.pending;
  function editClock(field: "due" | "reminder", value: string) {
    const other = field === "due" ? reminder : dueTime;
    setEnteredZone(value || other ? editZone : undefined);
    if (field === "due") setDueTime(value);
    else setReminder(value);
  }
  const [expanded, setExpanded] = useState(!quick),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const lock = useRef(false),
    composing = useRef(false),
    form = useRef<HTMLFormElement>(null);
  const request = useRef({ body: "", key: "" });
  // Extensions can be edited independently within this detail view. A changed
  // ordinary field or candidate still requires a fresh version check.
  const contentKeys = [
    "title",
    "notes",
    "list_id",
    "tag_ids",
    "priority",
    "planned_date",
    "due",
    "reminder",
    "deleted",
  ] as const;
  const editorConflicts = (row: Task) =>
    Object.entries(row.conflicts).filter(([key]) => !key.startsWith("step."));
  const sameContent =
    original &&
    task &&
    JSON.stringify(editorConflicts(original)) ===
      JSON.stringify(editorConflicts(task)) &&
    contentKeys.every(
      (k) => JSON.stringify(original[k]) === JSON.stringify(task[k]),
    );
  const expectedVersion = sameContent ? task?.version : original?.version;
  useEffect(() => {
    if (!quick) return;
    const out = (e: PointerEvent) => {
      if (!form.current?.contains(e.target as Node)) setExpanded(false);
    };
    document.addEventListener("pointerdown", out);
    return () => document.removeEventListener("pointerdown", out);
  }, [quick]);
  // A blank quick form follows navigation. Once it has task data, keep the
  // list where editing began unless the user explicitly chooses another.
  const hasDraftFields = Boolean(
    title ||
    notes ||
    tags.length ||
    newTags.length ||
    important ||
    plan ||
    dueDate,
  );
  const effectiveList =
    chosenList ?? (quick && !hasDraftFields ? pageList : draftOrigin);
  function editField<T>(setValue: (value: T) => void, value: T) {
    if (quick && !hasDraftFields && !chosenList) setDraftOrigin(pageList);
    setValue(value);
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (composing.current || lock.current || resolving) return;
    if (!title.trim()) {
      setError(t("请填写任务标题", "Enter a task title"));
      setExpanded(true);
      return;
    }
    lock.current = true;
    setBusy(true);
    setError("");
    let persisted = false;
    try {
      const newList = newLists.find((x) => x.id === effectiveList);
      const freshTags = newTags.filter((x) => tags.includes(x.id));
      if (deadline.error || alarm.error)
        throw Error(deadline.error || alarm.error);
      const nextDue: Due | null =
        dueMode === "time"
          ? (deadline.intent ?? null)
          : dueDate
            ? { date: dueDate }
            : null;
      const fields: Record<string, unknown> = {};
      const changes = {
        title: title.trim(),
        notes,
        priority: important ? "important" : "normal",
        planned_date: plan || null,
        due: nextDue,
        reminder: alarm.intent ?? null,
        list_id: newList ? undefined : effectiveList,
      };
      for (const [key, value] of Object.entries(changes)) {
        if (
          value !== undefined &&
          (!original ||
            JSON.stringify(value) !==
              JSON.stringify(original[key as keyof Task]))
        )
          fields[key] = value;
      }
      fields.add_tags = tags.filter(
        (id) =>
          !newTags.some((c) => c.id === id) && !original?.tag_ids.includes(id),
      );
      fields.remove_tags = (original?.tag_ids ?? []).filter(
        (id) => !tags.includes(id),
      );
      const body = {
        ...(original
          ? { id: original.id, expected_version: expectedVersion }
          : {}),
        task: fields,
        ...(newList ? { new_list: { name: newList.name } } : {}),
        new_tags: freshTags.map((x) => ({ name: x.name })),
      };
      const encoded = JSON.stringify(body);
      if (encoded !== request.current.body)
        request.current = { body: encoded, key: crypto.randomUUID() };
      await call("save_task", {
        ...body,
        idempotency_key: request.current.key,
      });
      persisted = true;
    } catch (err) {
      const message = errorMessage(err);
      setError(
        message.includes("invalid_local_time")
          ? t(
              "此本地时间不存在，请另选时刻",
              "This local time does not exist. Choose a different time.",
            )
          : message,
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
    if (persisted) saved();
  }
  const addCategory = (kind: "list" | "tag", name: string) => {
    const item = { id: "draft-" + crypto.randomUUID(), name, deleted: false };
    if (kind === "list") {
      setNewLists([...newLists, item]);
      setChosenList(item.id);
    } else {
      setNewTags([...newTags, item]);
      editField(setTags, [...tags, item.id]);
    }
  };
  return (
    <form
      ref={form}
      onSubmit={submit}
      className={quick ? "composer" : "editor"}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
      onKeyDown={(e) => {
        if (
          e.nativeEvent.isComposing ||
          composing.current ||
          e.nativeEvent.keyCode === 229
        ) {
          if (e.key === "Enter") e.stopPropagation();
          return;
        }
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          form.current?.requestSubmit();
        }
        if (e.key === "Escape" && quick) {
          setExpanded(false);
          e.preventDefault();
        }
      }}
    >
      <div className={quick ? "composer-title" : "title-field"}>
        {quick ? (
          <Plus size={20} />
        ) : (
          <label htmlFor="detail-title">{t("标题", "Title")}</label>
        )}
        <input
          aria-label={
            quick ? t("添加待办", "Add a task") : t("任务标题", "Task title")
          }
          id={quick ? "quick-title" : "detail-title"}
          disabled={busy}
          value={title}
          onChange={(e) => editField(setTitle, e.target.value)}
          placeholder={t("添加待办…", "Add a task…")}
          onFocus={() => setExpanded(true)}
          data-initial-focus={!quick || undefined}
          autoFocus={!quick}
          required
          maxLength={4096}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (
                !composing.current &&
                !e.nativeEvent.isComposing &&
                e.nativeEvent.keyCode !== 229
              )
                form.current?.requestSubmit();
            }
          }}
        />
        {quick && (
          <button
            type="button"
            className="icon"
            aria-expanded={expanded}
            disabled={busy}
            aria-label={t("展开或收起草稿", "Expand or collapse draft")}
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronDown size={16} />
          </button>
        )}
      </div>
      {expanded && (
        <fieldset className="form-body" disabled={busy}>
          <label>
            {t("备注", "Notes")}
            <textarea
              rows={quick ? 2 : 3}
              value={notes}
              onChange={(e) => editField(setNotes, e.target.value)}
              placeholder={t("添加备注…", "Add notes…")}
            />
          </label>
          <div className="columns">
            <div className="field">
              <span>{t("所属清单", "List")}</span>
              <Picker
                label={t("所属清单", "List")}
                empty={t("待归置 · 选择清单", "Unassigned · Choose a list")}
                items={[...available(snapshot.lists), ...newLists]}
                selected={[effectiveList]}
                change={(ids) => setChosenList(ids[0])}
                createLabel={t("新建清单", "New list")}
                create={(v) => addCategory("list", v)}
              />
            </div>
            <div className="field">
              <span>{t("标签", "Tags")}</span>
              <Picker
                label={t("标签", "Tags")}
                empty={t("选择标签", "Select tags")}
                items={[...available(snapshot.tags), ...newTags]}
                selected={tags}
                change={(ids) => editField(setTags, ids)}
                multiple
                createLabel={t("新增标签", "New tag")}
                create={(v) => addCategory("tag", v)}
              />
            </div>
          </div>
          {!quick && systemZone !== editZone && (
            <p className="meta" role="status">
              {t(
                `系统时区已改变。本次截止和提醒仍按 ${editZone} 保存。重新打开即可使用新时区。`,
                `The system time zone changed. Due times and reminders still use ${editZone} for this draft. Reopen to use the new zone.`,
              )}
            </p>
          )}
          <div className="columns date-fields">
            <label>
              <span>{t("计划日期", "Planned date")}</span>
              <input
                type="date"
                value={plan}
                onChange={(e) => editField(setPlan, e.target.value)}
              />
            </label>
            <div className="field">
              <div className="due-heading">
                <label htmlFor={quick ? "quick-due" : "detail-due"}>
                  {t("截止要求", "Due")}
                </label>
                {!quick && (
                  <select
                    aria-label={t("截止类型", "Due type")}
                    value={dueMode}
                    onChange={(e) => setDueMode(e.target.value)}
                  >
                    <option value="date">{t("日期", "Date")}</option>
                    <option value="time">{t("当地时刻", "Local time")}</option>
                  </select>
                )}
              </div>
              <input
                id={quick ? "quick-due" : "detail-due"}
                type={dueMode === "date" ? "date" : "datetime-local"}
                value={dueMode === "date" ? dueDate : dueTime}
                onChange={(e) =>
                  dueMode === "date"
                    ? editField(setDueDate, e.target.value)
                    : editClock("due", e.target.value)
                }
              />
              {deadline.hint && (
                <span className="meta" role="status">
                  {deadline.hint}
                </span>
              )}
            </div>
          </div>
          {!quick && (
            <label>
              {t("提醒时间", "Remind me")} · {editZone}
              <input
                type="datetime-local"
                value={reminder}
                onChange={(e) => editClock("reminder", e.target.value)}
              />
              {alarm.hint && (
                <span className="meta" role="status">
                  {alarm.hint}
                </span>
              )}
            </label>
          )}
          <div className="line editor-meta">
            <label className="check">
              <input
                type="checkbox"
                checked={important}
                onChange={(e) => editField(setImportant, e.target.checked)}
              />
              <Star size={15} />
              {t("标记重要", "Mark important")}
            </label>
            {original && (
              <p className="meta">
                {t("创建时间", "Created")} · {formatDate(original.created_at)}
              </p>
            )}
          </div>
          {error && (
            <div role="alert" className="error">
              {error}
            </div>
          )}
          <div className="actions">
            <button type="button" onClick={close}>
              {t("取消", "Cancel")}
            </button>
            <button className="primary" type="submit" disabled={resolving}>
              {busy ? t("正在保存…", "Saving…") : t("保存", "Save")}
            </button>
          </div>
        </fieldset>
      )}
      {original && !quick && (
        <TaskExtras
          task={task ?? original}
          editorVersion={expectedVersion ?? original.version}
          refresh={refresh}
          close={close}
        />
      )}
    </form>
  );
}
