import { X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { useId, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { checkedAction, Unconfirmed, type BoardAction } from "./checked-action";
import { type WorkspaceOwner } from "./filter-scope";
import { call, errorMessage, useText, type WorkspaceMeta } from "./model";
import { readTaskState, taskRow } from "./task-command";
import { identityCodes, listLabel } from "./category-labels";

type Kind = "task" | "view" | "list" | "tag" | "group";
type Entry = {
  kind: Kind;
  id: string;
  owner: WorkspaceOwner;
  phase: "sending" | "checking" | "failed" | "read";
  uncertain?: Unconfirmed;
  observed?: Observation;
};
type Request = WorkspaceOwner & Record<string, unknown>;
type Text = ReturnType<typeof useText>;
export type BoardWrite = (
  op: BoardAction,
  input: Request,
  caption?: string,
) => Promise<"saved" | "busy" | "checking" | "refused">;

function kindOf(op: BoardAction, input: Request): Kind {
  if (op === "save_view" || op === "reorder") return "view";
  if (
    op === "restore_task" ||
    op === "update_task" ||
    op === "set_task_completed"
  )
    return "task";
  const kind = op === "resolve_category" ? input.kind : op.split("_")[1];
  if (kind !== "list" && kind !== "group" && kind !== "tag")
    throw Error("invalid_target");
  return kind;
}

// The core appends previously ordered tasks outside the visible list.
// Check the entire requested prefix, not just membership or array length.
// Only an appended tail needs an extra set to detect repeated IDs.
function matchesOrder(sent: unknown, received: unknown): boolean {
  if (
    !Array.isArray(sent) ||
    !Array.isArray(received) ||
    received.length < sent.length
  )
    return false;
  if (!sent.every((id, i) => received[i] === id)) return false;
  if (received.length === sent.length) return true;
  const seen = new Set(sent);
  for (let i = sent.length; i < received.length; i++) {
    const id = received[i];
    if (typeof id !== "string" || !id || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

// Keep a small snapshot of the checked facts. Re-render it in the active
// language without retaining a full task or re-querying a newer directory.
type Observation =
  | {
      kind: "task";
      title: string;
      deleted: boolean;
      completed: boolean;
      important: boolean;
    }
  | { kind: "category"; labels: [string, string]; deleted: boolean }
  | { kind: "view"; labels: [string, string]; sort?: string };

// This read is a statement about current facts, never proof of who
// changed them. It follows retirement even if a notification arrived.
async function observe({ kind, id, owner }: Entry): Promise<Observation> {
  if (kind === "task") {
    const task = await readTaskState({ id, ...owner });
    return {
      kind,
      title: task.title,
      deleted: task.deleted,
      completed: task.state === "completed",
      important: task.priority === "important",
    };
  }
  const data = await call<WorkspaceMeta>("workspace_meta", owner);
  if (
    data.workspace_id !== owner.expected_workspace_id ||
    data.writer_id !== owner.expected_writer_id
  )
    throw Error("workspace_changed");
  const categories =
    kind === "group" ? data.groups : kind === "tag" ? data.tags : data.lists;
  const item = categories.find((row) => row.id === id);
  if (
    !item ||
    typeof item.name !== "string" ||
    typeof item.deleted !== "boolean"
  )
    throw Error("invalid_category_receipt");
  const label = (lang: "en" | "zh-CN") => {
    if (item.deleted) return item.name;
    if (kind === "tag") return data.category_labels?.tags[id] ?? item.name;
    if (kind === "group")
      return data.category_labels?.groups[lang][id] ?? item.name;
    return listLabel(item, lang);
  };
  const labels: [string, string] = [label("zh-CN"), label("en")];
  if (item.deleted || kind !== "view")
    return { kind: "category", labels, deleted: item.deleted };
  const view = data.views.find((row) => row.id === id);
  return { kind, labels, sort: view?.sort };
}
function describe(observed: Observation, t: Text) {
  if (observed.kind === "task") {
    return [
      observed.title,
      observed.deleted
        ? t("在回收站", "In Trash")
        : observed.completed
          ? t("已完成", "Completed")
          : t("未完成", "Open"),
      observed.important ? t("重要", "Important") : t("普通", "Normal"),
    ].join(" · ");
  }
  const label = t(...observed.labels);
  if (observed.kind === "category")
    return (
      label +
      " · " +
      (observed.deleted
        ? t("已删除", "Deleted")
        : t("当前仍在分类中", "Currently in the catalog"))
    );
  const sort =
    observed.sort === "manual"
      ? t("手动排序", "Manual order")
      : observed.sort === "due"
        ? t("按截止日期", "By due date")
        : observed.sort === "created"
          ? t("按创建时间", "By creation time")
          : t("默认排序", "Default order");
  return (
    label +
    " · " +
    sort +
    " · " +
    t("请核对清单中的当前顺序", "Check the current order in the list")
  );
}

// These actions do not have durable replay keys. Protect each object
// independently across page navigation, only for this active workspace.
export function useBoardWrites(workspace: string, refresh: () => void) {
  const t = useText();
  const region = useId();
  const entries = useMemo(() => new Map<string, Entry>(), [workspace]);
  const active = useRef(entries);
  const [, render] = useReducer((n) => n + 1, 0);
  // Separate from the execution lock. A refusal must not block another
  // action or disappear when an unrelated row is changed.
  const failures = useMemo(
    () =>
      new Map<
        string,
        { id: string; caption?: string; stale: boolean; op: BoardAction }
      >(),
    [workspace],
  );
  useLayoutEffect(() => {
    active.current = entries;
  }, [entries]);
  async function check(entry: Entry) {
    if (!entry.uncertain || active.current !== entries) return;
    entry.phase = "checking";
    render();
    try {
      await entry.uncertain.retire();
      if (active.current !== entries) return;
      entry.observed = await observe(entry);
      entry.phase = "read";
    } catch {
      entry.phase = "failed";
    }
    if (active.current === entries) {
      refresh();
      render();
    }
  }
  const run: BoardWrite = async (op, input, caption) => {
    const kind = kindOf(op, input);
    const id = kind === "view" ? input.list_id : input.id;
    if (typeof id !== "string" || !id) throw Error("invalid_target");
    const key = kind + "/" + id;
    if (entries.has(key) || active.current !== entries) return "busy";
    const { expected_workspace_id, expected_writer_id } = input;
    const owner = { expected_workspace_id, expected_writer_id };
    const entry: Entry = { kind, id, owner, phase: "sending" };
    entries.set(key, entry);
    const decision = op + "/" + id;
    try {
      await checkedAction(op, { ...owner, id }, async (ticket) => {
        const row = await invoke<{
          id: string;
          version: string;
          sort?: unknown;
          order?: unknown;
        }>("dispatch", {
          op,
          input,
          ticket,
        });
        if (row?.id !== id || !row.version) throw Error("invalid_item_receipt");
        if (
          (op === "save_view" && row.sort !== input.sort) ||
          (op === "reorder" && !matchesOrder(input.order, row.order))
        )
          throw Error("invalid_view_receipt");
        if (
          kind === "task" &&
          (!taskRow(row) ||
            row.deleted ||
            (op === "update_task" && row.priority !== input.priority) ||
            (op === "set_task_completed" &&
              (row.state === "completed") !== input.completed))
        )
          throw Error("invalid_task_receipt");
      });
      if (active.current === entries && failures.delete(decision)) render();
      return "saved";
    } catch (error) {
      if (!(error instanceof Unconfirmed)) {
        if (kind !== "task" && kind !== "view") throw error;
        if (active.current === entries) {
          const stale =
            /stale_version|task_left_query|workspace_changed|wrong_list|not_found|manual_sort_required/.test(
              errorMessage(error),
            );
          failures.set(decision, { op, id, caption, stale });
          if (stale) refresh();
          render();
        }
        return "refused";
      }
      failures.delete(decision);
      entry.uncertain = error;
      void check(entry);
      return "checking";
    } finally {
      if (!entry.uncertain) entries.delete(key);
    }
  };
  const notices = Array.from(entries).filter(([, entry]) => entry.uncertain);
  const ids = Array.from(
    new Set([
      ...notices.map(([, entry]) => entry.id),
      ...Array.from(failures.values(), (f) => f.id),
    ]),
  );
  const short = identityCodes(ids);
  const codes = new Map(ids.map((id, i) => [id, short[i]]));
  // The feedback area can grow below the scrollable page. Inserting it
  // above the list would move a different button under the next click.
  const notice = (notices.length > 0 || failures.size > 0) && (
    <>
      {notices.map(([key, entry], i) => (
        <div key={key} className="error inline wrap" role="alert">
          <span id={region + "-pending-" + i}>
            {entry.phase === "read"
              ? t(
                  "本次操作结果未确认。核对时",
                  "Action unconfirmed. At last check",
                ) +
                " · " +
                describe(entry.observed!, t)
              : entry.phase === "failed"
                ? t(
                    "操作结果尚未确认，请重新核对。",
                    "Action unconfirmed. Check again.",
                  )
                : t(
                    "尚未确认结果，正在核对。",
                    "Result unconfirmed. Checking now.",
                  )}{" "}
            · {codes.get(entry.id)}
          </span>
          {entry.phase === "failed" && (
            <button
              aria-describedby={region + "-pending-" + i}
              onClick={() => void check(entry)}
            >
              {t("重新核对", "Check again")}
            </button>
          )}
          {entry.phase === "read" && (
            <button
              aria-describedby={region + "-pending-" + i}
              onClick={() => {
                entries.delete(key);
                render();
              }}
            >
              {t("已核对当前状态", "Reviewed current state")}
            </button>
          )}
        </div>
      ))}
      {Array.from(failures, ([decision, { op, id, caption, stale }], i) => {
        const action =
          op === "update_task"
            ? t("重要标记", "Priority")
            : op === "set_task_completed"
              ? t("完成状态", "Completion")
              : op === "restore_task"
                ? t("恢复任务", "Restore task")
                : t("排序", "Order");
        const dismiss = () => {
          failures.delete(decision);
          render();
        };
        return (
          <div className="error inline wrap" key={decision} role="alert">
            <span id={region + "-failure-" + i}>
              {action} · <bdi>{caption}</bdi> {codes.get(id)} ·{" "}
              {stale
                ? t(
                    "内容已更新，请核对后重试。",
                    "The data changed. Review it and try again.",
                  )
                : t(
                    "本次操作未执行。请核对后重试。",
                    "Nothing was applied. Review and try again.",
                  )}
            </span>
            <button
              aria-describedby={region + "-failure-" + i}
              onClick={() => {
                dismiss();
                refresh();
              }}
            >
              {t("刷新工作区", "Refresh workspace")}
            </button>
            <button
              className="icon"
              aria-label={t("关闭错误", "Dismiss error")}
              aria-describedby={region + "-failure-" + i}
              onClick={dismiss}
            >
              <X size={16} />
            </button>
          </div>
        );
      })}
    </>
  );
  return { run, notice };
}
