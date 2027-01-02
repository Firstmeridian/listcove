import { taskTarget, boardFeedback, useActivation } from "./activation";
import { useDraftSelect } from "./controls";
import { useCategoryLabels } from "./category-labels";
import "./calendar.css";
import { useTaskRead, type DetailRefresh } from "./query-read";
import { useEntryReturn } from "./entry-return";
import { bounded, calendarScope, type FilterScope } from "./filter-scope";
import {
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  useEffect,
  useMemo,
  type RefObject,
} from "react";
import {
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Plus,
} from "lucide-react";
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
  type WorkspaceMeta,
} from "./model";

function taskEntry(id: string, query: Query) {
  return `calendar-${query.dimension}-${query.undated ? "undated" : query.from}-${id}`;
}

type Props = {
  base: Query;
  write: (
    op: "set_task_completed",
    input: Record<string, unknown>,
    caption: string,
  ) => Promise<void>;
  revision: number;
  dialog: { session: number; id?: string; openedFrom?: Query } | null;
  otherModal: boolean;
  refreshing?: DetailRefresh;
  workspace: string;
  data: WorkspaceMeta;
  refresh: () => void;
  workspaceError: boolean;
  workspaceRetry: RefObject<HTMLButtonElement | null>;
  open: (task: Task, query: Query) => void;
  create: (planned?: string, due?: string) => void;
  scope: (query: FilterScope) => void;
};
export function Calendar({
  base,
  write,
  revision,
  open,
  create,
  scope,
  dialog,
  otherModal,
  refreshing,
  workspace,
  data,
  refresh,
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
  const panel = useRef<HTMLElement>(null);
  const reveal = useRef(false);
  const selectDay = (day: string, show = true) => {
    reveal.current = show;
    const nextMonth = day === "undated" ? month : day.slice(0, 7);
    setSelection({ day, month: nextMonth });
    localWrite("calendar.day", day);
    localWrite("month", nextMonth);
  };
  // Opening a task or creating one makes the displayed date an explicit
  // choice. Keep its panel and focus target even if midnight passes.
  const pinDay = () => {
    if (!selection) selectDay(day, false);
  };
  const [dim, setDim] = useState<"planned" | "due">(() =>
    localRead("calendar.dimension", "planned"),
  );
  const dimensionSelect = useDraftSelect(dim);
  const region = useRef<HTMLDivElement>(null);
  const { guard, interruption, pressing } = useActivation(undefined, region);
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
  const target = calendarScope(query, day);
  const filter = selection
    ? { calendarDay: day, base: query }
    : {
        calendarToday: { ...query, today: undefined, timezone: undefined },
      };
  // The publisher changes when a fresh host adopts another workspace, even
  // if the selected day and every filter happen to be identical.
  const targetKey = JSON.stringify(filter);
  useEffect(() => {
    scope(filter);
  }, [scope, targetKey]);
  // Choosing another day in this month reuses a single unpaginated query.
  const monthQuery = switching ? null : bounded(query, from, to);
  const monthRead = useTaskRead(
    monthQuery && { ...monthQuery, calendar_lang: lang },
    revision,
    refreshing,
    data,
    refresh,
  );
  const rows = monthQuery ? monthRead.value?.tasks : [];
  const undated = useTaskRead(
    !switching && day === "undated" && target
      ? { ...target, calendar_lang: lang }
      : null,
    revision,
    refreshing,
    data,
    refresh,
  );
  useEffect(() => {
    localWrite("calendar.dimension", dim);
  }, [dim]);
  const { review, targets } = useCategoryLabels();
  const { counts, matching } = useMemo(() => {
    const counts = new Map<string, number>(),
      matching: Task[] = [];
    for (const row of rows ?? []) {
      const d = dim === "planned" ? row.planned_date : dueDay(row);
      if (d) counts.set(d, (counts.get(d) || 0) + 1);
      if (d === day) matching.push(row);
    }
    return { counts, matching };
  }, [rows, dim, day]);
  const daily = !target
    ? []
    : day === "undated"
      ? undated.value?.tasks
      : rows && matching;
  const dayQuery = JSON.stringify(target);
  const read = day === "undated" ? undated : monthRead;
  const awaiting = !!target && read.awaiting;
  const failed = (awaiting && workspaceError) || !!read.failure;
  const pending = !!target && (read.pending || (awaiting && !failed));
  // Keep a held control connected, inert and invisible only on a read of
  // this exact query by the same writer. A temporary focus on the day cell
  // would cancel a held Space, even after an unrelated note-only refresh.
  const holding = pressing();
  const displayed =
    daily ??
    (pending && holding
      ? read.previous?.tasks.filter(
          (row) =>
            day === "undated" ||
            (dim === "planned" ? row.planned_date : dueDay(row)) === day,
        )
      : undefined);
  const keepFocusedEntry = useEntryReturn({
    scope: workspace + dim + day,
    busy: otherModal || !!dialog || holding,
    opener:
      !otherModal && dialog?.id && dialog.openedFrom
        ? taskEntry(dialog.id, dialog.openedFrom)
        : undefined,
    ready: !switching && !failed && !pending,
    fallback: () => document.getElementById("day-" + day),
    retry: awaiting && workspaceError ? workspaceRetry : read.retry,
  });
  // Disconnect stale controls but keep the panel's scroll space while a
  // notification refreshes the same day, including on short windows.
  useLayoutEffect(() => {
    const section = panel.current;
    if (!section) return;
    const rows = section.querySelector(".day-rows")!;
    const observer = new ResizeObserver(([size]) => {
      if (section.getAttribute("aria-busy") === "false")
        section.style.setProperty(
          "--day-rows-height",
          size.contentRect.height + "px",
        );
    });
    observer.observe(rows);
    return () => observer.disconnect();
  }, [switching]);
  // One explicit selection may require a new month read. Don't let a late
  // response scroll a user who has already moved on, or a background refresh.
  useLayoutEffect(() => {
    if (!reveal.current) return;
    const section = panel.current;
    const main = section?.closest("main");
    const start = main?.scrollTop;
    const cancel = (event?: Event) => {
      // Focusing the button can queue a scroll before its click. Ignore
      // that notification if the viewport hasn't moved since activation.
      if (
        event?.type === "scroll" &&
        (event.target !== main || main?.scrollTop === start)
      )
        return;
      reveal.current = false;
    };
    if (dialog || otherModal || switching || failed) return cancel();
    const item = section?.querySelector(".calendar-task, .empty");
    if (section && main && item && daily) {
      cancel();
      const top = section.getBoundingClientRect().top;
      const viewport = main.getBoundingClientRect();
      const overflow =
        item.getBoundingClientRect().bottom + 10 - viewport.bottom;
      if (overflow > 0)
        main.scrollTop += Math.max(0, Math.min(top - viewport.top, overflow));
      // A keyboard selection near the start of a long month may be scrolled
      // out of view. Keep Tab in the day the user just chose.
      const focused = document.activeElement;
      if (
        focused?.matches(":focus-visible") &&
        (focused === document.getElementById("day-" + day) ||
          focused.hasAttribute("data-pick-today")) &&
        focused.getBoundingClientRect().top < viewport.top
      )
        section.querySelector("h2")?.focus({ preventScroll: true });
      return;
    }
    const events = [
      "pointerdown",
      "keydown",
      "wheel",
      "focusin",
      "touchstart",
      "scroll",
    ] as const;
    for (const name of events) window.addEventListener(name, cancel, true);
    return () => {
      for (const name of events) window.removeEventListener(name, cancel, true);
    };
  }, [selection, daily, dialog, otherModal, switching, failed, workspace, dim]);
  if (switching) return <div className="calendar" inert aria-busy="true" />;
  const shift = (n: number) => {
    const next = new Date(origin);
    next.setUTCMonth(next.getUTCMonth() + n);
    selectDay(next.toISOString().slice(0, 10), false);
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
            {...dimensionSelect}
            onChange={(e) => setDim(e.target.value as typeof dim)}
          >
            <option value="planned">{t("计划日期", "Planned date")}</option>
            <option value="due">{t("截止日期", "Due date")}</option>
          </select>
          <button data-pick-today="" onClick={() => selectDay(today)}>
            {t("今天", "Today")}
          </button>
        </div>
      </div>
      {monthRead.failure}
      <div
        className="calendar-grid"
        aria-busy={
          monthRead.pending ||
          (monthRead.awaiting && !workspaceError && !monthRead.failure)
        }
      >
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
              aria-current={today === d ? "date" : undefined}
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
      <section className="panel" ref={panel} aria-busy={pending}>
        <div className="section-heading">
          <div key={dim + day}>
            <div className="meta">
              {dim === "planned"
                ? t("计划日期", "Planned date")
                : t("截止日期", "Due date")}
            </div>
            <h2 tabIndex={-1}>
              {day === "undated" ? t("未指定日期", "No date") : format(day)}
            </h2>
          </div>
          <button
            aria-haspopup="dialog"
            {...guard(
              // Automatic rollover is allowed. Explicit navigation, a new
              // writer, or an intervening modal invalidates the selection.
              () => [workspace, dim, selection?.day, !!dialog, otherModal],
              () => {
                pinDay();
                create(
                  dim === "planned" && day !== "undated" ? day : undefined,
                  dim === "due" && day !== "undated" ? day : undefined,
                );
              },
              undefined,
              "press",
            )}
          >
            <Plus size={16} />
            {t("添加任务", "Add task")}
          </button>
        </div>
        {boardFeedback(interruption)}
        <div className="day-space">
          <div className="day-rows" ref={region} inert={pending}>
            {target &&
              displayed?.map((task) => {
                const entry = taskEntry(task.id, target);
                const done = task.state === "completed";
                const minute = dim === "due" ? (task.due_minute ?? null) : null;
                const hint = task.calendar_hint;
                const warning = task.conflicts?.decision?.length
                  ? "conflict-" + entry
                  : undefined;
                const caption = [task.title, minute, hint]
                  .filter(Boolean)
                  .join(" · ");
                const identity = () => [
                  workspace,
                  dayQuery,
                  lang,
                  !!dialog,
                  otherModal,
                  ...taskTarget(task, targets.get(task.list_id)),
                  hint,
                  minute,
                ];
                const unavailable = () =>
                  !!dialog || otherModal || pending || failed;
                const inspect = guard(
                  identity,
                  () => {
                    pinDay();
                    open(task, target);
                  },
                  unavailable,
                );
                const complete = guard(
                  () => [
                    ...identity(),
                    done,
                    task.completed_at,
                    JSON.stringify(task.conflicts?.decision),
                  ],
                  () => {
                    pinDay();
                    void write(
                      "set_task_completed",
                      {
                        id: task.id,
                        completed: !done,
                        expected_version: task.version,
                        ...review(task.list_id),
                        expected_query: target,
                        expected_row: { calendar: lang, day, minute, hint },
                      },
                      caption,
                    );
                  },
                  unavailable,
                );
                return (
                  <div
                    key={entry}
                    className={"calendar-entry" + (done ? " done" : "")}
                  >
                    <button
                      className={"toggle-complete" + (done ? " checked" : "")}
                      aria-describedby={warning}
                      aria-label={
                        (done
                          ? t("重新打开", "Reopen")
                          : t("完成", "Complete")) +
                        " " +
                        caption
                      }
                      id={"complete-" + entry}
                      {...complete}
                      ref={(node) => {
                        complete.ref(node);
                        return keepFocusedEntry(node);
                      }}
                    >
                      <span className="completion-mark">
                        <Check size={13} strokeWidth={3} />
                      </span>
                    </button>
                    <button
                      className="calendar-task"
                      aria-haspopup={pending ? undefined : "dialog"}
                      aria-describedby={warning}
                      id={entry}
                      {...inspect}
                      ref={(node) => {
                        inspect.ref(node);
                        return keepFocusedEntry(node);
                      }}
                    >
                      {task.title}
                      {minute && <span className="meta"> · {minute}</span>}
                      {hint && <span className="meta"> · {hint}</span>}
                    </button>
                    {warning && (
                      <span className="meta" id={warning}>
                        {t("完成状态有冲突", "Completion conflict")}
                      </span>
                    )}
                  </div>
                );
              })}
          </div>
        </div>
        {daily?.length === 0 && (
          <div className="empty">
            <CalendarDays size={22} />
            {t("当天没有符合条件的任务", "No matching tasks for this day")}
          </div>
        )}
        <button
          type="button"
          className="link back-to-month"
          onClick={() => {
            const selected = document.getElementById("day-" + day);
            selected?.focus({ preventScroll: true });
            selected?.scrollIntoView({ block: "center" });
          }}
        >
          {t("返回所选日期", "Back to selected date")}
        </button>
      </section>
    </div>
  );
}
