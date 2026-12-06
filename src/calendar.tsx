import { useContext, useState, useEffect } from "react";
import { CalendarDays, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import {
  call,
  dueDay,
  localDay,
  localRead,
  localWrite,
  Preferences,
  timezone,
  useDate,
  useLanguage,
  useText,
  type Query,
  type Task,
} from "./model";

type Props = {
  base: Query;
  revision: number;
  open: (task: Task) => void;
  create: (planned?: string, due?: string) => void;
  error: (message: string) => void;
  scope: (query: Query) => void;
};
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
  const [month, setMonth] = useState(() =>
      localRead("month", localDay().slice(0, 7)),
    ),
    [day, setDay] = useState(() => localRead("calendar.day", localDay()));
  const [dim, setDim] = useState<"planned" | "due">(() =>
    localRead("calendar.dimension", "planned"),
  );
  const [rows, setRows] = useState<Task[]>([]),
    [active, setActive] = useState<Task[]>([]);
  const origin = new Date(month + "-01T12:00:00"),
    offset = (origin.getDay() - prefs.week + 7) % 7;
  const days = new Date(
    origin.getFullYear(),
    origin.getMonth() + 1,
    0,
    12,
  ).getDate();
  const from = month + "-01",
    to = month + "-" + days;
  const bounded = (lower: string, upper: string): Query => ({
    ...base,
    dimension: dim,
    from: base.from && base.from > lower ? base.from : lower,
    to: base.to && base.to < upper ? base.to : upper,
  });
  const target =
    day === "undated"
      ? { ...base, dimension: dim, undated: true }
      : bounded(day, day);
  const monthQuery = bounded(from, to);
  const targetKey = JSON.stringify(target),
    monthKey = JSON.stringify(monthQuery);
  useEffect(() => {
    scope(target);
  }, [targetKey]);
  // One unpaginated local query builds all calendar cells for this month.
  // Selecting another day reuses those rows. Undated tasks have their own query.
  useEffect(() => {
    let live = true;
    if (monthQuery.from && monthQuery.to && monthQuery.from > monthQuery.to) {
      setRows([]);
      return;
    }
    void call<{ tasks: Task[] }>("search_tasks", monthQuery)
      .then((r) => {
        if (live) setRows(r.tasks);
      })
      .catch((e) => {
        if (live) {
          setRows([]);
          error(String(e));
        }
      });
    return () => {
      live = false;
    };
  }, [monthKey, revision]);
  useEffect(() => {
    if (day !== "undated") return;
    let live = true;
    void call<{ tasks: Task[] }>("search_tasks", target)
      .then((r) => {
        if (live) setActive(r.tasks);
      })
      .catch((e) => {
        if (live) {
          setActive([]);
          error(String(e));
        }
      });
    return () => {
      live = false;
    };
  }, [targetKey, revision]);
  useEffect(() => {
    localWrite("month", month);
    localWrite("calendar.day", day);
    localWrite("calendar.dimension", dim);
  }, [month, day, dim]);
  const counts = new Map<string, number>(),
    matching: Task[] = [];
  for (const row of rows) {
    const d =
      dim === "planned"
        ? row.planned_date
        : dueDay(row, base.timezone || timezone());
    if (d) counts.set(d, (counts.get(d) || 0) + 1);
    if (d === day) matching.push(row);
  }
  const daily = day === "undated" ? active : matching;
  const shift = (n: number) => {
    const next = new Date(origin.getFullYear(), origin.getMonth() + n, 1, 12);
    const str = localDay(next);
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
              const d = localDay();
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
              className={"day " + (d === localDay() ? "today" : "")}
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
      <section className="panel">
        <div className="section-heading">
          <div>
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
        {daily.map((task) => (
          <button
            className="calendar-task"
            key={task.id}
            onClick={() => open(task)}
          >
            {task.title}
          </button>
        ))}
        {!daily.length && (
          <div className="empty">
            <CalendarDays size={22} />
            {t("当天没有符合条件的任务", "No matching tasks for this day")}
          </div>
        )}
      </section>
    </div>
  );
}
