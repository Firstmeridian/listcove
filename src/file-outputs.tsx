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
import { fileWriteMessage, preventPickerRepeat } from "./file-info";

// Start before asking the user for a destination. Another window may
// choose and finish writing the same file before our permit request arrives.
export async function chooseOutput(
  options: Parameters<typeof save>[0],
  current: () => boolean,
) {
  const result = await invoke<{ since: string }>("dispatch", {
    op: "output_checkpoint",
    input: {},
  });
  if (typeof result?.since !== "string" || !/^\d+$/.test(result.since))
    throw Error("invalid_output_position");
  if (!current()) return null;
  const path = await save(options);
  return path ? { path, since: result.since } : null;
}

type Notice = {
  text: string;
  path: string;
  kind: "status" | "alert";
};
type Channel = {
  latest?: Notice;
  pending?: Notice;
  progress?: "backup" | "file_attachment";
  checks: Notice[];
};
const empty: Channel = { checks: [] };

export class OutputRefusal extends Error {
  readonly kind = "refused";
  constructor(
    message: string,
    readonly report: (text: string) => void,
  ) {
    super(message);
  }
}

// Owned by a single workspace + writer in this renderer. A picker or
// preview is not a new write decision. Only a confirmed replacement at
// the same path, or dismissing the notice, retires an uncertain result.
export class FileOutputs {
  private active = new Map<string, Set<string>>();
  private channels = new Map<string, Channel>();
  private listeners = new Set<() => void>();
  private latest = new Map<string, symbol>();
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  read = (channel: string) => this.channels.get(channel) ?? empty;
  private update(channel: string, next: Channel) {
    if (next.latest || next.pending || next.progress || next.checks.length)
      this.channels.set(channel, next);
    else this.channels.delete(channel);
    for (const fn of this.listeners) fn();
  }
  dismiss(channel: string, notice: Notice) {
    const record = this.read(channel);
    const { latest, checks } = record;
    this.update(channel, {
      ...record,
      latest: latest === notice ? undefined : latest,
      checks: checks.filter((x) => x !== notice),
    });
  }
  clear(channel: string) {
    const record = this.read(channel);
    if (record.latest || record.progress)
      this.update(channel, {
        ...record,
        latest: undefined,
        progress: undefined,
      });
  }
  async write<T>(
    op: FileOutput,
    input: WorkspaceOwner & {
      since: string;
      path: string;
      [field: string]: unknown;
    },
    validate: (receipt: T) => boolean,
    success: string,
    t: ReturnType<typeof useText>,
    channel: string = op,
  ) {
    const { since, ...command } = input;
    const { path, expected_workspace_id, expected_writer_id } = command;
    // Cover the gap before the host even receives the reservation.
    const blocked = this.active.get(path);
    if (blocked) {
      blocked.add(channel);
      this.update(channel, {
        ...this.read(channel),
        pending: {
          path,
          kind: "alert",
          text: fileWriteMessage(
            { kind: "refused", message: "output_pending" },
            path,
            t,
          ),
        },
      });
      return "pending";
    }
    const waiting = new Set<string>();
    this.active.set(path, waiting);
    const token = Symbol();
    this.latest.set(channel, token);
    // A component's local busy flag can lag an external store commit.
    // Replace the progress announcement and the result in one snapshot.
    this.update(channel, {
      checks: this.read(channel).checks,
      progress: op === "file_export" ? undefined : op,
    });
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
      // A later successful replacement settles the current contents only.
      for (const [name, record] of this.channels) {
        if (
          record.checks.some((c) => c.path === path) ||
          record.latest?.path === path
        )
          this.update(name, {
            ...record,
            latest: record.latest?.path === path ? undefined : record.latest,
            checks: record.checks.filter((c) => c.path !== path),
          });
      }
      if (this.latest.get(channel) === token)
        this.update(channel, {
          ...this.read(channel),
          progress: undefined,
          latest: { path, kind: "status", text: success },
        });
    } catch (error) {
      if (isRefusal(error)) {
        if (
          error.message === "workspace_changed" ||
          error.message === "output_pending"
        )
          throw error;
        const current = this.latest.get(channel) === token;
        throw new OutputRefusal(error.message, (text) => {
          if (current && !this.latest.has(channel))
            this.update(channel, {
              ...this.read(channel),
              latest: { path, kind: "alert", text },
            });
        });
      }
      if (error instanceof Unconfirmed) {
        // This only rules out future execution. It cannot prove whether
        // the file was already written. The host also expires unused permits.
        await error.retire().catch(() => {});
      }
      const current = this.read(channel);
      this.update(channel, {
        ...current,
        progress:
          this.latest.get(channel) === token ? undefined : current.progress,
        checks: [
          ...current.checks.filter((c) => c.path !== path),
          {
            path,
            kind: "alert",
            text: fileWriteMessage(error, path, t),
          },
        ],
      });
      return "unconfirmed";
    } finally {
      this.active.delete(path);
      // Only this write can retire its busy notices, even across panels.
      for (const name of waiting) {
        const record = this.read(name);
        if (record.pending?.path === path)
          this.update(name, { ...record, pending: undefined });
      }
      if (this.latest.get(channel) === token) {
        this.latest.delete(channel);
        const record = this.read(channel);
        if (record.progress)
          this.update(channel, { ...record, progress: undefined });
      }
    }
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
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
  }, []);
  const store = useOutputs(),
    t = useText(),
    { latest, checks, pending, progress } = useSyncExternalStore(
      store.subscribe,
      () => store.read(channel),
    );
  // Only retire a known outcome that actually reached this panel.
  // In particular, closing the panel before delivery must not consume it.
  useLayoutEffect(
    () => () => {
      if (latest && store.read(channel).latest === latest) store.clear(channel);
    },
    [store, channel, latest],
  );
  return (
    <>
      {progress && (
        <p role="status">
          {progress === "backup"
            ? t("正在创建备份…", "Creating backup…")
            : t("正在等待本次操作结果…", "Waiting for the current operation…")}
        </p>
      )}
      {checks.map((c) => (
        <Result
          key={c.path}
          reveal={mounted.current}
          value={c}
          dismiss={() => {
            store.dismiss(channel, c);
            returnFocus();
          }}
        />
      ))}
      {latest && <Result value={latest} reveal={mounted.current} />}
      {pending && <Result value={pending} reveal={mounted.current} />}
    </>
  );
}
function Result({
  value,
  dismiss,
  reveal,
}: {
  value: Notice;
  dismiss?: () => void;
  reveal: boolean;
}) {
  const description = useId();
  const p = useRef<HTMLParagraphElement>(null),
    t = useText();
  useLayoutEffect(() => {
    if (reveal) p.current?.scrollIntoView({ block: "nearest" });
  }, [value]);
  return (
    <>
      <p
        id={description}
        ref={p}
        role={value.kind}
        className={
          dismiss
            ? "error file-result file-check"
            : value.kind === "alert"
              ? "error file-result"
              : "file-result"
        }
      >
        {value.kind === "status" ? (
          <>
            <span>{value.text}</span>
            {"\n"}
            <bdi>{value.path}</bdi>
          </>
        ) : (
          value.text
        )}
      </p>
      {dismiss && (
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
