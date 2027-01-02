import { save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { checkedAction, Unconfirmed } from "./checked-action";
import type { WorkspaceOwner } from "./filter-scope";
import { type FileOutput, isRefusal, useText } from "./model";
import {
  fileWriteMessage,
  preventPickerRepeat,
  pickerFailure,
} from "./file-info";

class CheckpointError extends Error {}

export function selectionFailure(error: unknown) {
  return error instanceof CheckpointError
    ? (t: ReturnType<typeof useText>) =>
        t(
          "无法准备保存，本次未写入。请稍后重试。",
          "Could not prepare to save. Nothing was written. Try again later.",
        )
    : pickerFailure;
}

// Start before asking the user for a destination. Another window may
// choose and finish writing the same file before our permit request arrives.
export async function chooseOutput(
  options: Parameters<typeof save>[0],
  current: () => boolean,
) {
  const result = await invoke<{ since: string }>("dispatch", {
    op: "output_checkpoint",
    input: {},
  }).catch(() => null);
  if (typeof result?.since !== "string" || !/^\d+$/.test(result.since))
    throw new CheckpointError();
  if (!current()) return null;
  const path = await save(options);
  return path ? { path, since: result.since } : null;
}

type Outcome =
  | { kind: "writing" | "blocked" | "unknown" }
  | { kind: "saved"; tasks?: number }
  | { kind: "refused"; message: string };
type Notice = {
  id: number;
  path: string;
  op: FileOutput;
  outcome: Outcome;
  replaced?: boolean;
};
const empty: Notice[] = [];

// One renderer and workspace + writer. Destination locks and one-shot
// permits protect the write. Each independent decision gets its own slot
// in launch order, even if replies arrive backwards or the panel is gone.
export class FileOutputs {
  private active = new Set<string>();
  // Only panels with outstanding notices for this destination need to be
  // reconciled. Do not rescan other tasks' copy results on every save.
  private destinations = new Map<string, Set<string>>();
  private channels = new Map<string, Notice[]>();
  private listeners = new Set<() => void>();
  private sequence = 0;
  private shown = new WeakSet<Notice>();
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  read = (channel: string) => this.channels.get(channel) ?? empty;
  private update(channel: string, next: Notice[]) {
    const paths = new Set(next.map((n) => n.path));
    for (const { path } of this.read(channel)) {
      if (paths.has(path)) continue;
      const entries = this.destinations.get(path);
      entries?.delete(channel);
      if (!entries?.size) this.destinations.delete(path);
    }
    for (const path of paths) {
      const entries = this.destinations.get(path);
      if (entries) entries.add(channel);
      else this.destinations.set(path, new Set([channel]));
    }
    if (next.length) this.channels.set(channel, next);
    else this.channels.delete(channel);
    for (const fn of this.listeners) fn();
  }
  presented(notice: Notice) {
    this.shown.add(notice);
  }
  dismiss(channel: string, notice: Notice) {
    this.update(
      channel,
      this.read(channel).filter((n) => n !== notice),
    );
  }
  clear(channel: string) {
    const notices = this.read(channel);
    const next = notices.filter((n) => !this.shown.has(n));
    if (next.length !== notices.length) this.update(channel, next);
  }

  private finish(channel: string, current: Notice, outcome: Outcome) {
    const { path } = current;
    const affected = new Set(this.destinations.get(path));
    this.active.delete(path);
    // A confirmed replacement settles the current contents at this path.
    // Preserve a previous unseen result as a historical fact, never as
    // evidence for the new file. Other targets are independent.
    for (const name of affected) {
      const next: Notice[] = [];
      for (const n of this.read(name)) {
        if (n === current) {
          if (
            outcome.kind !== "refused" ||
            outcome.message !== "workspace_changed"
          )
            next.push({ ...n, outcome });
        } else if (n.path !== path) {
          next.push(n);
        } else if (n.outcome.kind === "blocked") {
          continue;
        } else if (outcome.kind === "saved") {
          if (!this.shown.has(n) && n.outcome.kind !== "unknown")
            next.push({ ...n, replaced: true });
        } else if (
          outcome.kind !== "unknown" ||
          n.outcome.kind !== "unknown" ||
          name !== channel
        ) {
          next.push(n);
        }
      }
      this.update(name, next);
    }
  }

  async write<T>(
    op: FileOutput,
    input: WorkspaceOwner & {
      since: string;
      path: string;
      [field: string]: unknown;
    },
    validate: (receipt: T) => boolean,
    { channel = op, tasks }: { channel?: string; tasks?: number } = {},
  ) {
    const { since, ...command } = input;
    const { path, expected_workspace_id, expected_writer_id } = command;
    const blocked = this.active.has(path);
    const current: Notice = {
      id: ++this.sequence,
      op,
      path,
      outcome: { kind: blocked ? "blocked" : "writing" },
    };
    if (!blocked) this.active.add(path);
    this.update(channel, [
      current,
      ...this.read(channel).filter(
        (n) => (blocked || !this.shown.has(n)) && n.outcome.kind !== "blocked",
      ),
    ]);
    if (blocked) return "pending";

    try {
      await checkedAction(
        op,
        { id: path, expected_workspace_id, expected_writer_id, since },
        async (ticket) => {
          const result = await invoke<T>("dispatch", {
            op,
            input: command,
            ticket,
          });
          if (!validate(result)) throw Error("invalid_output_receipt");
        },
      );
    } catch (error) {
      if (isRefusal(error)) {
        this.finish(channel, current, {
          kind: "refused",
          message: error.message,
        });
        // The caller may have to invalidate a preview or refresh a task.
        throw error;
      }
      this.finish(channel, current, { kind: "unknown" });
      // A lost cleanup response cannot determine the outcome or delay its
      // delivery. The host continues to reject competing reservations until
      // the permit is spent, retired or expired. Never replay the write.
      if (error instanceof Unconfirmed) void error.retire().catch(() => {});
      return "unconfirmed";
    }
    this.finish(channel, current, { kind: "saved", tasks });
    return "saved";
  }
}

export const OutputContext = createContext<FileOutputs | null>(null);
export function useOutputs() {
  const outputs = useContext(OutputContext);
  if (!outputs) throw Error("missing_workspace");
  return outputs;
}

export function OutputResults({
  channel,
  returnFocus,
}: {
  channel: string;
  returnFocus: () => void;
}) {
  const store = useOutputs(),
    notices = useSyncExternalStore(store.subscribe, () => store.read(channel));
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => store.clear(channel);
  }, [store, channel]);
  return notices.map((n) =>
    n.op === "file_export" && n.outcome.kind === "writing" ? null : (
      <Result
        key={n.id}
        reveal={mounted.current}
        value={n}
        dismiss={() => {
          store.dismiss(channel, n);
          returnFocus();
        }}
      />
    ),
  );
}

function message({ op, outcome }: Notice, t: ReturnType<typeof useText>) {
  switch (outcome.kind) {
    case "writing":
      return op === "backup"
        ? t("正在创建备份…", "Creating backup…")
        : t("正在等待本次操作结果…", "Waiting for the current operation…");
    case "saved":
      if (op === "file_export")
        return t(
          `已导出 ${outcome.tasks} 项任务`,
          outcome.tasks === 1
            ? "Exported 1 task"
            : `Exported ${outcome.tasks} tasks`,
        );
      return op === "backup"
        ? t("已保存完整备份", "Full backup saved")
        : t("文件已保存", "File saved");
    case "unknown":
      return t(
        "暂未收到保存结果，请先检查目标文件。",
        "Save result unknown. Check the destination file first.",
      );
    case "blocked":
      return fileWriteMessage("output_pending", t);
    case "refused":
      return fileWriteMessage(outcome.message, t);
  }
}

function Result({
  value,
  dismiss,
  reveal,
}: {
  value: Notice;
  dismiss: () => void;
  reveal: boolean;
}) {
  const description = useId();
  const store = useOutputs();
  const p = useRef<HTMLParagraphElement>(null),
    t = useText();
  const { kind } = value.outcome;
  const status = kind === "saved" || kind === "writing";
  useLayoutEffect(() => {
    const node = p.current;
    if (!node || kind === "writing") return;
    const visible = () => {
      if (
        document.hidden ||
        node.closest("[inert], [hidden], [aria-hidden=true]")
      )
        return false;
      const dialogs = document.querySelectorAll("dialog[open]");
      return (
        !dialogs.length || (dialogs.length === 1 && dialogs[0].contains(node))
      );
    };
    if (reveal && visible()) node.scrollIntoView({ block: "nearest" });
    // An outgoing, covered or offscreen panel can still be mounted. Only
    // clear a known result after it has been presented in the viewport.
    if (kind !== "saved" && kind !== "refused") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && visible()) {
        store.presented(value);
        stop();
      }
    });
    const observe = () => {
      observer.disconnect();
      observer.observe(node);
    };
    const stop = () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", observe);
      document.removeEventListener("close", observe, true);
    };
    observe();
    document.addEventListener("visibilitychange", observe);
    document.addEventListener("close", observe, true);
    return stop;
  }, [value, store]);
  return (
    <>
      <p
        id={description}
        ref={p}
        role={status ? "status" : "alert"}
        className={
          kind === "unknown"
            ? "error file-result file-check"
            : status
              ? "file-result"
              : "error file-result"
        }
      >
        <span>{message(value, t)}</span>
        {value.replaced && t("（此后该路径已另存）", " (since replaced)")}
        {kind !== "writing" && (
          <>
            {"\n"}
            <bdi>{value.path}</bdi>
          </>
        )}
      </p>
      {kind === "unknown" && (
        <button
          type="button"
          className="link"
          aria-describedby={description}
          onKeyDown={preventPickerRepeat}
          onClick={dismiss}
        >
          {t("收起核对提示", "Dismiss file notice")}
        </button>
      )}
    </>
  );
}
