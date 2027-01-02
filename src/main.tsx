import { FileOutputs, OutputContext } from "./file-outputs";
import { CategoryCreations } from "./category-creations";
import {
  categoryLabels,
  CategoryLabels,
  identityCodes,
} from "./category-labels";
import { useTaskRead, type DetailRefresh } from "./query-read";
import { useEntryReturn } from "./entry-return";
import {
  useMemo,
  useCallback,
  useSyncExternalStore,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  PanelLeftClose,
  PanelLeftOpen,
  Menu,
  CalendarDays,
  Sun,
  Star,
  ListTodo,
  Inbox,
  Trash2,
  Tags,
  Settings2,
  ChartNoAxesCombined,
  Waypoints,
  Database,
  KeyRound,
  CalendarClock,
  FolderInput,
  Folder,
  Check,
  RefreshCw,
  X,
} from "lucide-react";
import {
  Language,
  Preferences,
  available,
  call,
  errorMessage,
  useClock,
  localRead,
  localWrite,
  useDate,
  useText,
  type Query,
  type ListWrite,
  actionMessage,
  type Task,
  type WorkspaceMeta,
  type Prefs,
} from "./model";
import { TaskViewHelp } from "./page-help";
import { Modal } from "./controls";
import { ClockNotice, DesktopTime } from "./desktop-time";
import { Editor } from "./editor";
import { getTask, type Detail } from "./task-command";
import {
  applyCommit,
  sameProjection,
  tagCatalog,
  withList,
  type EditorSnapshot,
  type Refresh,
} from "./detail-session";
import type { ReloadCheck } from "./checked-action";
import { OperationContext, Operations } from "./operation-state";
import { useBoardWrites } from "./board-writes";
import type { RowIdentity } from "./row-decisions";
import { Filters, TaskList } from "./task-list";
import { Catalog } from "./catalog";
import { Calendar } from "./calendar";
import { scopeOwner, useTaskScope } from "./filter-scope";
import { Settings } from "./settings";
import { About, appIcon, useAboutMenu } from "./about";
import { AiAccess, Statistics } from "./insights";
import { Devices } from "./devices";
import { useFileFeedback } from "./file-feedback";
import { DataSettings } from "./data-settings";
import { Selection } from "./selection";
import type { LastReview } from "./export-members";
import { usePageTransition } from "./navigation";
import "./style.css";
import "./navigation.css";

type RouteEntry = [string, string, string, ComponentType<{ size?: number }>];
const tasks: RouteEntry[] = [
  ["all", "全部任务", "All tasks", ListTodo],
  ["today", "今天", "Today", Sun],
  ["planned", "已计划", "Planned", CalendarClock],
  ["important", "重要", "Important", Star],
  ["calendar", "日历", "Calendar", CalendarDays],
];
const tools: RouteEntry[] = [
  ["catalog", "分类管理", "Categories", Tags],
  ["ai", "AI 访问", "AI access", KeyRound],
  ["stats", "统计", "Statistics", ChartNoAxesCombined],
  ["devices", "设备与同步", "Devices and sync", Waypoints],
  ["data", "数据与备份", "Data and backup", Database],
  ["settings", "设置", "Settings", Settings2],
];
const recovery: RouteEntry[] = [
  ["unassigned", "未归属清单", "Unassigned", FolderInput],
  ["trash", "回收站", "Trash", Trash2],
];
const allRoutes = [...tasks, ...tools, ...recovery];
const isTaskPage = (page: string) =>
  page.startsWith("list/") ||
  ["all", "today", "planned", "important", "unassigned", "trash"].includes(
    page,
  );
function App() {
  const [about, setAbout] = useState(false);
  const [prefs, setPrefs] = useState<Prefs>(() =>
    localRead("preferences", {
      lang: navigator.language.startsWith("en") ? "en" : "zh-CN",
      appearance: "system",
      week: 1,
      dates: "localized",
    }),
  );
  useAboutMenu(prefs.lang, setAbout);
  useEffect(() => {
    localWrite("preferences", prefs);
    document.documentElement.lang = prefs.lang;
    document.documentElement.dataset.appearance = prefs.appearance;
  }, [prefs]);
  return (
    <Preferences.Provider value={prefs}>
      <Language.Provider value={prefs.lang}>
        <DesktopTime preference={prefs.timezone}>
          <Workspace
            prefs={prefs}
            setPrefs={setPrefs}
            showAbout={() => setAbout(true)}
          />
        </DesktopTime>
        {about && <About close={() => setAbout(false)} />}
      </Language.Provider>
    </Preferences.Provider>
  );
}
// A task can leave its view, including moving to Trash. Reviewing a
// missing receipt must never require restoring or changing that task.
function PendingTaskChecks({
  store,
  workspace,
  open,
}: {
  store: Operations;
  workspace: string;
  open: (id: string) => void;
}) {
  useSyncExternalStore(store.subscribe, store.version);
  const t = useText();
  const ids = store.unresolved(workspace);
  if (!ids.length) return null;
  const codes = identityCodes(ids);
  return (
    <div role="alert" className="error inline wrap">
      <span>
        {t("有任务操作的结果尚未确认。", "Task actions need review.")}
      </span>
      {ids.map((id, i) => (
        <button
          key={id}
          data-task-check=""
          aria-haspopup="dialog"
          onClick={() => open(id)}
        >
          {t("核对任务", "Check task")} · {codes[i]}
        </button>
      ))}
    </div>
  );
}

type Draft = {
  checkOnly?: boolean;
  session: number;
  detached?: EditorSnapshot;
  id?: string;
  openedFrom?: Query;
  fromCreation?: boolean;
  task?: Detail;
  planned?: string;
  due?: string;
  readError?: string;
  checking?: boolean;
  missingAttachments?: string[];
  attempt?: number;
};
function sameWorkspace(a: WorkspaceMeta | null, b: WorkspaceMeta | null) {
  return (
    !!a && a.workspace_id === b?.workspace_id && a.writer_id === b.writer_id
  );
}
function Workspace({
  prefs,
  setPrefs,
  showAbout,
}: {
  prefs: Prefs;
  setPrefs: (p: Prefs) => void;
  showAbout: () => void;
}) {
  const t = useText(),
    formatDate = useDate(),
    lang = prefs.lang;
  const [page, setPage] = useState(() => localRead("page", "all"));
  const [drawer, setDrawer] = useState(false),
    [narrow, setNarrow] = useState(
      () => matchMedia("(max-width: 720px)").matches,
    );
  const [data, setData] = useState<EditorSnapshot | null>(null),
    [revision, setRevision] = useState(0),
    [loadError, setLoadError] = useState(""),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const [filters, setFilters] = useState<Query>(() => localRead("filters", {})),
    [sortChoice, setSort] = useState<
      Record<string, { sort: string; version: string | null }>
    >({});
  const [fromSelection, setFromSelection] = useState(false);
  const checkQuick = useRef<(() => void) | null>(null);
  const resumeQuick = useRef<(() => boolean) | undefined>(undefined);
  const [created, setCreated] = useState<{
    id: string;
    title: string;
    destination?: string;
  }>();
  const returnFromSelection = useRef(false);
  const [selection, setSelection] = useState(
    () => new Map<string, "checking" | "selected">(),
  );
  const [selecting, setSelecting] = useState(false);
  const [selectionFault, setSelectionFault] = useState<{
    id: string;
    title: string;
    stale: boolean;
  }>();
  const pendingSelection = useRef(new Map<string, symbol>());
  const selected = useMemo(
    () =>
      Array.from(selection.values()).includes("checking")
        ? null
        : [...selection.keys()],
    [selection],
  );
  const [detail, renderDetail] = useState<Draft | null>(null),
    [quickId, setQuickId] = useState(0),
    [quickOwner, setQuickOwner] = useState<{
      workspace: string;
      data: EditorSnapshot;
      labels: ReturnType<typeof categoryLabels>;
      list?: string;
    }>();
  const [detailRefresh, setDetailRefresh] = useState<
    DetailRefresh & { after: number }
  >();
  const workspaceRetry = useRef<HTMLButtonElement>(null);
  // Reads and receipts can arrive in the same React batch. Serialize them
  // against the last accepted snapshot, including before the next paint.
  const latestDetail = useRef<Draft | null>(null);
  const latestMeta = useRef<EditorSnapshot | null>(null);
  const setDetail = useCallback(
    (change: Draft | null | ((current: Draft | null) => Draft | null)) => {
      const next =
        typeof change === "function" ? change(latestDetail.current) : change;
      latestDetail.current = next;
      renderDetail(next);
      return next;
    },
    [],
  );
  const { day, zone, unsupported, switching } = useClock();
  const nextDetailSession = useRef(0),
    nextDetailRefresh = useRef(0),
    main = useRef<HTMLElement>(null),
    restoreScroll = useRef(true),
    scroll = useRef<Record<string, number>>(localRead("scroll", {}));
  const list = page.startsWith("list/") ? page.slice(5) : undefined,
    calendar = page === "calendar";
  const taskPage = isTaskPage(page);
  const shared = data?.views.find((v) => v.id === list),
    sort =
      sortChoice[page]?.sort || shared?.sort || shared?.base?.sort || "created";
  const query: Query = {
    ...filters,
    view: list || calendar ? "all" : page,
    ...(list ? { list_ids: [list] } : {}),
    sort,
    today: day,
    timezone: zone,
  };
  const labels = useMemo(() => categoryLabels(data, lang), [data, lang]);
  // A pending or failed initial read cannot establish that the list is gone.
  const unavailable = !!list && !!data && !labels.lists.has(list);
  const workspace = JSON.stringify([data?.workspace_id, data?.writer_id]);
  const [scope, setScope] = useTaskScope(workspace);
  // A late export can only update the previous writer's own comparison.
  const lastReview = useMemo<LastReview>(
    () => ({ current: null }),
    [workspace],
  );
  // Keep an unsaved quick entry attached to its source, including edits
  // typed while another window or a pairing request adopts a workspace.
  const previous =
    quickOwner && quickOwner.workspace !== workspace ? quickOwner : undefined;
  const modalLabels = useMemo(
    () => (detail?.detached ? categoryLabels(detail.detached, lang) : labels),
    [detail?.detached, labels, lang],
  );
  const quickDraft = !!quickOwner && !previous;
  const trackDraft = useCallback(
    (dirty: boolean) => {
      if (!data || previous) return;
      setQuickOwner(dirty ? { workspace, data, labels, list } : undefined);
    },
    [data, labels, list, workspace, previous],
  );
  const clearQuick = () => {
    setQuickOwner(undefined);
    setQuickId((x) => x + 1);
  };
  useLayoutEffect(() => {
    const resume = resumeQuick.current;
    resumeQuick.current = undefined;
    if (resume?.())
      document.getElementById("quick-title")?.focus({ preventScroll: true });
  }, [quickId]);
  const key = JSON.stringify([workspace, query]);
  const currentIdentity = useRef(""),
    requested = useRef(0),
    waitingGroup = useRef(0),
    [groupRead, setGroupRead] = useState(0),
    timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A reload replaces the JS realm, not the native writer. The first
  // read follows a single barrier shared by concurrent startup refreshes.
  const opening = useRef<Promise<void> | undefined>(undefined);
  const [interrupted, setInterrupted] = useState(false);
  const [checks, setChecks] = useState<ReloadCheck[]>([]);
  const load = useCallback(async () => {
    const n = ++requested.current;
    const atRequest = latestDetail.current?.task;
    try {
      if (!latestMeta.current) {
        opening.current ??= call<{ markers: string[] }>("window_checkpoint")
          .then((snapshot) =>
            call<{ retired: number; checks: ReloadCheck[] }>(
              "begin_window",
              snapshot,
            ),
          )
          .then(({ retired, checks }) => {
            setChecks(checks);
            if (retired > 0) setInterrupted(true);
          })
          .catch((error) => {
            opening.current = undefined;
            throw error;
          });
        await opening.current;
      }
      const result = await call<WorkspaceMeta>("workspace_meta");
      const identity = JSON.stringify([
        result.workspace_id,
        result.writer_id,
        result.revision,
      ]);
      if (n !== requested.current) return;
      // A refused group choice needs a fresh directory even when the
      // revision is unchanged. An older in-flight read cannot satisfy it.
      if (waitingGroup.current && n >= waitingGroup.current) {
        waitingGroup.current = 0;
        setGroupRead(n);
      }
      setLoadError("");
      // A notification may already have produced the matching revision.
      // A successful post-close read also settles an unchanged workspace.
      setDetailRefresh((p) => (p && p.after <= n ? undefined : p));
      if (identity !== currentIdentity.current) {
        const snapshot = { ...result, catalog: tagCatalog(result.tags) };
        const previous = latestMeta.current;
        if (previous && !sameWorkspace(previous, result)) {
          checkQuick.current?.();
          // A fresh workspace can still have a calendar creation dialog.
          // Keep its native inputs mounted against the old directory.
          setDetail((d) =>
            d && !d.id ? { ...d, detached: d.detached ?? previous } : null,
          );
          setSort({});
          pendingSelection.current.clear();
          setSelectionFault(undefined);
          setSelection(new Map());
          setCreated(undefined);
          setMessage("");
          setError("");
          setDetailRefresh(undefined);
          setFilters({});
        }
        currentIdentity.current = identity;
        latestMeta.current = snapshot;
        setDetail((d) => {
          // A newer detail may have arrived after this metadata was read.
          // The revision change will refresh it without a temporary rollback.
          if (!d?.task || d.task !== atRequest) return d;
          const task = withList(d.task, result.lists);
          return task === d.task ? d : { ...d, task };
        });
        setData(snapshot);
        setRevision((x) => x + 1);
      }
    } catch (e) {
      if (n === requested.current) setLoadError(errorMessage(e));
    }
  }, [setDetail]);
  const refresh = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      void load();
    }, 30);
  }, [load]);
  const operations = useMemo(
    () => new Operations(data?.writer_id, checks),
    [data?.writer_id, checks],
  );
  const fileFeedback = useFileFeedback(
    page === "data" || !!operations.get("restore_backup").uncertain,
    data ? scopeOwner(data) : undefined,
  );
  const categoryCreations = useMemo(() => new CategoryCreations(), [workspace]);
  const outputs = useMemo(() => new FileOutputs(), [workspace]);
  const board = useBoardWrites(workspace, refresh);
  const taskRead = useTaskRead(
    taskPage && !unavailable ? query : null,
    revision,
    detailRefresh,
    data,
    refresh,
    60,
  );
  const ready = !switching && (unavailable || !!taskRead.value);
  useEntryReturn({
    scope: workspace + page,
    busy: !taskPage || drawer || !!detail,
    opener:
      taskPage &&
      !drawer &&
      detail?.openedFrom &&
      !detail.fromCreation &&
      !detail?.checkOnly &&
      detail?.id
        ? "task-entry-" + detail.id
        : undefined,
    ready,
    fallback: () => document.querySelector(".filters input[type=search]"),
    retry: taskRead.awaiting && loadError ? workspaceRetry : taskRead.retry,
  });
  useEffect(() => {
    void load();
    let off: UnlistenFn | undefined,
      active = true;
    void listen("workspace-changed", refresh)
      .then((fn) => {
        if (active) off = fn;
        else fn();
      })
      .catch(() => {});
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      off?.();
      window.removeEventListener("focus", refresh);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load, refresh]);
  useEffect(() => {
    const m = matchMedia("(max-width: 720px)");
    const change = () => {
      setNarrow(m.matches);
      setDrawer(false);
    };
    m.addEventListener("change", change);
    return () => m.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    localWrite("filters", filters);
  }, [filters]);
  useEffect(() => {
    if (taskPage && data) setScope(list ? { list: query } : query);
  }, [key, taskPage, list, setScope]);
  useEffect(() => {
    if (main.current && restoreScroll.current && (!taskPage || ready)) {
      main.current.scrollTop = scroll.current[page] || 0;
      restoreScroll.current = false;
    }
  }, [page, taskPage, ready]);
  useEffect(() => {
    if (!message) return;
    const tick = setTimeout(() => setMessage(""), 3500);
    return () => clearTimeout(tick);
  }, [message]);
  const transition = usePageTransition();
  function go(next: string, toSelection = false) {
    if (!main.current) return;
    if (next !== page && !restoreScroll.current) {
      scroll.current[page] = main.current.scrollTop;
      localWrite("scroll", scroll.current);
    }
    // The window may close before the next frame's snapshot callback.
    localWrite("page", next);
    transition(
      main.current,
      () => {
        if (next !== page) {
          setCreated(undefined);
          restoreScroll.current = !toSelection;
          if (!isTaskPage(next)) setSelecting(false);
          setFromSelection(toSelection);
        }
        setPage(next);
        setDrawer(false);
        setDetail(null);
        setError("");
      },
      next === page,
    );
  }
  const saved = () => {
    // A row or an older detail can finish after a quick-add receipt.
    // Only another creation, dismissal or navigation retires its shortcut.
    refresh();
    setMessage(t("本机已保存", "Saved on this device"));
  };
  const write = async (op: ListWrite, input: Record<string, unknown>) => {
    setError("");
    try {
      if (!data || !sameWorkspace(latestMeta.current, data)) return;
      if ((await board.run(op, { ...input, ...scopeOwner(data) })) !== "saved")
        return;
      if (!sameWorkspace(latestMeta.current, data)) return;
      if (op === "save_view")
        setSort((current) => {
          const key = "list/" + input.list_id;
          if (!current[key] || current[key] !== sortChoice[key]) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      saved();
    } catch (e) {
      if (!sameWorkspace(latestMeta.current, data)) return;
      if (
        /stale_version|task_left_query|workspace_changed|wrong_list|not_found|manual_sort_required/.test(
          errorMessage(e),
        )
      ) {
        refresh();
        setError(
          t(
            "内容已更新，请核对后重试。",
            "The data changed. Review it and try again.",
          ),
        );
      } else setError(actionMessage(e, t));
    }
  };
  const nav = (
    id: string,
    label: string,
    Icon: RouteEntry[3],
    code?: string,
  ) => (
    <button
      key={id}
      data-nav={id}
      title={label}
      aria-label={label}
      aria-current={page === id ? "page" : undefined}
      onClick={() => go(id)}
    >
      <Icon size={18} />
      <span>{label}</span>
      {code && <small aria-hidden="true" data-list-code={code} />}
    </button>
  );
  const navRows = (items: RouteEntry[]) =>
    items.map(([id, zh, en, Icon]) => nav(id, t(zh, en), Icon));
  const route = allRoutes.find((r) => r[0] === page);
  const name = unavailable
    ? t("此清单已不可用", "This list is unavailable")
    : route
      ? t(route[1], route[2])
      : ((list && labels.lists.get(list)) ?? t("清单", "List"));
  const canMove =
    !!list &&
    !unavailable &&
    sort === "manual" &&
    (!shared?.sort || shared.sort === "manual") &&
    !filters.text &&
    !filters.from &&
    !filters.to &&
    !filters.tag_ids?.length &&
    (!filters.state || filters.state === "all");
  const openDetail = (draft: Omit<Draft, "session">) =>
    setDetail({ ...draft, session: ++nextDetailSession.current });
  const session = detail?.session;
  const waitingForClock = switching && !detail?.task;
  function finishDetail({
    version,
    recheck,
  }: { version?: string; recheck?: boolean } = {}) {
    if (!detail) return;
    const current = latestDetail.current?.session === detail.session;
    // A receipt may follow Escape and even the first post-Escape query.
    // Protect the list again, even if someone reopened a different task.
    // Only the original session can close its editor.
    if (!current && (!version || !sameWorkspace(latestMeta.current, data)))
      return;
    if (detail.id && (calendar || version || recheck)) {
      setDetailRefresh({
        session: ++nextDetailRefresh.current,
        id: detail.id,
        after: requested.current + 1,
        // An older receipt cannot vouch for a newer session's changes.
        version:
          nextDetailSession.current === detail.session ? version : undefined,
      });
      refresh();
    }
    if (current) setDetail(null);
  }
  const closeDetail = (recheck = false) => finishDetail({ recheck });
  const refreshDetail: Refresh = (commit) => {
    if (commit === "verify" || (commit && "missingAttachment" in commit)) {
      if (latestDetail.current?.session !== session) {
        refresh();
        return;
      }
      setDetail((d) =>
        d?.session === session && d
          ? {
              ...d,
              ...(commit === "verify"
                ? { checking: true }
                : {
                    missingAttachments: [
                      ...(d.missingAttachments ?? []),
                      commit.missingAttachment,
                    ],
                  }),
              attempt: (d.attempt || 0) + 1,
            }
          : d,
      );
      return;
    }
    refresh();
    const snapshot = latestMeta.current;
    if (!commit || !snapshot) return;
    const next = setDetail((current) => {
      if (!current?.task || current.session !== session) return current;
      const task = applyCommit(current.task, commit, snapshot);
      return task === current.task ? current : { ...current, task };
    });
    // Compare a delayed receipt with the catalog used for this observation,
    // even if both arrived before React rendered the new directory.
    return next?.session === session && next?.task
      ? { task: next.task, deletedTags: snapshot.catalog.deleted }
      : undefined;
  };
  useEffect(() => {
    const id = detail?.id;
    if (!id || !data || waitingForClock) return;
    const readVersion = detail.task?.version;
    const identity = currentIdentity.current;
    let active = true;
    void getTask({
      ...scopeOwner(data),
      id,
      timezone: zone,
      // A row can move before the workspace change notification arrives.
      // Only guard initial entry, never discard an existing editor draft.
      ...(!detail.task && detail.openedFrom
        ? {
            expected_query: {
              ...detail.openedFrom,
              timezone: zone,
              today: day,
            },
          }
        : {}),
    })
      .then((row) => {
        if (identity !== currentIdentity.current) return;
        if (active && (detail.checking || detail.missingAttachments)) refresh();
        if (active)
          setDetail((d) => {
            if (
              !d ||
              d.session !== session ||
              d.attempt !== detail.attempt ||
              (d.task &&
                !d.checking &&
                !d.missingAttachments &&
                !d.readError &&
                sameProjection(d.task, row))
            )
              return d;
            // A commit receipt arrived during the read. Recheck only when
            // the returned snapshot cannot be ordered against that receipt.
            if (
              d.task?.version !== readVersion &&
              d.task?.version !== row.version
            )
              return row.version === readVersion &&
                !d.checking &&
                !d.missingAttachments
                ? d
                : { ...d, attempt: (d.attempt || 0) + 1 };
            return {
              ...d,
              task: row,
              readError: undefined,
              checking: false,
              missingAttachments: undefined,
            };
          });
      })
      .catch((e) => {
        if (identity !== currentIdentity.current) return;
        if (active && errorMessage(e).includes("workspace_changed")) {
          refresh();
          if (!detail.task) {
            finishDetail({ recheck: true });
            setError(
              t(
                "工作区已更新，请重新选择任务。",
                "Workspace changed. Choose the task again.",
              ),
            );
            return;
          }
        }
        if (active && errorMessage(e).includes("task_left_query")) {
          finishDetail({ recheck: true });
          setError(
            t(
              "任务已移出当前范围，请重新选择。",
              "This task left the current view. Choose a task again.",
            ),
          );
          return;
        }
        if (active)
          setDetail((d) =>
            d &&
            d.session === session &&
            d.attempt === detail.attempt &&
            (d.task?.version === readVersion ||
              d.checking ||
              d.missingAttachments)
              ? { ...d, readError: errorMessage(e) }
              : d,
          );
      });
    return () => {
      active = false;
    };
  }, [
    session,
    detail?.id,
    detail?.attempt,
    revision,
    waitingForClock,
    zone,
    day,
  ]);
  const openTask = (task: Task, openedFrom: Query = query) =>
    openDetail({ id: task.id, openedFrom });
  useLayoutEffect(() => {
    if (!returnFromSelection.current) return;
    returnFromSelection.current = false;
    const scope = main.current?.querySelector<HTMLSelectElement>(
      ".export-panel select:enabled",
    );
    (scope ?? main.current?.querySelector("h1"))?.focus();
  }, [selection]);
  function clearSelection(id?: string) {
    if (!id) {
      pendingSelection.current.clear();
      setSelection(new Map());
      return;
    }
    pendingSelection.current.delete(id);
    setSelection((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }
  const selectTask = async (
    task: Task,
    checked: boolean,
    identity: RowIdentity,
  ) => {
    if (!data || !sameWorkspace(latestMeta.current, data)) return;
    const mark = (state?: "checking" | "selected") =>
      setSelection((previous) => {
        const next = new Map(previous);
        if (state) next.set(task.id, state);
        else next.delete(task.id);
        return next;
      });
    if (!checked) return clearSelection(task.id);
    // Clearing then rechecking the same ID is a new decision, even in
    // the same window and at the same revision.
    const token = Symbol();
    pendingSelection.current.set(task.id, token);
    const valid = () =>
      pendingSelection.current.get(task.id) === token &&
      sameWorkspace(latestMeta.current, data);
    // The checkbox stays disabled while its row is checked. No partial set
    // is exportable, even if the user leaves for Data before the reply.
    mark("checking");
    try {
      await call("check_task_selection", {
        expected_row: identity,
        ...scopeOwner(data),
        ...labels.review(task.list_id),
        id: task.id,
        expected_query: query,
        expected_version: task.version,
      });
      // A switch resets selection. A delayed check from the old UI must
      // neither reselect its row nor undo a newer choice of the same ID.
      if (valid()) {
        mark("selected");
        setSelectionFault((f) => (f?.id === task.id ? undefined : f));
      }
    } catch (e) {
      if (!valid()) return;
      mark();
      refresh();
      // A normal page error above the list moves the next checkbox under
      // the pointer. Use the fixed status slot, including on short windows.
      setSelectionFault({
        id: task.id,
        title: task.title,
        stale: /task_left_query|stale_version|workspace_changed/.test(
          errorMessage(e),
        ),
      });
    } finally {
      if (valid()) pendingSelection.current.delete(task.id);
    }
  };
  const lists = available(data?.lists || []),
    groups = available(data?.groups || []),
    byGroup = new Map<string, typeof lists>();
  const groupIds = new Set(groups.map((g) => g.id));
  for (const item of lists) {
    const id =
      item.group_id && groupIds.has(item.group_id) ? item.group_id : "";
    const group = byGroup.get(id) || [];
    group.push(item);
    byGroup.set(id, group);
  }
  const rail = useRef<HTMLElement>(null);
  const listCodes = useMemo(() => {
    // Match the host's short qualifier. Different labels can share the
    // same clipped beginning, so detect prefix ties across all live lists.
    const codes = new Map<string, string>();
    const prefixes = new Map<string, string>();
    for (const id of labels.lists.keys()) {
      if (id === "inbox") continue;
      const prefix = id.slice(0, 8);
      const first = prefixes.get(prefix);
      if (first) codes.set(first, first);
      else prefixes.set(prefix, id);
      codes.set(id, first ? id : prefix);
    }
    return codes;
  }, [labels.lists]);
  useLayoutEffect(() => {
    // Measure the rendered label at its actual width and weight. Share one
    // observer and batch reads before writes, without rendering the task view.
    const observer = new ResizeObserver((entries) => {
      const clipped = entries.map(
        ({ target }) => target.scrollWidth > target.clientWidth,
      );
      entries.forEach(({ target }, i) =>
        target.parentElement?.toggleAttribute("data-clipped", clipped[i]),
      );
    });
    rail.current
      ?.querySelectorAll("button:has([data-list-code]) span")
      .forEach((label) => observer.observe(label));
    return () => observer.disconnect();
  }, [listCodes, drawer, narrow, page]);
  const listNav = (id: string) =>
    (byGroup.get(id) || []).map((l) =>
      nav(
        "list/" + l.id,
        labels.lists.get(l.id)!,
        l.id === "inbox" ? Inbox : Folder,
        listCodes.get(l.id),
      ),
    );
  const navigation = (
    <nav className="nav-scroll" ref={rail}>
      <section>
        <h3>{t("工作区", "Workspace")}</h3>
        {navRows(tasks)}
      </section>
      <section>
        <h3>{t("我的清单", "My lists")}</h3>
        {listNav("")}
        {groups.map((g) => (
          <div key={g.id}>
            <p className="group-label" title={labels.groups.get(g.id)}>
              {labels.groups.get(g.id)}
            </p>
            {listNav(g.id)}
          </div>
        ))}
      </section>
      <section>
        <h3>{t("管理", "Manage")}</h3>
        {navRows(tools)}
        {navRows(recovery)}
      </section>
    </nav>
  );
  return (
    <WorkspaceShell
      operations={operations}
      outputs={outputs}
      navigation={navigation}
      labels={labels}
      narrow={narrow}
      drawer={drawer}
      closeDrawer={() => setDrawer(false)}
    >
      <div className="main-shell">
        <div className="top-bar">
          <div className="inline">
            {narrow && (
              <button
                className="icon"
                aria-label={t("打开导航", "Open navigation")}
                aria-haspopup="dialog"
                onClick={() => setDrawer(true)}
              >
                <Menu size={18} />
              </button>
            )}
            {(taskPage ||
              calendar ||
              ["settings", "stats", "data"].includes(page)) && (
              <span className="eyeline">{formatDate(day)}</span>
            )}
          </div>
          <div className="workspace-status">
            {selectionFault && (
              <div role="alert" className="selection-alert">
                <bdi title={selectionFault.title}>{selectionFault.title}</bdi>
                <span>
                  {selectionFault.stale && t("已更新，", "Task changed. ")}
                  {t("未选中该任务。请重选。", "Not selected. Try again.")}
                </span>
                <strong aria-hidden="true">
                  {t("未选中", "Not selected")}
                </strong>
                <button
                  className="icon"
                  aria-label={t("关闭错误", "Dismiss error")}
                  onClick={() => setSelectionFault(undefined)}
                >
                  <X size={16} />
                </button>
              </div>
            )}
            {created && (
              <div className="save-feedback created-result" role="status">
                <Check size={15} />
                <span title={created.title}>
                  {created.destination
                    ? t("已保存到", "Saved to ") + created.destination
                    : t("本机已保存", "Saved on this device")}
                </span>
                <button
                  key={created.id}
                  className="link"
                  aria-haspopup="dialog"
                  aria-description={created.title}
                  onClick={() =>
                    openDetail({
                      id: created.id,
                      fromCreation: true,
                      openedFrom: { view: "all" },
                    })
                  }
                >
                  {t("查看任务", "View task")}
                </button>
                <button
                  className="icon"
                  aria-label={t("关闭保存提示", "Dismiss saved notice")}
                  onClick={() => setCreated(undefined)}
                >
                  <X size={14} />
                </button>
              </div>
            )}
            {message && (
              <div className="save-feedback saved-note" role="status">
                <Check size={15} />
                <span title={message}>{message}</span>
              </div>
            )}
            <button className="subtle status" onClick={() => go("devices")}>
              <span className="online-dot" />
              {t("本机工作区", "On this device")}
            </button>
          </div>
        </div>
        <main ref={main}>
          <div className="page">
            <header className="page-heading help-anchor">
              <div>
                <div className="page-title" key={page}>
                  <h1 tabIndex={-1} title={name}>
                    {name}
                  </h1>
                  <TaskViewHelp page={page} />
                </div>
              </div>
              {!taskPage && (
                <button
                  className="icon"
                  aria-label={t("刷新工作区", "Refresh workspace")}
                  onClick={refresh}
                >
                  <RefreshCw size={17} />
                </button>
              )}
            </header>
            {!detail && <ClockNotice />}
            {unsupported && !switching && (
              <p role="alert" className="error">
                {t(
                  `当前设备无法使用 ${unsupported}，暂用 UTC。请在设置中选择时区。`,
                  `This device cannot use ${unsupported}. Using UTC until you select a time zone in Settings.`,
                )}
              </p>
            )}
            {loadError && (
              <div role="alert" className="error line">
                <span>{loadError}</span>
                <div className="inline">
                  <button
                    ref={workspaceRetry}
                    onClick={() => {
                      setLoadError("");
                      void load();
                    }}
                  >
                    {t("重试", "Retry")}
                  </button>
                  {data && !detailRefresh && (
                    <button
                      className="icon"
                      aria-label={t("关闭错误", "Dismiss error")}
                      onClick={() => setLoadError("")}
                    >
                      <X size={16} />
                    </button>
                  )}
                </div>
              </div>
            )}
            {interrupted && (
              <div role="alert" className="error inline wrap">
                <span>
                  {t(
                    "窗口已重新载入，已停止尚未执行的请求。请核对当前内容，已提交的更改仍会保留。",
                    "Window reloaded. Pending requests were stopped. Review the current data. Committed changes are retained.",
                  )}
                </span>
                <button onClick={() => setInterrupted(false)}>
                  {t("知道了", "Got it")}
                </button>
              </div>
            )}
            {/* Keep the opener mounted behind its modal for Escape. */}
            {(!detail || detail.checkOnly) && data && (
              <PendingTaskChecks
                key={workspace}
                store={operations}
                workspace={data.workspace_id}
                open={(id) => openDetail({ id, checkOnly: true })}
              />
            )}
            {board.notice}
            {error && (
              <div role="alert" className="error line">
                <span>{error}</span>
                <div className="inline">
                  <button
                    onClick={() => {
                      setError("");
                      refresh();
                    }}
                  >
                    {t("刷新工作区", "Refresh workspace")}
                  </button>
                  <button
                    className="icon"
                    aria-label={t("关闭错误", "Dismiss error")}
                    onClick={() => setError("")}
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>
            )}
            {!data && !loadError && (
              <p role="status">{t("正在打开工作区…", "Opening workspace…")}</p>
            )}
            {data && (
              <>
                {(selection.size > 0 || (taskPage && selecting)) && (
                  <Selection
                    key={JSON.stringify([workspace, page, selection.size > 0])}
                    data={data}
                    ids={selected}
                    count={selection.size}
                    exportSelected={
                      page === "data" ? undefined : () => go("data", true)
                    }
                    clear={(id) => {
                      returnFromSelection.current = !id || selection.size === 1;
                      clearSelection(id);
                    }}
                    refresh={refresh}
                  />
                )}
                {unavailable && (
                  <div className="inline wrap" role="status">
                    <span className="meta">
                      {t(
                        "原清单中的任务可在未归属清单中查找。新增任务前请先选择清单。",
                        "Look for these tasks in Unassigned. Choose another list before adding a task.",
                      )}
                    </span>
                    <button
                      type="button"
                      className="link"
                      onClick={() => go("unassigned")}
                    >
                      {t("查看未归属任务", "View unassigned tasks")}
                    </button>
                  </div>
                )}
                <div
                  hidden={
                    !taskPage || page === "trash" || page === "unassigned"
                  }
                >
                  <CategoryLabels.Provider value={previous?.labels ?? labels}>
                    <Editor
                      key={(previous?.workspace ?? workspace) + quickId}
                      snapshot={previous?.data ?? data}
                      defaultList={previous ? previous.list : list}
                      quick
                      quickView={page}
                      checkQuick={checkQuick}
                      detached={!!previous}
                      onDraft={trackDraft}
                      close={clearQuick}
                      refresh={() => {
                        refresh();
                        return undefined;
                      }}
                      saved={(_version, _ordinary, receipt, resume) => {
                        if (!sameWorkspace(latestMeta.current, data)) return;
                        resumeQuick.current = resume;
                        clearQuick();
                        if (receipt) {
                          refresh();
                          setMessage("");
                          setCreated({
                            id: receipt.id,
                            destination: labels.lists.get(receipt.list_id),
                            title: receipt.title,
                          });
                        } else saved();
                      }}
                    />
                  </CategoryLabels.Provider>
                </div>
                {(taskPage || calendar) && (
                  <Filters
                    data={data}
                    view={query.view}
                    filters={filters}
                    set={setFilters}
                    list={list}
                    calendar={calendar}
                  />
                )}
                {taskRead.failure}
                {taskPage && (
                  <TaskList
                    rows={taskRead.previous?.tasks ?? []}
                    data={data}
                    query={query}
                    list={list}
                    sort={sort}
                    failed={!!taskRead.failure}
                    unavailable={unavailable}
                    choiceVersion={sortChoice[page]?.version}
                    setSort={(value, version) =>
                      setSort((current) => ({
                        ...current,
                        [page]: { sort: value, version },
                      }))
                    }
                    canMove={canMove}
                    selection={selecting}
                    setSelection={setSelecting}
                    selected={selection}
                    select={selectTask}
                    open={openTask}
                    write={write}
                    ready={ready}
                  />
                )}
                {calendar && (
                  <Calendar
                    base={query}
                    revision={revision}
                    dialog={detail}
                    otherModal={drawer}
                    refreshing={detailRefresh}
                    workspace={workspace}
                    data={data}
                    refresh={refresh}
                    workspaceError={!!loadError}
                    workspaceRetry={workspaceRetry}
                    open={openTask}
                    create={(planned, due) => openDetail({ planned, due })}
                    scope={setScope}
                  />
                )}
                {page === "catalog" && (
                  <Catalog
                    write={board.run}
                    key={workspace}
                    data={data}
                    groupRead={groupRead}
                    awaitGroupRead={() =>
                      sameWorkspace(latestMeta.current, data)
                        ? (waitingGroup.current = requested.current + 1)
                        : 0
                    }
                    creations={categoryCreations}
                    updated={() => {
                      if (sameWorkspace(latestMeta.current, data)) saved();
                    }}
                    refresh={() => {
                      if (sameWorkspace(latestMeta.current, data)) refresh();
                    }}
                  />
                )}
                {page === "settings" && (
                  <Settings
                    prefs={prefs}
                    change={setPrefs}
                    owner={scopeOwner(data)}
                    refresh={refresh}
                    showAbout={showAbout}
                  />
                )}
                {page === "ai" && (
                  <AiAccess key={workspace} data={data} refresh={refresh} />
                )}
                {page === "stats" && (
                  <Statistics scope={scope} data={data} refresh={refresh} />
                )}
                {page === "devices" && (
                  <Devices
                    key={data.writer_id}
                    owner={scopeOwner(data)}
                    quickDraft={quickDraft}
                    refresh={refresh}
                  />
                )}
                {page === "data" && (
                  <DataSettings
                    fromSelection={fromSelection}
                    feedback={fileFeedback}
                    quickDraft={quickDraft}
                    data={data}
                    filterScope={scope}
                    selected={selected}
                    lastReview={lastReview}
                    refresh={refresh}
                  />
                )}
                {detail && (
                  <Modal
                    title={
                      detail.checkOnly
                        ? t("核对任务操作", "Review task action")
                        : detail.id
                          ? t("任务详情", "Task details")
                          : t("新增任务", "New task")
                    }
                    close={closeDetail}
                    restoreFocus={
                      !!detail.checkOnly || !!detail.fromCreation || !detail.id
                    }
                    fallback={() => {
                      // Acknowledging a result removes its opener.
                      if (detail.checkOnly) {
                        const next =
                          main.current?.querySelector<HTMLButtonElement>(
                            "[data-task-check]",
                          );
                        if (next) return next;
                      }
                      return calendar
                        ? document.querySelector<HTMLElement>(
                            "#day-undated[aria-pressed=true],.day[aria-pressed=true]",
                          )
                        : document.querySelector<HTMLElement>(
                            "input[type=search], .page-heading > button",
                          );
                    }}
                  >
                    <ClockNotice />
                    {detail.readError && (
                      <div className="error" role="alert">
                        {detail.readError}{" "}
                        <button
                          onClick={() =>
                            setDetail(
                              (d) =>
                                d && {
                                  ...d,
                                  readError: undefined,
                                  attempt: (d.attempt || 0) + 1,
                                },
                            )
                          }
                        >
                          {t("重新读取", "Retry loading")}
                        </button>
                      </div>
                    )}
                    {detail.id && !detail.task && !detail.readError && (
                      <p role="status">{t("正在读取任务…", "Loading task…")}</p>
                    )}
                    {(!detail.id || detail.task) && (
                      <CategoryLabels.Provider value={modalLabels}>
                        <Editor
                          key={detail.session}
                          checkOnly={detail.checkOnly}
                          snapshot={detail.detached ?? data}
                          detached={!!detail.detached}
                          task={detail.task}
                          readFailed={!!detail.readError || !!detail.checking}
                          missingAttachments={detail.missingAttachments}
                          defaultList={list}
                          planned={detail.planned}
                          due={detail.due}
                          close={closeDetail}
                          refresh={refreshDetail}
                          saved={(version, ordinary) => {
                            if (sameWorkspace(latestMeta.current, data)) {
                              if (
                                latestDetail.current?.session === detail.session
                              )
                                saved();
                              // Keep the ordinary-save acknowledgement promised
                              // after Escape, without attributing it to the open draft.
                              else if (ordinary)
                                setMessage(
                                  (current) =>
                                    current ||
                                    t(
                                      "上一笔编辑 · 本机已保存",
                                      "Previous edit saved on this device",
                                    ),
                                );
                            }
                            finishDetail({ version });
                          }}
                        />
                      </CategoryLabels.Provider>
                    )}
                  </Modal>
                )}
              </>
            )}
          </div>
        </main>
      </div>
    </WorkspaceShell>
  );
}

// Collapsing the rail changes its layout only. Keeping that state here lets
// React reuse the workspace children, even with thousands of visible tasks.
function WorkspaceShell({
  operations,
  outputs,
  labels,
  navigation,
  children,
  narrow,
  drawer,
  closeDrawer,
}: {
  operations: Operations;
  outputs: FileOutputs;
  labels: ReturnType<typeof categoryLabels>;
  navigation: ReactNode;
  children: ReactNode;
  narrow: boolean;
  drawer: boolean;
  closeDrawer: () => void;
}) {
  const t = useText();
  const [compact, setCompact] = useState(() => localRead("compact", false));
  useEffect(() => {
    localWrite("compact", compact);
  }, [compact]);
  return (
    <div className={compact && !narrow ? "shell compact" : "shell"}>
      {!narrow && (
        <aside className="sidebar">
          <header className="brand">
            <img className="brand-mark" src={appIcon} alt="" />
            <b>ListCove</b>
          </header>
          {navigation}
          <footer className="rail-bottom">
            <button
              className="subtle"
              aria-label={t("展开或折叠侧栏", "Expand or collapse sidebar")}
              aria-expanded={!compact}
              onClick={() => setCompact((value) => !value)}
            >
              {compact ? (
                <PanelLeftOpen size={18} />
              ) : (
                <PanelLeftClose size={18} />
              )}
              <span>{t("折叠侧栏", "Collapse sidebar")}</span>
            </button>
          </footer>
        </aside>
      )}
      {narrow && drawer && (
        <Modal title={t("导航", "Navigation")} close={closeDrawer}>
          <aside className="mobile-sidebar">{navigation}</aside>
        </Modal>
      )}
      <CategoryLabels.Provider value={labels}>
        <OperationContext.Provider value={operations}>
          <OutputContext.Provider value={outputs}>
            {children}
          </OutputContext.Provider>
        </OperationContext.Provider>
      </CategoryLabels.Provider>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
