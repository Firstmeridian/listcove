import { invoke } from "@tauri-apps/api/core";
import { useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { checkedAction, Unconfirmed, type BoardAction } from "./checked-action";
import { type WorkspaceOwner } from "./filter-scope";
import { call, useText, type WorkspaceMeta } from "./model";
import { readTaskState } from "./task-command";

type Kind = "task" | "view" | "list" | "tag" | "group";
type Entry = {
  kind: Kind;
  id: string;
  owner: WorkspaceOwner;
  phase: "sending" | "checking" | "failed" | "read";
  uncertain?: Unconfirmed;
  observed?: string;
};
type Request = WorkspaceOwner & Record<string, unknown>;
type Text = ReturnType<typeof useText>;
export type BoardWrite = (
  op: BoardAction,
  input: Request,
) => Promise<"saved" | "busy" | "checking">;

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

// This read is a statement about current facts, never proof of who
// changed them. It follows retirement even if a notification arrived.
async function observe({ kind, id, owner }: Entry, t: Text) {
  if (kind === "task") {
    const task = await readTaskState({ id, ...owner });
    return [
      task.title,
      task.deleted
        ? t("在回收站", "In Trash")
        : task.state === "completed"
          ? t("已完成", "Completed")
          : t("未完成", "Open"),
      task.priority === "important"
        ? t("重要", "Important")
        : t("普通", "Normal"),
    ].join(" · ");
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
  if (!item) throw Error("invalid_category_receipt");
  if (item.deleted) return item.name + " · " + t("已删除", "Deleted");
  if (kind !== "view")
    return item.name + " · " + t("当前仍在分类中", "Currently in the catalog");
  const view = data.views.find((row) => row.id === id);
  const sort =
    view?.sort === "manual"
      ? t("手动排序", "Manual order")
      : view?.sort === "due"
        ? t("按截止日期", "By due date")
        : view?.sort === "created"
          ? t("按创建时间", "By creation time")
          : t("默认排序", "Default order");
  return (
    item.name +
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
  const entries = useMemo(() => new Map<string, Entry>(), [workspace]);
  const active = useRef(entries);
  const [, render] = useReducer((n) => n + 1, 0);
  const feedback = useRef<HTMLDivElement>(null);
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
      entry.observed = await observe(entry, t);
      entry.phase = "read";
    } catch {
      entry.phase = "failed";
    }
    if (active.current === entries) {
      refresh();
      render();
    }
  }
  const run: BoardWrite = async (op, input) => {
    const kind = kindOf(op, input);
    const id = kind === "view" ? input.list_id : input.id;
    if (typeof id !== "string" || !id) throw Error("invalid_target");
    const key = kind + "/" + id;
    if (entries.has(key) || active.current !== entries) return "busy";
    const { expected_workspace_id, expected_writer_id } = input;
    const owner = { expected_workspace_id, expected_writer_id };
    const entry: Entry = { kind, id, owner, phase: "sending" };
    entries.set(key, entry);
    try {
      await checkedAction(op, { ...owner, id }, async (ticket) => {
        const row = await invoke<{ id: string; version: string }>("dispatch", {
          op,
          input,
          ticket,
        });
        if (row?.id !== id || !row.version) throw Error("invalid_item_receipt");
      });
      return "saved";
    } catch (error) {
      if (!(error instanceof Unconfirmed)) throw error;
      entry.uncertain = error;
      void check(entry);
      return "checking";
    } finally {
      if (!entry.uncertain) entries.delete(key);
    }
  };
  const notices = Array.from(entries).filter(([, entry]) => entry.uncertain);
  useLayoutEffect(() => {
    if (notices.length) feedback.current?.scrollIntoView({ block: "nearest" });
  }, [notices.length]);
  const notice = notices.length > 0 && (
    <div ref={feedback}>
      {notices.map(([key, entry]) => (
        <div key={key} className="error inline wrap" role="alert">
          <span>
            {entry.phase === "read"
              ? t(
                  "本次操作结果未确认。核对时",
                  "Action unconfirmed. At last check",
                ) +
                " · " +
                entry.observed
              : entry.phase === "failed"
                ? t(
                    "操作结果尚未确认，请重新核对。",
                    "Action unconfirmed. Check again.",
                  )
                : t(
                    "尚未确认结果，正在核对。",
                    "Result unconfirmed. Checking now.",
                  )}{" "}
            · #{entry.id.slice(-8)}
          </span>
          {entry.phase === "failed" && (
            <button onClick={() => void check(entry)}>
              {t("重新核对", "Check again")}
            </button>
          )}
          {entry.phase === "read" && (
            <button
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
    </div>
  );
  return { run, notice };
}
