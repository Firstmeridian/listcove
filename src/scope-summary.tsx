import { useCategoryLabels } from "./category-labels";
import { useClock, useLanguage, useText } from "./model";
import type { useScopeQuery } from "./filter-scope";
import { zoneLabel } from "./zone-picker";

// Show only the resolved scope. Native controls may still contain a partial
// date which was never applied to the task query.
export function ScopeSummary({
  current,
}: {
  current: ReturnType<typeof useScopeQuery>;
}) {
  const t = useText(),
    labels = useCategoryLabels(),
    { zone } = useClock(),
    lang = useLanguage();
  const { info, notice } = current;
  if (!info)
    return notice ? (
      <p className="meta" role="status">
        {notice}
      </p>
    ) : null;
  const source: Record<string, string> = {
    list: t("清单页", "List view"),
    all: t("全部任务", "All tasks"),
    important: t("重要", "Important"),
    trash: t("回收站", "Trash"),
    unassigned: t("未归属清单", "Unassigned"),
    planned: t("已计划", "Planned"),
    today: t("今天", "Today"),
    calendar: t("日历", "Calendar"),
  };
  const { base: q, date } = info;
  const dates = [
    date &&
      (info.automatic
        ? t("自动跟随今天", "Follows today")
        : t("手选日期", "Selected day")),
    date === "undated" || q.undated ? t("无日期", "Undated") : date,
    q.view === "today" &&
      t(
        "计划在今天或截止不晚于今天的待办",
        "Open tasks planned today or due by today",
      ),
    q.view === "planned" &&
      t("有计划日期或截止日期的待办", "Open tasks with a planned or due date"),
    (q.dimension || q.from || q.to) &&
      (q.dimension === "due"
        ? t("截止日期", "Due date")
        : t("计划日期", "Planned date")),
    q.from && t("自 " + q.from, "From " + q.from),
    q.to && t("至 " + q.to, "Through " + q.to),
    zoneLabel(zone, lang),
    q.state === "completed" && t("已完成", "Completed"),
    q.state === "open" && t("待完成", "Open"),
  ];
  const group = (
    name: string,
    ids: string[] | undefined,
    choices: ReadonlyMap<string, string>,
  ) =>
    ids?.length ? (
      <div className="scope-terms">
        <span>
          {name} ({ids.length})
        </span>
        {ids.map((id) => (
          <span key={id}>{choices.get(id) ?? t("已失效", "Unavailable")}</span>
        ))}
      </div>
    ) : null;
  return (
    <section
      className="scope-summary meta"
      aria-label={t("生效的筛选", "Applied filter")}
    >
      <p>
        <b>{source[info.source]}</b> · {dates.filter(Boolean).join(" · ")}
      </p>
      {q.text && (
        <p>
          {t("搜索", "Search")} <bdi>{q.text}</bdi>
        </p>
      )}
      {group(t("清单", "Lists"), q.list_ids, labels.lists)}
      {group(
        q.tag_mode === "all"
          ? t("全部标签", "All tags")
          : t("任一标签", "Any tag"),
        q.tag_ids,
        labels.tags,
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
