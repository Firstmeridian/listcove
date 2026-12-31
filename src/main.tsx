import { categoryLabels, CategoryLabels } from "./category-labels";
import { useTaskRead, type DetailRefresh } from "./query-read";
import { useEntryReturn } from "./entry-return";
import {
  useMemo,
  useCallback,
  useEffect,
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
  labelOf,
  useClock,
  localRead,
  localWrite,
  useDate,
  useText,
  type Query,
  type ListWrite,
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
import type { RowIdentity } from "./row-decisions";
import { Filters, TaskList } from "./task-list";
import { Catalog } from "./catalog";
import { Calendar } from "./calendar";
import { scopeOwner, useTaskScope } from "./filter-scope";
import { Settings } from "./settings";
import { About, appIcon, useAboutMenu } from "./about";
import { AiAccess, Statistics } from "./insights";
import { Devices } from "./devices";
import { DataSettings } from "./data-settings";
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
type Draft = {
  session: number;
  detached?: EditorSnapshot;
  id?: string;
  openedFrom?: Query;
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
  const [selection, setSelection] = useState(
    () => new Map<string, "checking" | "selected">(),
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
  const taskPage =
    !!list ||
    ["all", "today", "planned", "important", "unassigned", "trash"].includes(
      page,
    );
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
  const workspace = JSON.stringify([data?.workspace_id, data?.writer_id]);
  const [scope, setScope] = useTaskScope(workspace);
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
  const key = JSON.stringify([workspace, query]);
  const currentIdentity = useRef(""),
    requested = useRef(0),
    timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = useCallback(async () => {
    const n = ++requested.current;
    const atRequest = latestDetail.current?.task;
    try {
      const result = await call<WorkspaceMeta>("workspace_meta");
      const identity = JSON.stringify([
        result.workspace_id,
        result.writer_id,
        result.revision,
      ]);
      if (n !== requested.current) return;
      setLoadError("");
      // A notification may already have produced the matching revision.
      // A successful post-close read also settles an unchanged workspace.
      setDetailRefresh((p) => (p && p.after <= n ? undefined : p));
      if (identity !== currentIdentity.current) {
        const snapshot = { ...result, catalog: tagCatalog(result.tags) };
        const previous = latestMeta.current;
        if (previous && !sameWorkspace(previous, result)) {
          // A fresh workspace can still have a calendar creation dialog.
          // Keep its native inputs mounted against the old directory.
          setDetail((d) =>
            d && !d.id ? { ...d, detached: d.detached ?? previous } : null,
          );
          setSort({});
          setSelection(new Map());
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
  const taskRead = useTaskRead(
    taskPage ? query : null,
    revision,
    detailRefresh,
    data,
    refresh,
    60,
  );
  const ready = !switching && !!taskRead.value;
  useEntryReturn({
    scope: workspace + page,
    busy: !taskPage || drawer || !!detail,
    opener:
      taskPage && !drawer && detail?.id ? "task-entry-" + detail.id : undefined,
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
    if (taskPage && data) setScope(query);
  }, [key, taskPage, setScope]);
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
  function go(next: string) {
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
        if (next !== page) restoreScroll.current = true;
        setPage(next);
        setDrawer(false);
        setDetail(null);
        setError("");
      },
      next === page,
    );
  }
  const saved = () => {
    refresh();
    setMessage(t("本机已保存", "Saved on this device"));
  };
  const write = async (op: ListWrite, input: Record<string, unknown>) => {
    setError("");
    try {
      if (!data || !sameWorkspace(latestMeta.current, data)) return;
      await call(op, { ...input, ...scopeOwner(data) });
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
      } else setError(errorMessage(e));
    }
  };
  const nav = (id: string, label: string, Icon: RouteEntry[3]) => (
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
    </button>
  );
  const navRows = (items: RouteEntry[]) =>
    items.map(([id, zh, en, Icon]) => nav(id, t(zh, en), Icon));
  const title = list ? data?.lists.find((l) => l.id === list) : null,
    route = allRoutes.find((r) => r[0] === page);
  const name = title
    ? (labels.lists.get(title.id) ?? labelOf(title, lang))
    : route
      ? t(route[1], route[2])
      : t("清单", "List");
  const canMove =
    !!list &&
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
    if (!checked) return mark();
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
      if (sameWorkspace(latestMeta.current, data)) mark("selected");
    } catch (e) {
      if (!sameWorkspace(latestMeta.current, data)) return;
      mark();
      refresh();
      setError(
        /task_left_query|stale_version|workspace_changed/.test(errorMessage(e))
          ? t(
              "任务已更新，未选中该任务。请核对后重新选择。",
              "This task changed and was not selected. Review it and select again.",
            )
          : errorMessage(e),
      );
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
  const listNav = (id: string) =>
    (byGroup.get(id) || []).map((l) =>
      nav(
        "list/" + l.id,
        labels.lists.get(l.id)!,
        l.id === "inbox" ? Inbox : Folder,
      ),
    );
  const navigation = (
    <nav className="nav-scroll">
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
                onClick={() => setDrawer(true)}
              >
                <Menu size={18} />
              </button>
            )}
            <span>{t("个人工作区", "Personal workspace")}</span>
            <i>/</i>
            <b>{name}</b>
          </div>
          <div className="workspace-status">
            {message && (
              <div className="save-feedback" role="status">
                <Check size={15} />
                {message}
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
                <div className="eyeline">{formatDate(day)}</div>
                <div className="page-title" key={page}>
                  <h1 title={name}>{name}</h1>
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
                      detached={!!previous}
                      onDraft={trackDraft}
                      close={clearQuick}
                      refresh={() => {
                        refresh();
                        return undefined;
                      }}
                      saved={() => {
                        if (!sameWorkspace(latestMeta.current, data)) return;
                        clearQuick();
                        saved();
                      }}
                    />
                  </CategoryLabels.Provider>
                </div>
                {(taskPage || calendar) && (
                  <Filters
                    data={data}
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
                    choiceVersion={sortChoice[page]?.version}
                    setSort={(value, version) =>
                      setSort((current) => ({
                        ...current,
                        [page]: { sort: value, version },
                      }))
                    }
                    canMove={canMove}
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
                    key={workspace}
                    data={data}
                    updated={saved}
                    refresh={refresh}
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
                    quickDraft={quickDraft}
                    data={data}
                    filterScope={scope}
                    selected={
                      Array.from(selection.values()).includes("checking")
                        ? null
                        : [...selection.keys()]
                    }
                    refresh={refresh}
                  />
                )}
                {detail && (
                  <Modal
                    title={
                      detail.id
                        ? t("任务详情", "Task details")
                        : t("新增任务", "New task")
                    }
                    close={closeDetail}
                    restoreFocus={!detail.id}
                    fallback={() =>
                      calendar
                        ? document.querySelector(
                            "#day-undated[aria-pressed=true],.day[aria-pressed=true]",
                          )
                        : document.querySelector("input[type=search]")
                    }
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
                          saved={(version) => {
                            finishDetail({ version });
                            saved();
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
  labels,
  navigation,
  children,
  narrow,
  drawer,
  closeDrawer,
}: {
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
        {children}
      </CategoryLabels.Provider>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
