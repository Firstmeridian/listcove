import { useEffect, useMemo, useRef, useState } from "react";
import { scopeOwner } from "./filter-scope";
import {
  call,
  errorMessage,
  useText,
  type Lang,
  type Query,
  type Task,
  type WorkspaceMeta,
} from "./model";

type Reply<T> = {
  key: string;
  revision: number | string;
  value?: T;
  error?: string;
};

const collections = ["lists", "tags", "groups"] as const;
type SearchResult = {
  tasks: Task[];
  directory_versions?: Record<
    (typeof collections)[number],
    [string, string][]
  > & { manual?: [string, string | null] };
};

function matchesDirectory(
  data: WorkspaceMeta,
  versions: SearchResult["directory_versions"],
) {
  if (!versions) return true;
  if (versions.manual) {
    const [list, version] = versions.manual;
    if ((data.views.find((v) => v.id === list)?.version ?? null) !== version)
      return false;
  }
  return collections.every((kind) => {
    const rows = data[kind];
    return (
      versions[kind].length === rows.length &&
      versions[kind].every(
        ([id, version], i) => id === rows[i].id && version === rows[i].version,
      )
    );
  });
}

// Only retry reads. A retry must go to the host even when the data did not
// change, and a late reply must not replace the new query or its error.
export function useQueryRead<T>(
  operation:
    | "stats"
    | {
        projectTasks: (tasks: Task[]) => T;
        data: WorkspaceMeta | null;
        refresh: () => void;
      },
  query: Query | null,
  revision: number | string,
  {
    delay = 0,
    beforeRead,
  }: {
    delay?: number;
    beforeRead?: () => Promise<void>;
  } = {},
) {
  const t = useText();
  const [reply, setReply] = useState<Reply<T>>();
  const [attempt, setAttempt] = useState(0);
  const retry = useRef<HTMLButtonElement>(null);
  const directory = operation === "stats" ? null : operation.data;
  const owner = directory && scopeOwner(directory);
  // Keep the revision separate so inert rows can retain their geometry
  // across an ordinary refresh, but never across a change of local writer.
  const key = JSON.stringify([owner, query]);
  useEffect(() => {
    if (!query) {
      setReply(undefined);
      return;
    }
    let active = true;
    const failed = (e: unknown) => {
      if (!active) return;
      const error = errorMessage(e);
      setReply({ key, revision, error });
      // A concurrent edit can precede its notification. Refresh the
      // directory once instead of querying against the same stale labels.
      if (operation !== "stats" && error === "stale_version")
        operation.refresh();
    };
    const read = () => {
      if (!active) return;
      const result =
        operation === "stats"
          ? call<T>(operation, query)
          : call<SearchResult>("search_tasks", {
              ...query,
              ...owner,
              expected_revision: directory?.revision,
            }).then(({ tasks, directory_versions }) => {
              if (
                !directory ||
                !matchesDirectory(directory, directory_versions)
              )
                throw Error("stale_version");
              return operation.projectTasks(tasks);
            });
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
  const stale =
    operation !== "stats" &&
    (current?.error === "workspace_changed" ||
      current?.error === "stale_version");
  const failure =
    current?.error !== undefined ? (
      <div role="alert" className="error line">
        <span>
          {stale
            ? t(
                "工作区已更新，请重新读取清单和任务。",
                "Workspace changed. Reload lists and tasks.",
              )
            : current.error}
        </span>
        <button
          ref={retry}
          type="button"
          onClick={() => {
            if (stale) return operation.refresh();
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
  query: (Query & { calendar_lang?: Lang }) | null,
  revision: number,
  refresh: DetailRefresh | undefined,
  data: WorkspaceMeta | null,
  refreshDirectory: () => void,
  delay = 0,
) {
  const after = refresh?.session;
  const t = useText();
  const read = useQueryRead(
    {
      projectTasks: (tasks) => {
        if (
          query?.calendar_lang &&
          tasks.some(
            (task) =>
              task.calendar_hint !== null &&
              (typeof task.calendar_hint !== "string" ||
                !task.calendar_hint.trim()),
          )
        )
          throw Error(
            t(
              "日历任务未能核实，请重试。",
              "Could not verify calendar tasks. Try again.",
            ),
          );
        return { tasks, after };
      },
      data,
      refresh: refreshDirectory,
    },
    data && query,
    revision,
    { delay },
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
