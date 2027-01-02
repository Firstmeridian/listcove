import "./order-review.css";
import { memo, useMemo, useState } from "react";
import { categoryKey, identityCodes, rowHints } from "./category-labels";
import { useText, type Task, type View } from "./model";

export function sortLabel(sort: string, t: ReturnType<typeof useText>) {
  if (sort === "manual") return t("手动排序", "Manual order");
  if (sort === "due") return t("截止日期", "Due date");
  return sort === "created" ? t("创建顺序", "Created order") : sort;
}

// A saved order may mention hidden, moved or deleted tasks. Only the rows
// in this view have known titles. Never infer deletion or expand the query.
function describeOrders(orders: string[][], rows: Task[], missing: string) {
  const byId = new Map(rows.map((task) => [task.id, task.title]));
  const ids = new Set<string>();
  for (const order of orders) for (const id of order) ids.add(id);
  const unseen = Array.from(ids).filter((id) => !byId.has(id));
  const codes = identityCodes(unseen);
  const names = Array.from(ids, (id) => ({
    id,
    title: byId.get(id) ?? missing,
  }));
  const hints = rowHints(
    names,
    (row) => categoryKey(row.title),
    undefined,
    new Map(unseen.map((id, i) => [id, codes[i]])),
  );
  return new Map(
    names.map(({ id, title }) => [
      id,
      [title, hints.get(id)].filter(Boolean).join(" · "),
    ]),
  );
}

const Candidates = memo(function Candidates({
  view,
  rows,
}: {
  view: View;
  rows: Task[];
}) {
  const t = useText();
  const { sort, order } = view.conflicts!;
  const [raw, setRaw] = useState(false);
  const missing = t("当前视图外的任务", "Task outside this view");
  const { orders, names } = useMemo(() => {
    const orders =
      order?.filter(
        (item): item is string[] =>
          Array.isArray(item) && item.every((id) => typeof id === "string"),
      ) ?? [];
    return {
      orders,
      names: orders.length ? describeOrders(orders, rows, missing) : null,
    };
  }, [order, rows, missing]);
  return (
    <>
      {sort && (
        <>
          <p>{t("排序方式", "Sort options")}</p>
          <ul>
            {sort.map((value, i) => (
              <li key={i}>
                {sortLabel(String(value), t)}
                {value === view.sort && (
                  <small>
                    {t(" · 当前共享设置", " · Current shared setting")}
                  </small>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {orders.map((ids, i) => {
        const current =
          ids.length === view.order?.length &&
          ids.every((id, k) => view.order![k] === id);
        return (
          <div key={i}>
            <p>
              {t("手动排列", "Manual order")} {i + 1}
              {current && (
                <small>{t(" · 当前共享排列", " · Current shared order")}</small>
              )}
            </p>
            {ids.length ? (
              <ol className="order-candidates">
                {ids.map((id, j) => (
                  <li key={j}>
                    <bdi>{names!.get(id)}</bdi>
                  </li>
                ))}
              </ol>
            ) : (
              <p>{t("没有已排列的任务", "No tasks in this order")}</p>
            )}
          </div>
        );
      })}
      <p className="meta">
        {orders.length
          ? t(
              "按当前标题显示已记录的排列。保存排序方式会保留手动排列，重新移动任务才会更新顺序。",
              "Saved orders use current titles. Saving a sort keeps the manual order. Move a task to update it.",
            )
          : t(
              "选择排序方式并保存，可解决方式冲突。",
              "Choose and save a sort to resolve this conflict.",
            )}
      </p>
      <details
        className="technical meta"
        onToggle={(e) => setRaw(e.currentTarget.open)}
      >
        <summary>{t("排序原值", "Original sort data")}</summary>
        {raw && <pre>{JSON.stringify(view.conflicts, null, 2)}</pre>}
      </details>
    </>
  );
});

export function OrderReview({
  view,
  rows,
  ready,
}: {
  view: View;
  rows: Task[];
  ready: boolean;
}) {
  const t = useText();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="conflict"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        {t("共享排序有多个版本", "Multiple versions of the shared order")}
      </summary>
      {open && (
        <div
          className="order-facts"
          tabIndex={0}
          aria-busy={!ready}
          inert={!ready}
        >
          <Candidates view={view} rows={rows} />
        </div>
      )}
    </details>
  );
}
