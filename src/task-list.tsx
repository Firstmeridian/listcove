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
import { useCategoryLabels } from "./category-labels";
import { describeRows, endpoint, type RowIdentity } from "./row-decisions";
import {
  Picker,
  ActionCheckbox,
  DateInput,
  DraftChoice,
  useDraftInput,
  useDraftSelect,
} from "./controls";
import {
  available,
  type ListWrite,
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
      <DateInput
        emptyText={t("不限", "Any date")}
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

function FilterNames({
  title,
  ids,
  names,
}: {
  title: string;
  ids: string[];
  names: ReadonlyMap<string, string>;
}) {
  if (!ids.length) return null;
  const terms = ids.map((id) => <bdi key={id}>{names.get(id)}</bdi>);
  if (ids.length <= 2)
    return (
      <span>
        {title} {terms}
      </span>
    );
  return (
    <details>
      <summary>
        {title} ({ids.length})
      </summary>
      {terms}
    </details>
  );
}

export function Filters({
  data,
  filters,
  view,
  set,
  list,
  calendar,
}: {
  data: WorkspaceMeta;
  filters: Query;
  view?: string;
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
  function clearFilters() {
    resetDates((current) => current + 1);
    set(list ? { list_ids: filters.list_ids } : {});
  }
  const incompatible =
    filters.state === "completed" &&
    ["important", "planned", "today"].includes(view ?? "");
  const terms = !expanded
    ? [
        filters.state === "completed"
          ? t("已完成", "Completed")
          : filters.state === "open"
            ? t("待完成", "Open")
            : null,
        (filters.from || filters.to) &&
          [
            !calendar &&
              (filters.dimension === "due"
                ? t("截止", "Due")
                : t("计划", "Planned")),
            filters.from && t("自 " + filters.from, "From " + filters.from),
            filters.to && t("至 " + filters.to, "Through " + filters.to),
          ]
            .filter(Boolean)
            .join(" "),
      ].filter(Boolean)
    : [];
  const hasGroups = lists.active.length + tagChoices.active.length > 0;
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
      {!expanded && (terms.length > 0 || hasGroups) && (
        <div className="applied meta">
          {terms.map((term) => (
            <span key={String(term)}>{term}</span>
          ))}
          <FilterNames
            title={t("清单", "Lists")}
            ids={lists.active}
            names={labels.lists}
          />
          <FilterNames
            title={
              tagChoices.active.length < 2
                ? t("标签", "Tag")
                : filters.tag_mode === "all"
                  ? t("全部满足", "Match all")
                  : t("任意一个", "Match any")
            }
            ids={tagChoices.active}
            names={labels.tags}
          />
          <button className="link" onClick={clearFilters}>
            {t("清除附加筛选", "Clear filters")}
          </button>
        </div>
      )}
      {incompatible && (
        <div className="inline wrap meta" role="status">
          {t(
            "此视图只显示待完成任务，与“已完成”条件冲突。",
            "This view only shows open tasks, which excludes completed tasks.",
          )}
          <button className="link" onClick={() => update({ state: "all" })}>
            {t("移除完成状态条件", "Remove status filter")}
          </button>
        </div>
      )}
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
          <button className="link" onClick={clearFilters}>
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
  unavailable: boolean;
  choiceVersion?: string | null;
  setSort: (s: string, version: string | null) => void;
  canMove: boolean;
  selection: boolean;
  setSelection: (active: boolean) => void;
  selected: ReadonlyMap<string, "checking" | "selected">;
  select: (task: Task, checked: boolean, identity: RowIdentity) => void;
  open: (t: Task) => void;
  write: (
    op: ListWrite,
    input: Record<string, unknown>,
    caption?: string,
  ) => Promise<void>;
  ready: boolean;
};
export function TaskList({
  rows,
  data,
  query,
  list,
  sort,
  failed,
  unavailable,
  choiceVersion,
  setSort,
  canMove,
  selection,
  setSelection,
  selected,
  select,
  open,
  write,
  ready,
}: Props) {
  const t = useText(),
    format = useDate();
  const { lists, tags, targets, review } = useCategoryLabels();
  const display = useMemo(() => describeRows(rows), [rows]);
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
    !unavailable &&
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
  // The same press decision protects both move buttons and native dragging.
  // The drop target is unknown at pointerdown. Compare it against the
  // original display as soon as it becomes relevant, and again at drop.
  const moveFacts = (from: number) => [
    data.workspace_id,
    data.writer_id,
    list,
    listName,
    expectedVersion,
    failed,
    canMove,
    display.orderKey(),
    endpoint(display.rows[from]),
  ];
  const [dragging, setDragging] = useState(false);
  const [grip, setGrip] = useState<string>();
  const drag = useRef<{
    from: number;
    initial: typeof display;
    observed: typeof display;
    changedTargets: Set<number>;
    facts: ReturnType<typeof moveFacts>;
    over?: number;
    changed: boolean;
    started: boolean;
    events: AbortController;
  } | null>(null);
  const releaseDrag = () => {
    if (!drag.current) return;
    setGrip(undefined);
    setDragging(false);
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
      initial: display,
      observed: display,
      changedTargets: new Set<number>(),
      facts: moveFacts(from),
      changed: false,
      started: false,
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
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape") releaseDrag();
      },
      options,
    );
  };
  const move = (from: number, to: number) => {
    if (
      !ready ||
      !canMove ||
      !list ||
      !listName ||
      !query.timezone ||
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
      expected_version: expectedVersion,
      ...review(list),
      expected_schedules: {
        timezone: query.timezone,
        items: {
          [id]: display.rows[from].identity,
          [rows[to].id]: display.rows[to].identity,
        },
      },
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
    const current = moveFacts(start.from);
    if (start.facts.some((fact, i) => fact !== current[i])) {
      start.changed = true;
      return;
    }
    if (!ready || start.observed === display) return;
    // A row crossed in transit is not necessarily the final target. Keep
    // invalidations per position, including changes later reversed. The
    // ordered IDs have already been verified for this active drag.
    start.observed = display;
    display.rows.forEach((row, i) => {
      const initial = start.initial.rows[i];
      if (
        initial.task.title !== row.task.title ||
        (initial.identity !== row.identity &&
          JSON.stringify(initial.identity) !== JSON.stringify(row.identity))
      )
        start.changedTargets.add(i);
    });
  });
  const rowContext = (task: Task, identity: RowIdentity) => ({
    expected_row: identity,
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
          {t("任务", "Tasks")}{" "}
          {!unavailable && <small>{ready ? rows.length : "…"}</small>}
        </h2>
        <div className="inline wrap">
          <button
            className="subtle"
            aria-pressed={selection}
            disabled={unavailable}
            onClick={() => setSelection(!selection)}
          >
            <CheckCheck size={16} />
            {selection ? t("完成选择", "Done selecting") : t("选择", "Select")}
          </button>
          <select
            className="sort"
            disabled={unavailable}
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
              disabled={failed || unavailable}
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
      {!unavailable &&
        shared &&
        Object.keys(shared.conflicts || {}).length > 0 && (
          <details className="conflict">
            <summary>
              {t("共享排序有多个版本", "Multiple versions of the shared order")}
            </summary>
            <pre>{JSON.stringify(shared.conflicts, null, 2)}</pre>
          </details>
        )}
      {!unavailable && sort === "manual" && ready && !canMove && (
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
        data-keep-entry=""
        ref={container}
        hidden={failed}
        inert={!ready && !grip}
        aria-busy={!ready}
      >
        {display.rows.map(({ task, schedule, identity }, i) => {
          const description = "task-meta-" + task.id;
          const done = task.state === "completed";
          const {
            planned_date: planned,
            due_day: due,
            due_minute: minute,
          } = schedule;
          const ids = task.tag_ids || [];
          const target = () => [
            data.workspace_id,
            data.writer_id,
            ...taskTarget(task, targets.get(task.list_id)),
            JSON.stringify(identity),
          ];
          const moveButton = (to: number) =>
            guard(
              () => [...moveFacts(i), endpoint(display.rows[to])],
              () => move(i, to),
              () => !ready,
            );
          return (
            <div
              key={task.id}
              data-drop-target={dragging && grip !== task.id ? true : undefined}
              className={"task-row " + (done ? "done" : "")}
              onDragOver={(e) => {
                const start = drag.current;
                if (canMove && start?.started) {
                  start.over = i;
                  // A provisional hit is allowed while the query is pending.
                  // Only a real drop on a verified row can commit.
                  e.preventDefault();
                }
              }}
              onDragLeave={() => {
                const start = drag.current;
                if (start?.over === i) start.over = undefined;
              }}
              onDrop={(e) => {
                e.preventDefault();
                const start = drag.current;
                releaseDrag();
                const id = e.dataTransfer.getData(
                  "application/x-listcove-task",
                );
                if (
                  !start?.started ||
                  start.initial.rows[start.from].task.id !== id
                )
                  return;
                if (
                  start.changed ||
                  !ready ||
                  !canMove ||
                  start.over !== i ||
                  start.changedTargets.has(i) ||
                  endpoint(start.initial.rows[i]) !== endpoint(display.rows[i])
                )
                  return interrupt();
                move(start.from, i);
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
                    () => select(task, !selected.has(task.id), identity),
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
                    () =>
                      void write(
                        "restore_task",
                        rowContext(task, identity),
                        task.title,
                      ),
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
                      void write(
                        "set_task_completed",
                        {
                          ...rowContext(task, identity),
                          completed: !done,
                        },
                        task.title,
                      ),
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
                aria-haspopup={ready && !inTrash ? "dialog" : undefined}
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
                  {identity && "code" in identity && (
                    <span>{identity.code}</span>
                  )}
                  {planned && (
                    <span>
                      {t("计划", "Planned")} {format(planned)}
                    </span>
                  )}
                  {due && (
                    <span>
                      {t("截止", "Due")} {format(due)}
                      {minute && " " + minute}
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
                      void write(
                        "update_task",
                        {
                          ...rowContext(task, identity),
                          priority:
                            task.priority === "important"
                              ? "normal"
                              : "important",
                        },
                        task.title,
                      ),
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
                    inert={!ready && grip !== task.id}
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
                        start.initial.rows[i]?.task.id !== task.id
                      ) {
                        e.preventDefault();
                        releaseDrag();
                        return interrupt();
                      }
                      start.started = true;
                      setDragging(true);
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
        {!unavailable && ready && !rows.length && (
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
              <h3>
                {query.text?.trim()
                  ? t("没有匹配的搜索结果", "No matching search results")
                  : query.from ||
                      query.to ||
                      query.tag_ids?.length ||
                      (!list && query.list_ids?.length) ||
                      (query.state && query.state !== "all")
                    ? t(
                        "没有符合筛选条件的任务",
                        "No tasks match these filters",
                      )
                    : query.view === "all" && !list
                      ? t(
                          "还没有任务，输入标题即可添加",
                          "No tasks yet. Enter a title to add one.",
                        )
                      : t("此视图暂无任务", "No tasks in this view")}
              </h3>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
