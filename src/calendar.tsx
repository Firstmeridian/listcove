import { useQueryRead } from "./query-read";
import {
  useCallback,
  useContext,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  type RefObject,
} from "react";
import { CalendarDays, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import {
  dueDay,
  useClock,
  localRead,
  localWrite,
  Preferences,
  useDate,
  useLanguage,
  useText,
  type Query,
  type Task,
} from "./model";

// Keep the automatic selection relative, including when the user switches
// straight to statistics or export before the new clock has returned.
export type FilterScope = Query | { calendarToday: Query } | null;

function bounded(base: Query, lower: string, upper: string): Query | null {
  const from = base.from && base.from > lower ? base.from : lower;
  const to = base.to && base.to < upper ? base.to : upper;
  return from > to ? null : { ...base, from, to };
}

export function resolveScope(scope: FilterScope, today: string) {
  if (!scope || typeof scope !== "object") return null;
  if ("calendarToday" in scope) {
    const base = scope.calendarToday;
    return base && (base.dimension === "planned" || base.dimension === "due")
      ? bounded(base, today, today)
      : null;
  }
  // Earlier builds persisted a disjoint selection as reversed bounds.
  return scope.from && scope.to && scope.from > scope.to ? null : scope;
}

function taskEntry(id: string, query: Query) {
  return `calendar-${query.dimension}-${query.undated ? "undated" : query.from}-${id}`;
}

type Props = {
  base: Query;
  revision: number;
  dialog: { session: number; id?: string; openedFrom?: Query } | null;
  otherModal: boolean;
  refreshing?: { session: number; id: string; version?: string };
  workspaceError: boolean;
  workspaceRetry: RefObject<HTMLButtonElement | null>;
  open: (task: Task, query: Query) => void;
  create: (planned?: string, due?: string) => void;
  scope: (query: FilterScope) => void;
};
export function Calendar({
  base,
  revision,
  open,
  create,
  scope,
  dialog,
  otherModal,
  refreshing,
  workspaceError,
  workspaceRetry,
}: Props) {
  const t = useText(),
    lang = useLanguage(),
    prefs = useContext(Preferences),
    format = useDate();
  const { day: today, switching } = useClock();
  // Persist only explicit choices. Existing saved dates may be hand-picked.
  const [selection, setSelection] = useState(() => {
    const day = localRead<string | null>("calendar.day", null);
    return typeof day === "string" && day
      ? {
          day,
          month: day === "undated" ? localRead("month", "") : day.slice(0, 7),
        }
      : null;
  });
  const day = selection?.day ?? today;
  const month = selection?.month || today.slice(0, 7);
  const selectDay = (day: string) => {
    const nextMonth = day === "undated" ? month : day.slice(0, 7);
    setSelection({ day, month: nextMonth });
    localWrite("calendar.day", day);
    localWrite("month", nextMonth);
  };
  // Opening a task or creating one makes the displayed date an explicit
  // choice. Keep its panel and focus target even if midnight passes.
  const pinDay = () => {
    if (!selection) selectDay(day);
  };
  const [dim, setDim] = useState<"planned" | "due">(() =>
    localRead("calendar.dimension", "planned"),
  );
  // Month arithmetic also operates on pure dates, including skipped days.
  const origin = new Date(month + "-01T00:00:00Z"),
    offset = (origin.getUTCDay() - prefs.week + 7) % 7;
  const end = new Date(origin);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const days = end.getUTCDate();
  const from = month + "-01",
    to = month + "-" + days;
  // null is a known empty intersection. Never send a reversed interval or
  // drop its bounds, which would widen a scoped export or statistics query.
  const query = { ...base, dimension: dim };
  const target =
    day === "undated"
      ? base.from || base.to
        ? null
        : { ...query, undated: true }
      : bounded(query, day, day);
  const filter = selection
    ? target
    : {
        calendarToday: { ...query, today: undefined, timezone: undefined },
      };
  const targetKey = JSON.stringify(filter);
  useEffect(() => {
    scope(filter);
  }, [targetKey]);
  // Choosing another day in this month reuses a single unpaginated query.
  const monthQuery = switching ? null : bounded(query, from, to);
  const monthRead = useQueryRead<{ tasks: Task[] }>(
    "search_tasks",
    monthQuery,
    revision,
  );
  const rows = monthQuery ? monthRead.value?.tasks : [];
  const undated = useQueryRead<{ tasks: Task[] }>(
    "search_tasks",
    !switching && day === "undated" ? target : null,
    revision,
  );
  useEffect(() => {
    localWrite("calendar.dimension", dim);
  }, [dim]);
  const counts = new Map<string, number>(),
    matching: Task[] = [];
  for (const row of rows ?? []) {
    const d = dim === "planned" ? row.planned_date : dueDay(row);
    if (d) counts.set(d, (counts.get(d) || 0) + 1);
    if (d === day) matching.push(row);
  }
  const results = !target
    ? []
    : day === "undated"
      ? undated.value?.tasks
      : rows && matching;
  const read = day === "undated" ? undated : monthRead;
  // An already completed notification query can prove this save. Otherwise
  // wait for a post-close workspace read, then for its matching query.
  const awaiting =
    !!refreshing &&
    (!refreshing.version ||
      !results?.some(
        (row) => row.id === refreshing.id && row.version === refreshing.version,
      ));
  const daily = awaiting ? undefined : results;
  const failed = (awaiting && workspaceError) || !!read.failure;
  const pending = !failed && (awaiting || (!!target && read.pending));
  const returning = useRef<{
    session?: number;
    day: string;
    dimension: Query["dimension"];
    entry: string;
  } | null>(null);
  // A later write (including Save still in transit when Esc closed the
  // dialog) may replace an already focused row. Carry only actual focus
  // across that new read. A user who moved elsewhere keeps their choice.
  const keepFocusedEntry = useCallback(
    (button: HTMLButtonElement | null) => {
      if (!button) return;
      return () => {
        if (button === document.activeElement && !returning.current) {
          returning.current = { day, dimension: dim, entry: button.id };
        }
      };
    },
    [day, dim],
  );
  useLayoutEffect(() => {
    if (dialog || otherModal) {
      const query = dialog?.openedFrom;
      returning.current =
        !otherModal && dialog?.id && query && (query.undated || query.from)
          ? {
              session: dialog.session,
              day: query.undated ? "undated" : (query.from ?? day),
              dimension: query.dimension,
              entry: taskEntry(dialog.id, query),
            }
          : null;
      return;
    }
    const from = returning.current;
    if (!from) return;
    if (
      from.day !== day ||
      from.dimension !== dim ||
      (refreshing &&
        from.session != null &&
        from.session !== refreshing.session)
    ) {
      returning.current = null;
      return;
    }
    const date = document.getElementById("day-" + day);
    const entry = document.getElementById(from.entry);
    const retry =
      awaiting && workspaceError ? workspaceRetry.current : read.retry.current;
    const active = document.activeElement;
    if (
      active &&
      active !== document.body &&
      active !== entry &&
      active !== date &&
      active !== retry
    ) {
      returning.current = null;
      return;
    }
    if (!switching && !failed && !pending) {
      returning.current = null;
      (entry ?? date)?.focus();
      return;
    }
    // Park the keyboard on a stable control while old rows are inert or
    // absent. Retrying the failed read continues the same return. Any other
    // deliberate focus or navigation ends it, even if focus later hits body.
    (retry ?? date)?.focus();
    const leave = (event: Event) => {
      // A modifier alone does not move focus. The next key in a shortcut
      // (for example Tab in Shift+Tab) still signals deliberate navigation.
      if (
        event instanceof KeyboardEvent &&
        ["Shift", "Control", "Alt", "Meta"].includes(event.key)
      )
        return;
      if (
        event.target !== retry ||
        (event instanceof KeyboardEvent &&
          event.key !== "Enter" &&
          event.key !== " ")
      )
        returning.current = null;
    };
    const events = ["focusin", "pointerdown", "keydown"] as const;
    for (const event of events) document.addEventListener(event, leave, true);
    window.addEventListener("blur", leave);
    return () => {
      for (const event of events)
        document.removeEventListener(event, leave, true);
      window.removeEventListener("blur", leave);
    };
  });
  if (switching) return <div className="calendar" inert aria-busy="true" />;
  const shift = (n: number) => {
    const next = new Date(origin);
    next.setUTCMonth(next.getUTCMonth() + n);
    selectDay(next.toISOString().slice(0, 10));
  };
  const weekdays = Array.from({ length: 7 }, (_, i) =>
    new Date(2023, 0, 1 + ((i + prefs.week) % 7)).toLocaleDateString(lang, {
      weekday: "short",
    }),
  );
  return (
    <div className="calendar">
      <div className="calendar-bar">
        <div className="inline">
          <button
            className="icon"
            aria-label={t("上个月", "Previous month")}
            onClick={() => shift(-1)}
          >
            <ChevronLeft />
          </button>
          <h2>
            {origin.toLocaleDateString(lang, {
              timeZone: "UTC",
              month: "long",
              year: "numeric",
            })}
          </h2>
          <button
            className="icon"
            aria-label={t("下个月", "Next month")}
            onClick={() => shift(1)}
          >
            <ChevronRight />
          </button>
        </div>
        <div className="inline wrap">
          <select
            aria-label={t("日期维度", "Date dimension")}
            value={dim}
            onChange={(e) => setDim(e.target.value as typeof dim)}
          >
            <option value="planned">{t("计划日期", "Planned date")}</option>
            <option value="due">{t("截止日期", "Due date")}</option>
          </select>
          <button onClick={() => selectDay(today)}>{t("今天", "Today")}</button>
        </div>
      </div>
      {monthRead.failure}
      <div className="calendar-grid" aria-busy={monthRead.pending}>
        {weekdays.map((d) => (
          <span className="weekday" key={d}>
            {d}
          </span>
        ))}
        {Array.from({ length: offset }, (_, i) => (
          <span className="padding-day" key={"p" + i} />
        ))}
        {Array.from({ length: days }, (_, i) => {
          const d = month + "-" + String(i + 1).padStart(2, "0");
          return (
            <button
              key={d}
              className={"day " + (d === today ? "today" : "")}
              id={"day-" + d}
              aria-label={
                rows ? format(d) + " · " + (counts.get(d) || 0) : format(d)
              }
              aria-pressed={day === d}
              onClick={() => selectDay(d)}
            >
              <b>{i + 1}</b>
              {counts.has(d) && <small>{counts.get(d)}</small>}
            </button>
          );
        })}
      </div>
      <button
        id="day-undated"
        className="link"
        aria-pressed={day === "undated"}
        onClick={() => selectDay("undated")}
      >
        {dim === "planned"
          ? t("无计划日期", "Without a planned date")
          : t("无截止日期", "Without a due date")}
      </button>
      {undated.failure}
      <section className="panel" aria-busy={pending}>
        <div className="section-heading">
          <div key={dim + day}>
            <div className="meta">
              {dim === "planned"
                ? t("计划日期", "Planned date")
                : t("截止日期", "Due date")}
            </div>
            <h2>
              {day === "undated" ? t("未指定日期", "No date") : format(day)}
            </h2>
          </div>
          <button
            onClick={() => {
              pinDay();
              create(
                dim === "planned" && day !== "undated" ? day : undefined,
                dim === "due" && day !== "undated" ? day : undefined,
              );
            }}
          >
            <Plus size={16} />
            {t("添加任务", "Add task")}
          </button>
        </div>
        {daily?.map((task) => (
          <button
            className="calendar-task"
            ref={keepFocusedEntry}
            key={task.id}
            id={target ? taskEntry(task.id, target) : undefined}
            onClick={() => {
              if (!target) return;
              pinDay();
              open(task, target);
            }}
          >
            {task.title}
            {dim === "due" && task.due_minute && (
              <span className="meta"> · {task.due_minute}</span>
            )}
          </button>
        ))}
        {daily?.length === 0 && (
          <div className="empty">
            <CalendarDays size={22} />
            {t("当天没有符合条件的任务", "No matching tasks for this day")}
          </div>
        )}
      </section>
    </div>
  );
}
