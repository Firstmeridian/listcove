import {
  categoryCaption,
  categoryKey,
  conflictNames,
  identityCodes,
  rowHints,
  useCategoryLabels,
  type CategoryEvidence,
  type EditorLists,
} from "./category-labels";
import "./history.css";
import { scopeOwner } from "./filter-scope";
import { useDraftSelect } from "./controls";
import type { useActivation } from "./activation";
import {
  memo,
  useEffect,
  useState,
  useEffectEvent,
  useMemo,
  type ReactNode,
} from "react";
import { RotateCcw } from "lucide-react";
import {
  call,
  errorMessage,
  useDate,
  useClock,
  useLanguage,
  useText,
  type Category,
  type Task,
  type WorkspaceMeta,
} from "./model";

type EventRecord = {
  id: string;
  at: string;
  op: string;
  author: string;
  fields: Record<string, unknown>;
  initial_fields_unavailable?: boolean;
};

type Categories = {
  listLabels: ReadonlyMap<string, string>;
  lists: Map<string, Category>;
  tagLabels: ReadonlyMap<string, string>;
  tags: Map<string, Category>;
};

export function displayValue(
  field: string,
  value: unknown,
  t: ReturnType<typeof useText>,
  categories?: Categories,
): string {
  if (field.startsWith("step.")) {
    if (value === null) return t("已移除", "Removed");
    if (
      typeof value === "object" &&
      "title" in value &&
      typeof value.title === "string" &&
      "completed" in value &&
      typeof value.completed === "boolean"
    )
      return (
        value.title +
        " · " +
        (value.completed ? t("已完成", "Completed") : t("待完成", "Open"))
      );
  }
  if (value === null) return t("未设置", "Unset");
  if (field === "deleted" && typeof value === "boolean")
    return value
      ? t("已移至回收站", "In trash")
      : t("不在回收站", "Outside trash");
  if (field === "list_id" && typeof value === "string" && categories) {
    const list = categories.lists.get(value);
    if (list && !list.deleted)
      return categories.listLabels.get(value) ?? list.name;
    return [list?.name, t("清单不可用", "List unavailable"), value]
      .filter(Boolean)
      .join(" · ");
  }
  if (field === "tag_ids" && Array.isArray(value) && categories) {
    const empty = t("无标签", "No tags");
    return (
      value
        .map((id) => {
          const tag = categories.tags.get(id);
          if (!tag || tag.deleted)
            return [tag?.name, t("标签不可用", "Tag unavailable"), id]
              .filter(Boolean)
              .join(" · ");
          const name = categories.tagLabels.get(id) ?? tag.name;
          // Each tag gets its own line. Preserve literal line breaks and
          // distinguish a real tag called "No tags" from the empty set.
          return /[\r\n\u2028\u2029]/u.test(name)
            ? JSON.stringify(name)
            : categoryCaption(name, false, empty);
        })
        .join("\n") || empty
    );
  }
  if (field === "priority")
    return value === "important" ? t("重要", "Important") : t("普通", "Normal");
  if (
    field === "decision" &&
    typeof value === "object" &&
    value &&
    "state" in value
  ) {
    if (value.state === "open") return t("待完成", "Open");
    // Activity time is not necessarily the time being restored. Preserve
    // the stored offset and all fractional digits (including leap seconds).
    if (
      value.state === "completed" &&
      "completed_at" in value &&
      typeof value.completed_at === "string"
    ) {
      const when = value.completed_at
        .replace(/[Tt]/, " ")
        .replace(/([Zz]|[+−-]\d\d:\d\d)$/, (_, offset: string) =>
          /^[Zz]$/.test(offset) ? " UTC" : " UTC" + offset,
        );
      return t("已完成", "Completed") + " · " + when;
    }
  }
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

export function frequencyLabel(value: string, t: ReturnType<typeof useText>) {
  const names: Record<string, string> = {
    daily: t("每天", "Daily"),
    weekly: t("每周", "Weekly"),
    monthly: t("每月", "Monthly"),
    yearly: t("每年", "Yearly"),
  };
  return names[value] ?? value;
}

// Keep the saved intent distinct from the user's display zone. The exact
// recorded value remains available even when two local minutes coincide.
export function scheduleLabel(
  field: string,
  value: unknown,
  format: ReturnType<typeof useDate>,
  zone: string,
  t: ReturnType<typeof useText>,
) {
  if (field === "planned_date" && typeof value === "string")
    return format(value);
  if (!value || typeof value !== "object") return;
  if (field === "due" && "date" in value && typeof value.date === "string")
    return format(value.date);
  if (
    (field === "reminder" || field === "due") &&
    "at" in value &&
    typeof value.at === "string" &&
    "timezone" in value &&
    typeof value.timezone === "string"
  ) {
    return (
      format(value.at) +
      " · " +
      zone +
      (zone === value.timezone
        ? ""
        : t("（原时区 ", " (original ") + value.timezone + t("）", ")"))
    );
  }
  if (
    field === "recurrence" &&
    "frequency" in value &&
    typeof value.frequency === "string" &&
    "start" in value &&
    typeof value.start === "string"
  ) {
    return [
      frequencyLabel(value.frequency, t),
      "interval" in value &&
        typeof value.interval === "number" &&
        value.interval !== 1 &&
        t("间隔 " + value.interval, "Interval " + value.interval),
      format(value.start) +
        ("until" in value && typeof value.until === "string"
          ? " – " + format(value.until)
          : t(" 起", " onwards")),
      "timezone" in value && value.timezone,
    ]
      .filter(Boolean)
      .join(" · ");
  }
}

export function historyLabels(
  t: ReturnType<typeof useText>,
): Record<string, string> {
  return {
    create_task: t("创建任务", "Created task"),
    update_task: t("编辑任务", "Edited task"),
    import_copy: t("导入副本", "Imported copy"),
    delete_task: t("删除任务", "Deleted task"),
    restore_task: t("恢复任务", "Restored task"),
    set_task_completed: t("更新完成状态", "Changed completion state"),
    restore_field: t("恢复字段", "Restored field"),
    add_step: t("新增步骤", "Added step"),
    set_step: t("更新步骤", "Updated step"),
    remove_step: t("移除步骤", "Removed step"),
    resolve_step: t("解决步骤冲突", "Resolved step conflict"),
    add_attachment: t("新增附件", "Added attachment"),
    remove_attachment: t("移除附件", "Removed attachment"),
    set_recurrence: t("设置重复规则", "Set recurrence rule"),
    generate_occurrence: t("生成重复实例", "Generated occurrence"),
    title: t("标题", "Title"),
    notes: t("备注", "Notes"),
    priority: t("重要程度", "Priority"),
    list_id: t("所属清单", "List"),
    planned_date: t("计划日期", "Planned date"),
    due: t("截止要求", "Due"),
    reminder: t("提醒", "Reminder"),
    decision: t("完成状态", "Completion"),
    recurrence: t("重复规则", "Recurrence"),
    tag_ids: t("标签", "Tags"),
    deleted: t("删除状态", "Deletion"),
  };
}

// Use the same summaries for the comparison and all concurrent candidates.
// When the display minute repeats (e.g. a DST fold), keep the precise values
// visible alongside it. Step choices already have their own shared labels.
const ConflictValues = memo(function ConflictValues({
  field,
  values,
  categories,
  format,
  zone,
  step,
}: {
  field: string;
  values: unknown[];
  categories: Categories;
  format: ReturnType<typeof useDate>;
  zone: string;
  step?: { context: string; labels: readonly string[] };
}) {
  const t = useText();
  const text =
    step?.labels ??
    values.map(
      (value) =>
        scheduleLabel(field, value, format, zone, t) ??
        displayValue(field, value, t, categories),
    );
  const distinct =
    !step && (field === "title" || field === "notes")
      ? conflictNames(text, t)
      : undefined;
  const labels = text.map((value) => distinct?.get(value) ?? value);
  const exact = new Set(labels.map(categoryKey)).size !== labels.length;
  const raw =
    exact ||
    field === "list_id" ||
    field === "tag_ids" ||
    !!distinct?.size ||
    values.some((v) => v && typeof v === "object");
  return (
    <div className="conflict">
      {t("冲突版本", "Conflicting versions")} ·{" "}
      {field.startsWith("step.")
        ? t("任务步骤", "Steps")
        : historyLabels(t)[field] || field}
      {step && " · " + step.context}
      <ol>
        {labels.map((label, i) => (
          <li key={i}>
            <bdi className={step ? undefined : "history-value"}>{label}</bdi>
          </li>
        ))}
      </ol>
      {raw && (
        <details className="technical meta" open={exact}>
          <summary>{t("候选原值", "Original candidates")}</summary>
          {values.map((value, i) => (
            <code key={i}>
              {i + 1} · {JSON.stringify(value)}
            </code>
          ))}
        </details>
      )}
    </div>
  );
});

// Mounted only for the expanded panel, keyed by the task version. Changing
// that version invalidates both the request and the reviewed field selection.
export function TaskHistory({
  guard,
  stepLabels,
  directory,
  target,
  task,
  snapshot,
  stale,
  discardWarning,
  refresh,
  restore,
}: {
  guard: ReturnType<typeof useActivation>["guard"];
  stepLabels: ReadonlyMap<
    string,
    { context: string; labels: readonly string[] }
  >;
  directory: EditorLists;
  target: string;
  task: Task;
  snapshot: WorkspaceMeta;
  stale: boolean;
  discardWarning: ReactNode;
  refresh: () => void;
  restore: (
    eventId: string,
    field: string,
    value: unknown,
    names?: Record<string, string>,
    tags?: Record<string, CategoryEvidence>,
  ) => void;
}) {
  const t = useText(),
    formatDate = useDate();
  const { zone } = useClock();
  const lang = useLanguage();
  const [events, setEvents] = useState<EventRecord[]>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const [eventId, setEventId] = useState(""),
    [field, setField] = useState("");
  const eventSelect = useDraftSelect(eventId);
  const fieldSelect = useDraftSelect(field);
  const updateTask = useEffectEvent(refresh);
  // The detail attests its own list only. Bring other destinations and
  // concurrent choices up to date as well, without polling on every render.
  useEffect(() => {
    if (directory.detailAhead) updateTask();
  }, [directory.detailAhead]);
  const { targets, tags: tagLabels, tagEvidence } = useCategoryLabels();
  const lists = useMemo(() => {
    const live = new Map(directory.lists.map((item) => [item.id, item]));
    // Keep the old name of a known tombstone solely for display.
    for (const item of snapshot.lists)
      if (item.deleted && !live.has(item.id)) live.set(item.id, item);
    return live;
  }, [directory.lists, snapshot.lists]);
  const categories = useMemo(
    () => ({
      listLabels: directory.listLabels,
      lists,
      tagLabels,
      tags: new Map(snapshot.tags.map((item) => [item.id, item])),
    }),
    [lists, tagLabels, snapshot.tags, directory.listLabels],
  );
  // Keystrokes in the surrounding editor should not reformat every event.
  const activity = useMemo(() => {
    if (!events) return;
    const authors = Array.from(new Set(events.map((e) => e.author)));
    const codes = identityCodes(authors);
    const authorLabels = new Map(authors.map((id, i) => [id, codes[i]]));
    const rows = events.map((ev) => ({
      id: ev.id,
      op: ev.op,
      at: formatDate(ev.at),
      author: authors.length > 1 ? authorLabels.get(ev.author) : undefined,
    }));
    const hints = rowHints(rows, (ev) =>
      JSON.stringify([ev.at, ev.op, ev.author]),
    );
    const labels = historyLabels(t);
    return rows.map((ev) => (
      <option key={ev.id} value={ev.id} data-op={ev.op}>
        {[ev.at, labels[ev.op] || ev.op, ev.author, hints.get(ev.id)]
          .filter(Boolean)
          .join(" · ")}
      </option>
    ));
  }, [events, formatDate, lang]);
  // Project and encode the chosen comparison once per saved input.
  // Rule, note and step drafts change independently of these facts.
  const { selected, value, before, preview, exact, original, replacement } =
    useMemo(() => {
      const selected = events?.find((e) => e.id === eventId);
      const value = selected?.fields[field];
      const current =
        field === "decision"
          ? { state: task.state, completed_at: task.completed_at }
          : (task[field as keyof Task] ?? null);
      const describe = (v: unknown) =>
        scheduleLabel(field, v, formatDate, zone, t) ??
        displayValue(field, v, t, categories);
      const before = field ? describe(current) : "";
      const preview = selected && field ? describe(value) : "";
      const original = field ? JSON.stringify(current) : "";
      const replacement = field ? JSON.stringify(value) : "";
      const exact =
        original !== replacement &&
        categoryKey(before) === categoryKey(preview);
      return { selected, value, before, preview, exact, original, replacement };
    }, [events, eventId, field, task, categories, formatDate, zone, lang]);
  const { id, version } = task;
  useEffect(() => {
    let active = true;
    void call<{ events: EventRecord[]; task_version: string }>("history", {
      ...scopeOwner(snapshot),
      id,
    }).then(
      (result) => {
        if (!active) return;
        if (result.task_version !== version) {
          setError(
            t(
              "任务已更新，正在重新核对详情。",
              "This task changed. Checking its details again.",
            ),
          );
          updateTask();
          return;
        }
        setEvents(result.events);
      },
      (e) => {
        if (!active) return;
        const message = errorMessage(e);
        if (message === "workspace_changed") {
          setError(
            t(
              "工作区已切换，请重新打开任务。",
              "Workspace changed. Reopen the task.",
            ),
          );
          updateTask();
        } else setError(message);
      },
    );
    return () => {
      active = false;
    };
  }, [id, version, attempt]);
  if (error)
    return (
      <div role="alert" className="error line">
        {error}
        <button
          type="button"
          onClick={() => {
            setError("");
            retry((x) => x + 1);
          }}
        >
          {t("重试", "Retry")}
        </button>
      </div>
    );
  if (!events || !activity)
    return (
      <p className="meta" role="status">
        {t("正在读取历史…", "Loading history…")}
      </p>
    );
  const labels = historyLabels(t);
  // Bind just the referenced names shown in this preview, on activation.
  // Only a group that qualifies the displayed list belongs to the gesture.
  const reviewedNames = () => {
    if (field === "list_id" && typeof value === "string")
      return { [value]: categories.lists.get(value)!.name };
    if (field === "tag_ids" && Array.isArray(value))
      return Object.fromEntries(
        value.map((id) => [id, categories.tags.get(id)!.name]),
      );
  };
  // Recovery replaces the entire effective set. Include tags that will
  // disappear as well as the historical targets, binding the shown labels.
  const involvedTags =
    field === "tag_ids" && Array.isArray(value)
      ? new Set<string>([...task.tag_ids, ...value])
      : undefined;
  const reviewedTags = () =>
    involvedTags &&
    Object.fromEntries(
      Array.from(involvedTags, (id) => [id, tagEvidence(id)!]),
    );
  const unavailable =
    field === "list_id" &&
    typeof value === "string" &&
    categories.lists.get(value)?.deleted !== false
      ? t(
          "原清单已不可用。请在详情中重新选择清单。",
          "The original list is unavailable. Choose a list in task details.",
        )
      : involvedTags &&
          Array.from(involvedTags).some((id) => !tagLabels.has(id))
        ? t(
            "有标签已不可用。请在详情中重新选择标签。",
            "A tag is unavailable. Choose tags in task details.",
          )
        : "";
  return (
    <div className="section-body">
      {stale && (
        <p role="status" className="meta">
          {t(
            "任务已更新。请重新打开任务后再恢复字段。",
            "The task changed. Reopen it before restoring a field.",
          )}
        </p>
      )}
      {Object.entries(task.conflicts ?? {}).map(([k, v]) => (
        <ConflictValues
          key={k}
          field={k}
          values={v}
          categories={categories}
          format={formatDate}
          zone={zone}
          step={stepLabels.get(k)}
        />
      ))}
      <label>
        {t("变更记录", "Activity")}
        <select
          {...eventSelect}
          onChange={(e) => {
            setEventId(e.target.value);
            setField("");
          }}
        >
          <option value="">{t("选择变更", "Choose a change")}</option>
          {activity}
        </select>
      </label>
      {selected && (
        <>
          {selected.initial_fields_unavailable && (
            <p className="meta" role="status">
              {t(
                "无法确认此旧记录的部分初始值，仅可恢复下方列出的字段。",
                "Some initial values in this earlier record could not be verified. Only the fields listed below can be restored.",
              )}
            </p>
          )}
          <label>
            {t("字段", "Field")}
            <select {...fieldSelect} onChange={(e) => setField(e.target.value)}>
              <option value="">{t("选择字段", "Choose a field")}</option>
              {Object.keys(selected.fields ?? {})
                .filter((k) =>
                  [
                    "title",
                    "notes",
                    "priority",
                    "list_id",
                    "planned_date",
                    "due",
                    "reminder",
                    "decision",
                    "tag_ids",
                    "recurrence",
                  ].includes(k),
                )
                .map((k) => (
                  <option key={k} value={k}>
                    {labels[k] || k}
                  </option>
                ))}
            </select>
          </label>
          {field && (
            <div className="history-compare">
              <div>
                <b>
                  {stale
                    ? t("上次读取", "Last read")
                    : t("当前已保存", "Currently saved")}
                </b>
                <div className="history-current">{before}</div>
              </div>
              <div>
                <b>{t("恢复为", "Restore to")}</b>
                <pre>{preview}</pre>
              </div>
            </div>
          )}
          <details
            className="technical history-facts"
            key={JSON.stringify([eventId, field])}
            open={!!exact}
          >
            <summary>{t("原始记录", "Original record")}</summary>
            <div>
              {selected.at} · {selected.author} · {eventId}
            </div>
            {field && (
              <>
                <div>
                  {t("已保存", "Saved")} <code>{original}</code>
                </div>
                <div>
                  {t("恢复为", "Restore to")} <code>{replacement}</code>
                </div>
              </>
            )}
          </details>
          {field && (
            <>
              {unavailable ? (
                <p role="status" className="meta">
                  {unavailable}
                </p>
              ) : (
                !stale && (
                  <>
                    {discardWarning}
                    <button
                      type="button"
                      {...guard(
                        () => [
                          target,
                          version,
                          eventId,
                          field,
                          preview,
                          before,
                          involvedTags && JSON.stringify(reviewedTags()),
                          field === "list_id" &&
                          typeof value === "string" &&
                          value !== task.list_id
                            ? targets.get(value)
                            : undefined,
                          !!discardWarning,
                        ],
                        () =>
                          restore(
                            eventId,
                            field,
                            value,
                            reviewedNames(),
                            reviewedTags(),
                          ),
                      )}
                    >
                      <RotateCcw size={15} />
                      {discardWarning
                        ? t(
                            "放弃草稿并恢复此字段",
                            "Discard drafts and restore this field",
                          )
                        : t("恢复此字段", "Restore this field")}
                    </button>
                  </>
                )
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
