import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CheckCheck,
  ListChecks,
  Star,
  RotateCcw,
  SlidersHorizontal,
  Search,
  AlertCircle,
  GripVertical,
} from "lucide-react";
import { taskTarget, useActivation } from "./activation";
import { rowHints, useCategoryLabels } from "./category-labels";
import {
  Picker,
  ActionCheckbox,
  DraftChoice,
  useDraftInput,
  useDraftSelect,
} from "./controls";
import {
  available,
  type ListWrite,
  dueDay,
  useClock,
  useDate,
  useText,
  type Category,
  type Query,
  type WorkspaceMeta,
  type Task,
} from "./model";

function useFilterChoices(categories: Category[], selected?: string[]) {
  return useMemo(() => {
    const items = available(categories);
    if (!selected?.length) return { items, active: [], missing: false };
    const ids = new Set(items.map((item) => item.id));
    const active = selected.filter((id) => ids.has(id));
    return { items, active, missing: active.length !== selected.length };
  }, [categories, selected]);
}

// Both an empty date and a partially cleared date serialize to "". Keep
// querying with the last applied bound until the user finishes or clears it.
function DateBound({
  label,
  applied,
  change,
}: {
  label: string;
  applied?: string;
  change: (date?: string) => void;
}) {
  const t = useText();
  const input = useDraftInput(applied ?? "");
  const [partial, setPartial] = useState(false);
  const read = (field: HTMLInputElement) => {
    const incomplete = !field.validity.valid;
    setPartial(incomplete);
    const date = field.value || undefined;
    if (!incomplete && date !== applied) change(date);
  };
  return (
    <label>
      {label}
      <input
        type="date"
        {...input}
        aria-label={label}
        aria-invalid={partial}
        onChange={(event) => read(event.currentTarget)}
        // Clearing the last segment may not change the serialized value.
        onKeyUp={(event) => read(event.currentTarget)}
        onBlur={(event) => read(event.currentTarget)}
      />
      {partial && (
        <small role="status">
          {applied
            ? t(
                `日期未填完整，仍按 ${applied} 筛选`,
                `Incomplete date. Still using ${applied}.`,
              )
            : t(
                "日期未填完整，此条件尚未生效",
                "Incomplete date. This bound is not applied.",
              )}
        </small>
      )}
    </label>
  );
}

export function Filters({
  data,
  filters,
  set,
  list,
  calendar,
}: {
  data: WorkspaceMeta;
  filters: Query;
  set: (q: Query) => void;
  list?: string;
  calendar?: boolean;
}) {
  const t = useText(),
    [expanded, setExpanded] = useState(false);
  const { switching } = useClock();
  const [dateReset, resetDates] = useState(0);
  const searchInput = useDraftInput(filters.text || "");
  const stateSelect = useDraftSelect(filters.state || "all");
  const dimensionSelect = useDraftSelect(filters.dimension || "planned");
  const update = (patch: Query) => set({ ...filters, ...patch });
  const labels = useCategoryLabels();
  const tags = filters.tag_ids || [];
  // A specific list overrides the global list filter. Do not change the
  // dormant selection when clearing unavailable tags on that page.
  const lists = useFilterChoices(
    data.lists,
    list ? undefined : filters.list_ids,
  );
  const tagChoices = useFilterChoices(data.tags, filters.tag_ids);
  return (
    <div className="filters" inert={switching}>
      <div className="filter-bar">
        <label className="search-box">
          <Search size={16} />
          <input
            type="search"
            aria-label={t("搜索任务", "Search tasks")}
            {...searchInput}
            onChange={(e) => update({ text: e.target.value })}
            placeholder={t("搜索任务…", "Search tasks…")}
          />
        </label>
        <button
          className={expanded ? "active" : ""}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <SlidersHorizontal size={15} />
          {t("筛选", "Filters")}
        </button>
      </div>
      {(lists.missing || tagChoices.missing) && (
        <div className="inline wrap" role="status">
          <span className="meta">
            {lists.missing && tagChoices.missing
              ? t(
                  "筛选中的部分清单和标签已失效。",
                  "Some filtered lists and tags are unavailable.",
                )
              : lists.missing
                ? t("筛选中的清单已失效。", "A filtered list is unavailable.")
                : t("筛选中的标签已失效。", "A filtered tag is unavailable.")}
          </span>
          <button
            type="button"
            className="link"
            onClick={() =>
              update({
                ...(lists.missing ? { list_ids: lists.active } : {}),
                ...(tagChoices.missing ? { tag_ids: tagChoices.active } : {}),
              })
            }
          >
            {t("移除失效条件", "Remove unavailable filters")}
          </button>
        </div>
      )}
      {expanded && (
        <div className="filter-options">
          {!list && (
            <Picker
              label={t("清单筛选", "Filter lists")}
              empty={t("全部清单", "All lists")}
              items={lists.items}
              labels={labels.lists}
              selected={filters.list_ids || []}
              change={(ids) => update({ list_ids: ids })}
              multiple
              clearLabel={t("全部清单", "All lists")}
            />
          )}
          <div className="filter-tag">
            <Picker
              label={t("标签筛选", "Filter tags")}
              empty={t("不限标签", "Any tag")}
              items={tagChoices.items}
              labels={labels.tags}
              selected={tags}
              change={(ids) => update({ tag_ids: ids })}
              multiple
              clearLabel={t("不限标签", "Any tag")}
            >
              {tags.length >= 2 && (
                <div className="radio-group">
                  {(["any", "all"] as const).map((mode) => (
                    <label className="check" key={mode}>
                      <DraftChoice
                        type="radio"
                        name="tag-match"
                        checked={(filters.tag_mode || "any") === mode}
                        onChange={() => update({ tag_mode: mode })}
                      />
                      {mode === "any"
                        ? t("任意一个", "Match any")
                        : t("全部满足", "Match all")}
                    </label>
                  ))}
                </div>
              )}
            </Picker>
            {tags.length >= 2 && (
              <small>
                {tags.length} ·{" "}
                {filters.tag_mode === "all"
                  ? t("全部满足", "Match all")
                  : t("任意一个", "Match any")}
              </small>
            )}
          </div>
          <select
            aria-label={t("完成状态", "Task state")}
            {...stateSelect}
            onChange={(e) => update({ state: e.target.value })}
          >
            <option value="all">{t("全部状态", "Any status")}</option>
            <option value="open">{t("待完成", "Open")}</option>
            <option value="completed">{t("已完成", "Completed")}</option>
          </select>
          {!calendar && (
            <select
              aria-label={t("筛选日期维度", "Filter date dimension")}
              {...dimensionSelect}
              onChange={(e) =>
                update({ dimension: e.target.value as Query["dimension"] })
              }
            >
              <option value="planned">
                {t("按计划日期", "By planned date")}
              </option>
              <option value="due">{t("按截止日期", "By due date")}</option>
            </select>
          )}
          <DateBound
            key={"from-" + dateReset}
            label={t("从", "From")}
            applied={filters.from}
            change={(from) => update({ from })}
          />
          <DateBound
            key={"to-" + dateReset}
            label={t("至", "Through")}
            applied={filters.to}
            change={(to) => update({ to })}
          />
          <button
            className="link"
            onClick={() => {
              resetDates((current) => current + 1);
              set(list ? { list_ids: filters.list_ids } : {});
            }}
          >
            {t("清除附加筛选", "Clear filters")}
          </button>
        </div>
      )}
    </div>
  );
}

type Props = {
  rows: Task[];
  data: WorkspaceMeta;
  query: Query;
  list?: string;
  sort: string;
  failed: boolean;
  choiceVersion?: string | null;
  setSort: (s: string, version: string | null) => void;
  canMove: boolean;
  selected: ReadonlyMap<string, "checking" | "selected">;
  select: (task: Task, checked: boolean) => void;
  open: (t: Task) => void;
  write: (op: ListWrite, input: Record<string, unknown>) => Promise<void>;
  ready: boolean;
};
export function TaskList({
  rows,
  data,
  query,
  list,
  sort,
  failed,
  choiceVersion,
  setSort,
  canMove,
  selected,
  select,
  open,
  write,
  ready,
}: Props) {
  const t = useText(),
    format = useDate(),
    [selection, setSelection] = useState(false);
  const { lists, tags, targets, review } = useCategoryLabels();
  const hints = useMemo(
    () =>
      rowHints(rows, (task) =>
        [
          task.unassigned ? "" : task.list_id,
          task.planned_date,
          dueDay(task),
          task.due_minute,
          task.title,
        ].join("\0"),
      ),
    [rows],
  );
  const container = useRef<HTMLDivElement>(null);
  const pendingMove = useRef<{ id: string; from: number; to: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    const moved = pendingMove.current;
    if (!moved) return;
    pendingMove.current = null;
    if (rows[moved.to]?.id !== moved.id || !canMove) return;
    // Animate only the moved label after the projected order arrives. The
    // clickable controls stay in their final positions throughout the move.
    const row = container.current?.children[moved.to];
    if (matchMedia("(prefers-reduced-motion: no-preference)").matches) {
      const distance = moved.to > moved.from ? -10 : 10;
      row?.querySelector(".task-content strong")?.animate(
        [
          { transform: `translateY(${distance}px)`, opacity: 0.55 },
          { transform: "none", opacity: 1 },
        ],
        { duration: 170, easing: "ease-out" },
      );
    }
  }, [rows]);
  const shared = data.views.find((v) => v.id === list);
  // null is an explicit precondition: this window saw no shared view.
  const expectedVersion = shared?.version ?? null;
  const sortSelect = useRef<HTMLSelectElement>(null);
  const displayed = useRef({ sort, version: expectedVersion });
  useLayoutEffect(() => {
    const select = sortSelect.current;
    if (!select) return;
    // The shared order can change *during* input. Until change consumes
    // the native choice, preserve both it and the version the user saw.
    if (select.value !== displayed.current.sort && select.value !== sort)
      return;
    if (select.value !== sort) select.value = sort;
    displayed.current = { sort, version: expectedVersion };
  }, [sort, expectedVersion, list, data.workspace_id, data.writer_id]);
  const savedSort = shared?.sort || shared?.base?.sort || "created";
  const reviewSort =
    choiceVersion !== undefined &&
    choiceVersion !== expectedVersion &&
    sort !== savedSort;
  const savedLabel =
    savedSort === "manual"
      ? t("手动排序", "Manual order")
      : savedSort === "due"
        ? t("截止日期", "Due date")
        : t("创建顺序", "Created order");
  const listName = list ? targets.get(list) : undefined;
  // Keep only the pressed grip available to the browser while stale rows
  // are inert. A provisional drag can never commit until the read succeeds.
  const [grip, setGrip] = useState<string>();
  const drag = useRef<{
    from: number;
    rows: Task[];
    over?: number;
    list: string;
    name?: string;
    changed: boolean;
    started: boolean;
    workspace: string;
    writer: string;
    version: string | null;
    events: AbortController;
  } | null>(null);
  const releaseDrag = () => {
    if (!drag.current) return;
    setGrip(undefined);
    drag.current.events.abort();
    drag.current = null;
  };
  useLayoutEffect(() => releaseDrag, []);
  const begin = (from: number) => {
    releaseDrag();
    if (!ready || !canMove || !list) return;
    setGrip(rows[from].id);
    const events = new AbortController();
    const start = (drag.current = {
      from,
      rows,
      list,
      name: listName,
      changed: false,
      started: false,
      workspace: data.workspace_id,
      writer: data.writer_id,
      version: expectedVersion,
      events,
    });
    // Browsers cancel the pointer stream when native dragging takes over.
    // Before that handoff, a click or cancelled press must not arm a drag.
    const options = { signal: events.signal, capture: true };
    window.addEventListener("pointerup", releaseDrag, options);
    window.addEventListener(
      "pointercancel",
      () => {
        if (!start.started) releaseDrag();
      },
      options,
    );
    window.addEventListener("pointerdown", releaseDrag, options);
    window.addEventListener("blur", releaseDrag, { signal: events.signal });
    window.addEventListener("dragend", releaseDrag, options);
  };
  const move = (from: number, to: number, version = expectedVersion) => {
    if (
      !ready ||
      !canMove ||
      !list ||
      to < 0 ||
      to >= rows.length ||
      from === to
    )
      return;
    const order = rows.map((x) => x.id);
    const [id] = order.splice(from, 1);
    order.splice(to, 0, id);
    pendingMove.current = { id, from, to };
    clearInterruption();
    void write("reorder", {
      list_id: list,
      order,
      expected_version: version,
      ...review(list),
      expected_titles: {
        [id]: rows[from].title,
        [rows[to].id]: rows[to].title,
      },
    });
  };
  const inTrash = query.view === "trash";
  const { guard, checkbox, interruption, interrupt, clearInterruption } =
    useActivation(undefined, container);
  useLayoutEffect(() => {
    const start = drag.current;
    if (!start || start.changed) return;
    // A visible change and reversal is still a change to this gesture.
    if (
      failed ||
      !canMove ||
      start.list !== list ||
      start.workspace !== data.workspace_id ||
      start.writer !== data.writer_id ||
      start.name !== listName ||
      start.version !== expectedVersion ||
      (ready &&
        rows !== start.rows &&
        (rows.length !== start.rows.length ||
          rows[start.from]?.title !== start.rows[start.from].title ||
          (start.over !== undefined &&
            rows[start.over]?.title !== start.rows[start.over].title) ||
          rows.some((row, index) => row.id !== start.rows[index].id)))
    )
      start.changed = true;
  }, [
    list,
    data.workspace_id,
    data.writer_id,
    listName,
    ready,
    rows,
    canMove,
    failed,
    expectedVersion,
  ]);
  const rowContext = (task: Task) => ({
    id: task.id,
    expected_version: task.version,
    ...review(task.list_id),
    expected_query: query,
  });
  return (
    <section className="task-section">
      {/* A query can overtake the directory during native select input.
          Keep local choices mounted and focused. Only rows and writes wait. */}
      <div className="list-tools">
        <h2>
          {t("任务", "Tasks")} <small>{ready ? rows.length : "…"}</small>
        </h2>
        <div className="inline wrap">
          <button
            className="subtle"
            aria-pressed={selection}
            onClick={() => setSelection(!selection)}
          >
            <CheckCheck size={16} />
            {selection ? t("完成选择", "Done selecting") : t("选择", "Select")}
          </button>
          <select
            className="sort"
            aria-label={t("排序方式", "Sort order")}
            key={JSON.stringify([data.workspace_id, data.writer_id, list])}
            defaultValue={sort}
            ref={sortSelect}
            onChange={(e) => setSort(e.target.value, displayed.current.version)}
          >
            <option value="created">{t("创建顺序", "Created order")}</option>
            <option value="due">{t("截止日期", "Due date")}</option>
            {list && (
              <option value="manual">{t("手动排序", "Manual order")}</option>
            )}
          </select>
          {list && (
            <button
              className="subtle"
              disabled={failed}
              {...guard(
                () => [
                  data.workspace_id,
                  data.writer_id,
                  list,
                  listName,
                  sort,
                  expectedVersion,
                  reviewSort,
                ],
                () =>
                  void write("save_view", {
                    list_id: list,
                    sort,
                    expected_version: expectedVersion,
                    ...review(list),
                  }),
              )}
            >
              {reviewSort
                ? t("确认保存排序", "Confirm save sort")
                : t("保存排序", "Save sort")}
            </button>
          )}
        </div>
      </div>
      {interruption}
      {reviewSort && (
        <p role="status" className="meta">
          {t(
            `共享排序已更新为${savedLabel}。请核对后再保存当前选择。`,
            `Shared sorting changed to ${savedLabel}. Review before saving your choice.`,
          )}
        </p>
      )}
      {shared && Object.keys(shared.conflicts || {}).length > 0 && (
        <details className="conflict">
          <summary>
            {t("共享排序有多个版本", "Multiple versions of the shared order")}
          </summary>
          <pre>{JSON.stringify(shared.conflicts, null, 2)}</pre>
        </details>
      )}
      {sort === "manual" && ready && !canMove && (
        <p className="meta">
          {shared?.sort && shared.sort !== "manual"
            ? t("保存手动排序后可移动任务。", "Save manual sort to move tasks.")
            : t(
                "清除附加筛选可移动任务。",
                "Clear additional filters to move tasks.",
              )}
        </p>
      )}
      {/* Keep the scroll geometry during a refresh without leaving the
          preceding revision's controls available to the mouse or keyboard. */}
      <div
        className="tasks"
        ref={container}
        hidden={failed}
        inert={!ready && !grip}
        aria-busy={!ready}
      >
        {rows.map((task, i) => {
          const description = "task-meta-" + task.id;
          const done = task.state === "completed";
          const due = dueDay(task);
          const ids = task.tag_ids || [];
          const target = () => [
            data.workspace_id,
            data.writer_id,
            ...taskTarget(task, targets.get(task.list_id)),
          ];
          const moveButton = (to: number) =>
            guard(
              () => [
                ...target(),
                list,
                expectedVersion,
                rows[to]?.id,
                rows[to]?.title,
              ],
              () => move(i, to),
            );
          return (
            <div
              key={task.id}
              inert={!ready && grip !== undefined && grip !== task.id}
              className={"task-row " + (done ? "done" : "")}
              onDragOver={(e) => {
                const start = drag.current;
                if (ready && canMove && start?.started) {
                  start.over = i;
                  e.preventDefault();
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                const start = drag.current;
                releaseDrag();
                const id = e.dataTransfer.getData(
                  "application/x-listcove-task",
                );
                if (!start?.started || start.rows[start.from].id !== id) return;
                if (
                  start.changed ||
                  !ready ||
                  !canMove ||
                  start.rows[i]?.id !== task.id ||
                  start.rows[i].title !== task.title
                )
                  return interrupt();
                // A workspace refresh while dragging must not advance the
                // precondition to a version the user did not start from.
                move(start.from, i, start.version);
              }}
            >
              {selection && (
                <ActionCheckbox
                  inert={!ready}
                  aria-label={t("选择任务", "Select task") + " " + task.title}
                  aria-describedby={description}
                  checked={selected.has(task.id)}
                  disabled={selected.get(task.id) === "checking"}
                  {...checkbox(
                    () => [...target(), task.version, selected.has(task.id)],
                    () => select(task, !selected.has(task.id)),
                    () => !ready,
                  )}
                />
              )}
              {inTrash ? (
                <button
                  inert={!ready}
                  className="icon"
                  title={t("恢复", "Restore")}
                  aria-label={t("恢复任务", "Restore task")}
                  aria-describedby={"task-entry-" + task.id}
                  {...guard(
                    () => [...target(), task.version],
                    () => void write("restore_task", rowContext(task)),
                    () => !ready,
                  )}
                >
                  <RotateCcw size={18} />
                </button>
              ) : (
                <button
                  inert={!ready}
                  className={"toggle-complete " + (done ? "checked" : "")}
                  aria-describedby={description}
                  aria-label={
                    (done ? t("重新打开", "Reopen") : t("完成", "Complete")) +
                    " " +
                    task.title
                  }
                  {...guard(
                    () => [
                      ...target(),
                      done,
                      task.completed_at,
                      JSON.stringify(task.conflicts?.decision),
                    ],
                    () =>
                      void write("set_task_completed", {
                        ...rowContext(task),
                        completed: !done,
                      }),
                    () => !ready,
                  )}
                >
                  <span className="completion-mark">
                    <Check size={13} strokeWidth={3} />
                  </span>
                </button>
              )}
              <button
                inert={!ready}
                id={"task-entry-" + task.id}
                className="task-content"
                disabled={inTrash}
                onClick={() => ready && open(task)}
              >
                <strong>{task.title}</strong>
                <span className="task-meta" id={description}>
                  {!list && (
                    <span>
                      {task.unassigned
                        ? t("未归属清单", "Unassigned")
                        : (lists.get(task.list_id) ??
                          t("正在核对清单…", "Checking list…"))}
                    </span>
                  )}
                  {hints.has(task.id) && <span>{hints.get(task.id)}</span>}
                  {task.planned_date && (
                    <span>
                      {t("计划", "Planned")} {format(task.planned_date)}
                    </span>
                  )}
                  {due && (
                    <span>
                      {t("截止", "Due")} {format(due)}
                      {task.due_minute && " " + task.due_minute}
                    </span>
                  )}
                  {ids.map((id) =>
                    tags.has(id) ? (
                      <span className="tag" key={id}>
                        #{tags.get(id)}
                      </span>
                    ) : null,
                  )}
                  {Object.keys(task.conflicts || {}).length > 0 && (
                    <span className="inline">
                      <AlertCircle size={13} />
                      {t("有冲突待处理", "Review conflicts")}
                    </span>
                  )}
                </span>
              </button>
              {!inTrash && (
                <button
                  inert={!ready}
                  className={
                    "icon star " +
                    (task.priority === "important" ? "marked" : "")
                  }
                  aria-label={
                    t("标记重要", "Mark important") + " " + task.title
                  }
                  aria-pressed={task.priority === "important"}
                  aria-describedby={description}
                  {...guard(
                    () => [
                      ...target(),
                      task.priority,
                      JSON.stringify(task.conflicts?.priority),
                    ],
                    () =>
                      void write("update_task", {
                        ...rowContext(task),
                        priority:
                          task.priority === "important"
                            ? "normal"
                            : "important",
                      }),
                    () => !ready,
                  )}
                >
                  <Star size={17} />
                </button>
              )}
              {canMove && (
                <div className="move-buttons">
                  <span
                    draggable
                    onPointerDown={(e) => {
                      if (e.button === 0 && e.isPrimary) begin(i);
                    }}
                    onDragStart={(e) => {
                      const start = drag.current;
                      if (
                        !start ||
                        start.started ||
                        start.changed ||
                        !canMove ||
                        start.from !== i ||
                        start.rows[i]?.id !== task.id
                      ) {
                        e.preventDefault();
                        releaseDrag();
                        return interrupt();
                      }
                      start.started = true;
                      e.dataTransfer.setData(
                        "application/x-listcove-task",
                        task.id,
                      );
                    }}
                    title={t("拖动排序", "Drag to reorder")}
                  >
                    <GripVertical size={15} />
                  </span>
                  <button
                    inert={!ready}
                    className="icon"
                    aria-label={t("上移", "Move up") + " " + task.title}
                    aria-describedby={description}
                    disabled={i === 0}
                    {...moveButton(i - 1)}
                  >
                    <ArrowUp size={14} />
                  </button>
                  <button
                    inert={!ready}
                    className="icon"
                    aria-label={t("下移", "Move down") + " " + task.title}
                    aria-describedby={description}
                    disabled={i === rows.length - 1}
                    {...moveButton(i + 1)}
                  >
                    <ArrowDown size={14} />
                  </button>
                </div>
              )}
            </div>
          );
        })}
        {ready && !rows.length && (
          <div className="empty empty-tasks">
            <div className="empty-icon">
              <ListChecks size={29} />
            </div>
            {query.view === "unassigned" && !!query.list_ids?.length ? (
              <p>
                {t(
                  "指定清单会隐藏未归属的任务。请在「筛选」中选择「全部清单」。",
                  "Filtering by list hides unassigned tasks. Choose “All lists” in Filters to include them.",
                )}
              </p>
            ) : (
              <h3>{t("此视图暂无任务", "No tasks in this view")}</h3>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
