import { useCallback, useState } from "react";
import { useCategoryLabels } from "./category-labels";
import { useScopeClock } from "./desktop-time";
import {
  localRead,
  localWrite,
  useClock,
  useText,
  type Query,
  type WorkspaceMeta,
} from "./model";

// null means a known empty intersection. undefined means that no task view
// has established a filter for this workspace yet. Neither is an all query.
// Remember the entry point as well as its constraints. A manually selected
// day can coincide with an automatic day or a one-day task-list filter.
export type FilterScope =
  | Query
  | { list: Query }
  | { calendarToday: Query }
  | { calendarDay: string; base: Query }
  | null;
export class ScopeClockChanged extends Error {}

type SavedScope = { workspace: string; filter: FilterScope };

export function scopeOwner(data: WorkspaceMeta) {
  return {
    expected_workspace_id: data.workspace_id,
    expected_writer_id: data.writer_id,
  };
}
export type WorkspaceOwner = ReturnType<typeof scopeOwner>;

function readScope() {
  const saved = localRead<SavedScope | FilterScope | undefined>(
    "scope",
    undefined,
  );
  if (saved === null) return null;
  if (!saved || typeof saved !== "object") return;
  if ("workspace" in saved) return saved;
  // Legacy scopes have no workspace identity. A reversed interval is still
  // known to be empty, but an unbound query cannot authorize an export.
  if ("from" in saved && saved.from && saved.to && saved.from > saved.to)
    return null;
}

export function useTaskScope(workspace: string) {
  const [saved, setSaved] = useState(readScope);
  const remember = useCallback(
    (filter: FilterScope) => {
      const next = { workspace, filter };
      setSaved(next);
      localWrite("scope", next);
    },
    [workspace],
  );
  const scope =
    saved === null
      ? null
      : saved?.workspace === workspace
        ? saved.filter
        : undefined;
  return [scope, remember] as const;
}

export function bounded(
  base: Query,
  lower: string,
  upper: string,
): Query | null {
  const from = base.from && base.from > lower ? base.from : lower;
  const to = base.to && base.to < upper ? base.to : upper;
  return from > to ? null : { ...base, from, to };
}

export function calendarScope(base: Query, day: string): Query | null {
  if (day === "undated")
    return base.from || base.to ? null : { ...base, undated: true };
  return bounded(base, day, day);
}

const scopeKeys = new Set([
  "view",
  "sort",
  "text",
  "state",
  "list_ids",
  "tag_ids",
  "tag_mode",
  "dimension",
  "from",
  "to",
  "today",
  "timezone",
  "undated",
]);
const dayValue = (value: string) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const d = new Date(value + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
};

// Persisted scopes can originate in older builds. Validate their shape
// before resolving empty intersections or projecting category names. A
// missing or unknown constraint must never silently become 'everything'.
function knownScope(q: Query) {
  return (
    q &&
    typeof q === "object" &&
    Object.keys(q).every((key) => scopeKeys.has(key)) &&
    !!q.view &&
    ["today", "all", "planned", "unassigned", "important", "trash"].includes(
      q.view,
    ) &&
    (q.text === undefined || typeof q.text === "string") &&
    (q.state === undefined || ["all", "open", "completed"].includes(q.state)) &&
    (q.dimension === undefined ||
      q.dimension === "planned" ||
      q.dimension === "due") &&
    (q.tag_mode === undefined ||
      q.tag_mode === "any" ||
      q.tag_mode === "all") &&
    (q.undated === undefined || typeof q.undated === "boolean") &&
    [q.list_ids, q.tag_ids].every(
      (ids) =>
        ids === undefined ||
        (Array.isArray(ids) &&
          ids.every((id) => typeof id === "string" && id.length > 0)),
    ) &&
    [q.from, q.to].every((d) => d === undefined || dayValue(d))
  );
}

function resolveScope(scope: FilterScope | undefined, day: string) {
  if (!scope || typeof scope !== "object") return;
  if ("calendarToday" in scope || "calendarDay" in scope) {
    const automatic = "calendarToday" in scope;
    const base = automatic ? scope.calendarToday : scope.base;
    const date = automatic ? day : scope.calendarDay;
    if (
      !knownScope(base) ||
      base.view !== "all" ||
      (base.dimension !== "planned" && base.dimension !== "due") ||
      Object.keys(scope).length !== (automatic ? 1 : 2) ||
      (date === "undated" ? automatic : !dayValue(date))
    )
      return;
    return {
      source: "calendar",
      automatic,
      base,
      date,
      query: calendarScope(base, date),
    };
  }
  const list = "list" in scope;
  const base = list ? scope.list : scope;
  if (
    !knownScope(base) ||
    !base.view ||
    (list &&
      (Object.keys(scope).length !== 1 ||
        base.view !== "all" ||
        base.list_ids?.length !== 1))
  )
    return;
  return {
    source: list ? "list" : base.view,
    automatic: base.view === "today",
    base,
    date: base.view === "today" ? day : undefined,
    query: base.from && base.to && base.from > base.to ? null : base,
  };
}
// Statistics and export must resolve the same relative day against the
// confirmed clock, including while the calendar itself is unmounted.
export function useScopeQuery(scope: FilterScope | undefined) {
  const { day, zone, switching } = useClock();
  const checkClock = useScopeClock();
  const labels = useCategoryLabels();
  const t = useText();
  if (switching)
    return {
      query: null,
      notice: t("正在确认显示时区…", "Checking the display time zone…"),
    };
  const info = resolveScope(scope, day);
  if (scope === null || info?.query === null)
    return {
      query: null,
      info,
      notice: t("当前筛选没有匹配的任务", "No tasks match the current filter"),
    };
  const query = info?.query;
  if (!info || !query)
    return {
      query: null,
      notice: t(
        "请先在任务列表或日历中确认当前筛选。",
        "Review the current filter in a task list or Calendar first.",
      ),
    };
  const notices = [];
  if (query.list_ids?.some((id) => !labels.lists.has(id)))
    notices.push(
      t(
        "筛选中的清单已不可用，请返回任务列表重新设置筛选。",
        "A filtered list is unavailable. Return to the task list to update your filters.",
      ),
    );
  if (query.tag_ids?.some((id) => !labels.tags.has(id)))
    notices.push(
      t(
        "筛选中的标签已不可用，请返回任务列表重新设置筛选。",
        "A filtered tag is unavailable. Return to the task list to update your filters.",
      ),
    );
  if (notices.length) return { query: null, info, notice: notices.join(" ") };
  const relative = info.automatic;
  return {
    // Only a relative scope consumes the current civil day. For fixed
    // filters keep the original observation, including in the exported
    // scope, so a clock tick cannot invalidate an otherwise exact preview.
    query: { ...query, timezone: zone, today: relative ? day : query.today },
    notice: null,
    info,
    automaticDay: relative,
    verifyClock: async () => {
      if (!(await checkClock(relative)))
        throw new ScopeClockChanged(
          t(
            "日期或时区已变化，请核对范围后重试。",
            "The date or time zone changed. Review the scope and try again.",
          ),
        );
    },
  };
}
