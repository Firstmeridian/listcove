import { useContext, useState, useEffect } from "react";
import { CalendarDays, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import {
  call,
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

type Props = {
  base: Query;
  revision: number;
  open: (task: Task, query: Query) => void;
  create: (planned?: string, due?: string) => void;
  error: (message: string) => void;
  scope: (query: Query | null) => void;
};
// A new filter or date dimension must never expose the previous query's actions.
function useCalendarTasks(
  query: Query | null,
  revision: number,
  error: Props["error"],
) {
  const [result, setResult] = useState<{ key: string; tasks: Task[] } | null>(
    null,
  );
  const key = JSON.stringify([revision, query]);
  useEffect(() => {
    if (!query) {
      setResult(null);
      return;
    }
    let live = true;
    void call<{ tasks: Task[] }>("search_tasks", query)
      .then(({ tasks }) => {
        if (live) setResult({ key, tasks });
      })
      .catch((e) => {
        if (live) {
          setResult({ key, tasks: [] });
          error(String(e));
        }
      });
    return () => {
      live = false;
    };
  }, [key]);
  return result?.key === key ? result.tasks : null;
}

export function Calendar({
  base,
  revision,
  open,
  create,
  error,
  scope,
}: Props) {
  const t = useText(),
    lang = useLanguage(),
    prefs = useContext(Preferences),
    format = useDate();
  const { day: today } = useClock();
  const [month, setMonth] = useState(() =>
      localRead("month", today.slice(0, 7)),
    ),
    [day, setDay] = useState(() => localRead("calendar.day", today));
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
  const bounded = (lower: string, upper: string): Query | null => {
    const from = base.from && base.from > lower ? base.from : lower;
    const to = base.to && base.to < upper ? base.to : upper;
    return from > to ? null : { ...base, dimension: dim, from, to };
  };
  const target =
    day === "undated"
      ? base.from || base.to
        ? null
        : { ...base, dimension: dim, undated: true }
      : bounded(day, day);
  const targetKey = JSON.stringify(target);
  useEffect(() => {
    scope(target);
  }, [targetKey]);
  // Choosing another day in this month reuses a single unpaginated query.
  const rows = useCalendarTasks(bounded(from, to), revision, error);
  const undated = useCalendarTasks(
    day === "undated" ? target : null,
    revision,
    error,
  );
  useEffect(() => {
    localWrite("month", month);
    localWrite("calendar.day", day);
    localWrite("calendar.dimension", dim);
  }, [month, day, dim]);
  const counts = new Map<string, number>(),
    matching: Task[] = [];
  for (const row of rows ?? []) {
    const d = dim === "planned" ? row.planned_date : dueDay(row);
    if (d) counts.set(d, (counts.get(d) || 0) + 1);
    if (d === day) matching.push(row);
  }
  const daily = !target ? [] : day === "undated" ? undated : rows && matching;
  const shift = (n: number) => {
    const next = new Date(origin);
    next.setUTCMonth(next.getUTCMonth() + n);
    const str = next.toISOString().slice(0, 10);
    setMonth(str.slice(0, 7));
    setDay(str);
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
          <button
            onClick={() => {
              const d = today;
              setDay(d);
              setMonth(d.slice(0, 7));
            }}
          >
            {t("今天", "Today")}
          </button>
        </div>
      </div>
      <div className="calendar-grid">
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
              aria-label={format(d) + " · " + (counts.get(d) || 0)}
              aria-pressed={day === d}
              onClick={() => setDay(d)}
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
        onClick={() => setDay("undated")}
      >
        {dim === "planned"
          ? t("无计划日期", "Without a planned date")
          : t("无截止日期", "Without a due date")}
      </button>
      <section className="panel" aria-busy={!daily}>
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
            onClick={() =>
              create(
                dim === "planned" && day !== "undated" ? day : undefined,
                dim === "due" && day !== "undated" ? day : undefined,
              )
            }
          >
            <Plus size={16} />
            {t("添加任务", "Add task")}
          </button>
        </div>
        {daily?.map((task) => (
          <button
            className="calendar-task"
            key={task.id}
            onClick={() => target && open(task, target)}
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
