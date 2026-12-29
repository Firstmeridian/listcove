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
export type FilterScope = Query | { calendarToday: Query } | null;
type SavedScope = { workspace: string; filter: FilterScope };

export function scopeOwner(data: WorkspaceMeta) {
  return {
    expected_workspace_id: data.workspace_id,
    expected_writer_id: data.writer_id,
  };
}
export type WorkspaceOwner = ReturnType<typeof scopeOwner>;

// The row and order depend on the stored name, not all edits of the
// list (e.g. regrouping). Resolve it once on activation. Null means the
// confirmed directory showed no active list for this ID.
export function activeListName(data: WorkspaceMeta, id: string) {
  return (
    data.lists.find((list) => list.id === id && !list.deleted)?.name ?? null
  );
}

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

function resolveScope(scope: FilterScope | undefined, day: string) {
  if (!scope || typeof scope !== "object")
    return scope === null ? null : undefined;
  if ("calendarToday" in scope) {
    const base = scope.calendarToday;
    if (base?.dimension !== "planned" && base?.dimension !== "due") return;
    return bounded(base, day, day);
  }
  return scope.from && scope.to && scope.from > scope.to ? null : scope;
}

// Statistics and export must resolve the same relative day against the
// confirmed clock, including while the calendar itself is unmounted.
export function useScopeQuery(scope: FilterScope | undefined) {
  const { day, zone, switching } = useClock();
  const checkClock = useScopeClock();
  const labels = useCategoryLabels();
  const t = useText();
  if (switching) return { query: null, notice: null };
  const query = resolveScope(scope, day);
  if (query === null)
    return {
      query: null,
      notice: t("当前筛选没有匹配的任务", "No tasks match the current filter"),
    };
  if (
    !query?.view ||
    (query.list_ids !== undefined && !Array.isArray(query.list_ids)) ||
    (query.tag_ids !== undefined && !Array.isArray(query.tag_ids))
  )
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
  if (notices.length) return { query: null, notice: notices.join(" ") };
  const relative =
    !!scope && ("calendarToday" in scope || scope.view === "today");
  return {
    // Only a relative scope consumes the current civil day. For fixed
    // filters keep the original observation, including in the exported
    // scope, so a clock tick cannot invalidate an otherwise exact preview.
    query: { ...query, timezone: zone, today: relative ? day : query.today },
    notice: null,
    verifyClock: async () => {
      if (!(await checkClock(relative)))
        throw Error(
          t(
            "日期或时区已变化，请核对范围后重试。",
            "The date or time zone changed. Review the scope and try again.",
          ),
        );
    },
  };
}
