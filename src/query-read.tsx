import { useEffect, useMemo, useRef, useState } from "react";
import { call, errorMessage, useText, type Query, type Task } from "./model";

type Reply<T> = {
  key: string;
  revision: number | string;
  value?: T;
  error?: string;
};

// Only retry reads. A retry must go to the host even when the data did not
// change, and a late reply must not replace the new query or its error.
export function useQueryRead<T>(
  operation: "search_tasks" | "stats" | { projectTasks: (tasks: Task[]) => T },
  query: Query | null,
  revision: number | string,
  {
    delay = 0,
    workspace,
    beforeRead,
  }: {
    delay?: number;
    workspace?: string;
    beforeRead?: () => Promise<void>;
  } = {},
) {
  const t = useText();
  const [reply, setReply] = useState<Reply<T>>();
  const [attempt, setAttempt] = useState(0);
  const retry = useRef<HTMLButtonElement>(null);
  const key = JSON.stringify([
    workspace,
    typeof operation === "string" ? operation : "project",
    query,
  ]);
  useEffect(() => {
    if (!query) {
      setReply(undefined);
      return;
    }
    let active = true;
    const failed = (e: unknown) => {
      if (active) setReply({ key, revision, error: errorMessage(e) });
    };
    const read = () => {
      if (!active) return;
      const result =
        typeof operation === "string"
          ? call<T>(operation, query)
          : call<{ tasks: Task[] }>("search_tasks", query).then(({ tasks }) =>
              operation.projectTasks(tasks),
            );
      void result.then((value) => {
        if (active) setReply({ key, revision, value });
      }, failed);
    };
    // A scope check belongs to this read. Changing views while it waits
    // must not dispatch the old query once the check has returned.
    const start = () => {
      if (beforeRead) void beforeRead().then(read, failed);
      else read();
    };
    const timer = delay ? setTimeout(start, delay) : undefined;
    if (!delay) start();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [key, revision, attempt, delay]);
  const matching = reply?.key === key ? reply : undefined;
  const current = matching?.revision === revision ? matching : undefined;
  const failure =
    current?.error !== undefined ? (
      <div role="alert" className="error line">
        <span>{current.error}</span>
        <button
          ref={retry}
          type="button"
          onClick={() => {
            setReply(undefined);
            setAttempt((n) => n + 1);
          }}
        >
          {t("重试", "Retry")}
        </button>
      </div>
    ) : null;
  return {
    value: current?.value,
    error: current?.error,
    // Only use this to maintain layout while interactions are disabled.
    previous: matching?.value,
    failure,
    retry,
    pending: !!query && !current,
  };
}

export type DetailRefresh = {
  session: number;
  id: string;
  version?: string;
};

// After closing a task, protect only results that can still predate that
// close. The projection captures the session when the query was scheduled.
// It is not part of the read key: a notification may already have delivered
// the saved row, and an unchanged workspace does not need a second query.
export function useTaskRead(
  query: Query | null,
  revision: number,
  refresh: DetailRefresh | undefined,
  workspace: string,
  delay = 0,
) {
  const after = refresh?.session;
  const read = useQueryRead(
    { projectTasks: (tasks) => ({ tasks, after }) },
    query,
    revision,
    { delay, workspace },
  );
  const active = !!query;
  const awaiting = useMemo(
    () =>
      active &&
      !!refresh &&
      read.value?.after !== refresh.session &&
      (!refresh.version ||
        !read.value?.tasks.some(
          (row) => row.id === refresh.id && row.version === refresh.version,
        )),
    [active, refresh, read.value],
  );
  return { ...read, awaiting, value: awaiting ? undefined : read.value };
}
