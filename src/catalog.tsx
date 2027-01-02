import type { CategoryCreations, CategoryKind } from "./category-creations";
import type { BoardWrite } from "./board-writes";
import { DraftChoice, useDraftInput, useCategorySelect } from "./controls";
import { useQueryRead } from "./query-read";
import { scopeOwner } from "./filter-scope";
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Pencil, Trash2, Tags, Folder, FolderTree } from "lucide-react";
import {
  available,
  errorMessage,
  trimName,
  useText,
  type StoredCategory,
  type CatalogWrite,
  actionMessage,
  type Task,
  type WorkspaceMeta,
} from "./model";
import { PageHelp } from "./page-help";
import {
  categoryKey,
  categorySearchKey,
  conflictNames,
  useCategoryLabels,
} from "./category-labels";
import { useActivation } from "./activation";

function CategoryHelp() {
  const t = useText();
  return (
    <PageHelp label={t("分类有什么区别？", "How do categories work?")}>
      <dl>
        <dt>{t("标签", "Tags")}</dt>
        <dd>
          {t(
            "标记任务的特点，例如「电话」。一项任务可有多个标签。",
            "Mark tasks across lists, for example “Calls”. A task can have several tags.",
          )}
        </dd>
        <dt>{t("清单", "Lists")}</dt>
        <dd>
          {t(
            "存放任务，例如「采购」。一项任务最多属于一个清单。",
            "Keep tasks in one place, for example “Shopping”. A task can belong to at most one list.",
          )}
        </dd>
        <dt>{t("分组", "Groups")}</dt>
        <dd>
          {t(
            "把相关清单放在一起，例如把「采购」和「家务」归入「家庭」。",
            "Organize related lists. For example, group “Shopping” and “Chores” under “Home”.",
          )}
        </dd>
      </dl>
    </PageHelp>
  );
}

function ConflictChoice({
  target,
  field,
  candidates,
  busy,
  settle,
}: {
  target: string;
  field: "name" | "group_id";
  candidates: (string | null)[];
  busy: boolean;
  settle: (value: string | null, retire: () => void) => void;
}) {
  const t = useText(),
    id = useId(),
    { groups, groupTargets } = useCategoryLabels();
  const { guard, interrupt, interruption, clearInterruption } = useActivation();
  const isGroup = field === "group_id";
  const [selected, setSelected] = useState<{
    value: string | null;
    target: string;
  }>();
  const choice = selected?.value;
  const choiceTarget = (value: string | null) =>
    JSON.stringify([
      target,
      value,
      isGroup && value && groupTargets.get(value),
    ]);
  const stale = !!selected && selected.target !== choiceTarget(selected.value);
  useLayoutEffect(() => {
    if (stale) {
      setSelected(undefined);
      interrupt();
    }
  }, [stale]);
  const characters = new Map<string, string>();
  const hints = isGroup
    ? null
    : conflictNames(candidates, t, categoryKey, characters);
  const missing = (value: string | null) =>
    isGroup && value !== null && !groups.has(value);
  const options = candidates.every(missing)
    ? [...candidates, null]
    : candidates;
  return (
    <fieldset className="conflict inline wrap" disabled={busy}>
      <legend>
        {isGroup
          ? t(
              "分组冲突，选择要保留的分组",
              "Group conflict. Choose a group to keep.",
            )
          : t(
              "名称冲突，选择要保留的名称",
              "Name conflict. Choose a name to keep.",
            )}
      </legend>
      {interruption}
      {options.map((value) => {
        const { onClick, ...press } = guard(() => [choiceTarget(value)]);
        return (
          <label
            className="check"
            key={JSON.stringify(value)}
            {...press}
            onClickCapture={onClick}
          >
            <DraftChoice
              type="radio"
              name={id}
              disabled={missing(value)}
              checked={choice === value}
              onChange={(event) => {
                if (event.nativeEvent.defaultPrevented) {
                  event.currentTarget.checked = choice === value;
                  return;
                }
                clearInterruption();
                setSelected({ value, target: choiceTarget(value) });
              }}
            />
            {value === null
              ? t("无分组", "Ungrouped")
              : isGroup
                ? (groups.get(value) ??
                  t("分组已删除", "Group deleted") + " · " + value)
                : (hints?.get(value) ?? value)}
          </label>
        );
      })}
      {characters.size > 0 && (
        <details className="technical">
          <summary>{t("字符详情", "Character details")}</summary>
          {Array.from(characters, ([label, detail]) => (
            <p key={label}>
              <bdi>{label}</bdi>
              {detail && " · " + detail}
            </p>
          ))}
        </details>
      )}
      <button
        type="button"
        disabled={
          stale ||
          choice === undefined ||
          missing(choice) ||
          !options.includes(choice)
        }
        {...guard(
          () => [selected?.target],
          () => {
            if (choice !== undefined && !stale) {
              settle(choice, () => setSelected(undefined));
            }
          },
        )}
      >
        {isGroup
          ? t("确认分组", "Confirm group")
          : t("确认名称", "Confirm name")}
      </button>
    </fieldset>
  );
}

// Only an explicit destination depends on the group label. Keep a separate
// disabled option until the user selects again, even if the name changes back.
const reselect = "review-group";
const checkingGroup = "checking-group";
function useDestination(
  targets: ReadonlyMap<string, string>,
  original?: string | null,
  resumed?: { request: { group_id?: string }; destination?: string },
) {
  const [choice, setChoice] = useState<{ id: string; label?: string }>({
    id: resumed?.request.group_id ?? "",
    label: resumed?.destination,
  });
  const id = choice.id;
  const stale =
    id !== original && targets.has(id) && targets.get(id) !== choice.label;
  useLayoutEffect(() => {
    if (stale) setChoice({ id: reselect });
  }, [stale]);
  return [
    stale ? reselect : id,
    (id: string) => setChoice({ id, label: targets.get(id) }),
  ] as const;
}

// Keep native option identities through a keyboard/pointer selection. If an
// option disappears between input and change, removing its DOM node would
// silently select "Ungrouped" instead. Retire it on blur after React has
// read the choice, keeping a disabled placeholder for any invalid selection.
function GroupSelect({
  value,
  disabled,
  change,
}: {
  value: string;
  disabled: boolean;
  change: (id: string) => void;
}) {
  const t = useText();
  const { groups, groupTargets } = useCategoryLabels();
  const input = useCategorySelect(value, groupTargets, reselect, change);
  const [held, hold] = useState<ReadonlySet<string>>();
  const ids = useMemo(() => {
    const options = new Set(held);
    for (const id of groups.keys()) options.add(id);
    if (value) options.add(value);
    return options;
  }, [groups, held, value]);
  useLayoutEffect(() => {
    // Include options that arrived after focus. Release the snapshot on blur.
    if (held && ids.size > held.size) hold(ids);
  }, [held, ids]);
  return (
    <select
      aria-label={t("分组", "Group")}
      {...input}
      disabled={disabled}
      onFocus={() => hold(ids)}
      onBlur={() => hold(undefined)}
      onChange={(e) => change(e.currentTarget.value)}
    >
      <option value="">{t("无分组", "Ungrouped")}</option>
      {Array.from(ids, (id) => (
        <option key={id} disabled={!groups.has(id)} value={id}>
          {id === checkingGroup
            ? t("等待刷新分组", "Waiting for group refresh")
            : id === reselect
              ? t("分组已更改，请重新选择", "Group changed. Select again.")
              : (groups.get(id) ??
                t("分组已删除，请重新选择", "Group deleted. Choose another."))}
        </option>
      ))}
    </select>
  );
}

export function Catalog({
  creations,
  groupRead,
  awaitGroupRead,
  write,
  data,
  updated,
  refresh,
}: {
  creations: CategoryCreations;
  groupRead: number;
  awaitGroupRead: () => number;
  data: WorkspaceMeta;
  write: BoardWrite;
  updated: () => void;
  refresh: () => void;
}) {
  const t = useText(),
    labels = useCategoryLabels();
  const attempts = useSyncExternalStore(
    creations.subscribe,
    creations.snapshot,
  );
  const [kind, setKind] = useState<CategoryKind>(
      () =>
        (["tag", "list", "group"] as const).find(
          (k) => attempts[k]?.phase === "retry",
        ) ??
        (["tag", "list", "group"] as const).find((k) => attempts[k]) ??
        "tag",
    ),
    [q, setQ] = useState(""),
    [names, setNames] = useState({ tag: "", list: "", group: "" }),
    [listGroup, setGroup] = useDestination(
      labels.groupTargets,
      undefined,
      attempts.list,
    );
  const attempt = attempts[kind];
  const retry = attempt?.phase === "retry";
  const sending = attempt?.phase === "sending";
  const refused = attempt?.phase === "refused" ? attempt.message : undefined;
  const waiting =
    attempt?.phase === "refused" &&
    attempt.after !== undefined &&
    groupRead < attempt.after;
  const name = attempt?.request.name ?? names[kind],
    group = kind === "list" ? listGroup : "";
  const setName = (text: string) =>
    setNames((previous) => ({ ...previous, [kind]: text }));
  const { guard, interruption } = useActivation();
  // A refresh may replace the row while its form or confirmation is open.
  type Reviewed = StoredCategory & { target: string; caption: string };
  const [edited, setEdited] = useState<Reviewed>(),
    [newName, setNewName] = useState(""),
    [newGroup, setNewGroup] = useDestination(
      labels.groupTargets,
      edited?.group_id,
    ),
    [remove, setRemove] = useState<Reviewed>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const nameInput = useDraftInput(name);
  const searchInput = useDraftInput(q);
  const renameInput = useDraftInput(newName);
  const items = useMemo(() => available(data[`${kind}s`]), [data, kind]);
  const label = (item: StoredCategory, type = kind) =>
    labels[`${type}s`].get(item.id) ?? item.name;
  const target = (item: StoredCategory, type = kind) =>
    JSON.stringify([
      data.workspace_id,
      data.writer_id,
      type,
      item.id,
      item.version,
      item.name,
      label(item, type),
      type === "list" && labels.targets.get(item.id),
    ]);
  const review = (item: StoredCategory): Reviewed => ({
    ...item,
    caption: label(item),
    target: target(item),
  });
  const basis = (item: StoredCategory, destination?: string | null) => ({
    id: item.id,
    expected_version: item.version,
    ...(kind === "list"
      ? labels.forLists([item.id], destination)
      : {
          expected_category: {
            lang: labels.lang,
            items: {
              [item.id]:
                kind === "tag"
                  ? labels.tagEvidence(item.id)
                  : labels.groupEvidence(item.id),
            },
          },
        }),
  });
  // The selected ID and version may be unchanged while its name gains or
  // loses a suffix. Retire only the outstanding decisions; retain user input.
  const [retired, setRetired] = useState(false);
  const move = kind === "list" && newGroup !== (edited?.group_id ?? "");
  const rename = !!edited && edited.name !== newName;
  // Only changed forms survive a row/tab switch. A resumed edit must keep
  // its original version, even if a newer version is already on screen.
  type Draft = {
    kind: typeof kind;
    original: Reviewed;
    name: string;
    group: string;
    destination?: string;
    retired: boolean;
  };
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>());
  const slot = (id: string) => kind + "/" + id;
  const suspend = (resume?: string) => {
    const draft =
      edited && (rename || move)
        ? {
            kind,
            original: edited,
            name: newName,
            group: newGroup,
            retired,
            destination: move ? labels.groupTargets.get(newGroup) : undefined,
          }
        : undefined;
    if (!draft && (!resume || !drafts.has(slot(resume)))) return;
    setDrafts((previous) => {
      const pending = new Map(previous);
      if (draft) pending.set(slot(draft.original.id), draft);
      if (resume) pending.delete(slot(resume));
      return pending;
    });
  };
  useLayoutEffect(() => {
    // Observe disambiguation changes even when another form is active.
    // Look up only parked edits, never scan the directory once per edit.
    let pending: Map<string, Draft> | undefined;
    for (const [key, d] of drafts) {
      const stale =
        d.retired ||
        !labels[`${d.kind}s`].has(d.original.id) ||
        target(d.original, d.kind) !== d.original.target;
      const destinationChanged =
        d.destination && labels.groupTargets.get(d.group) !== d.destination;
      if (stale !== d.retired || destinationChanged) {
        pending ??= new Map(drafts);
        pending.set(key, {
          ...d,
          retired: stale,
          ...(destinationChanged && {
            group: reselect,
            destination: undefined,
          }),
        });
      }
    }
    if (pending) setDrafts(pending);
  }, [labels, drafts]);
  const prefix = useId();
  const focus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!focus.current || busy) return;
    const id = focus.current;
    focus.current = null;
    if (document.activeElement !== document.body) return;
    const node = document.getElementById(prefix + id);
    (node?.matches("button:enabled")
      ? node
      : (node?.querySelector<HTMLElement>(
          "input:enabled, select:enabled, button:enabled",
        ) ?? searchInput.ref.current)
    )?.focus();
  }, [edited, remove, busy, drafts]);
  const finishEdit = () => {
    if (edited) focus.current = "edit-" + edited.id;
    setEdited(undefined);
  };
  useLayoutEffect(() => {
    const changed = (row: Reviewed) => {
      const current = items.find((item) => item.id === row.id);
      return !current || row.target !== target(current);
    };
    if (edited && !labels[`${kind}s`].has(edited.id)) {
      suspend();
      finishEdit();
    } else if (edited && changed(edited)) setRetired(true);
    if (remove && changed(remove)) {
      setRemove(undefined);
      setError(
        t(
          "分类已更改，请核对后再删除。",
          "Category changed. Review before deleting.",
        ),
      );
    }
  }, [items, labels, edited, remove]);
  const category = {
    tag: {
      title: t("新标签名称", "New tag name"),
      search: t("搜索标签", "Search tags"),
      empty: t("尚无标签", "No tags yet"),
      remove: t(
        "任务会保留，标签关联将移除。",
        "This removes the tag from tasks. Tasks are kept.",
      ),
    },
    list: {
      title: t("新清单名称", "New list name"),
      search: t("搜索清单", "Search lists"),
      empty: t("尚无清单", "No lists yet"),
      remove: t(
        "任务会保留，可在「未归属清单」中为它们重新选择清单。",
        "Tasks will be kept. You can choose a new list for them in Unassigned.",
      ),
    },
    group: {
      title: t("新分组名称", "New group name"),
      search: t("搜索分组", "Search groups"),
      empty: t("尚无分组", "No groups yet"),
      remove: t(
        "组内清单将取消分组，任务会保留。",
        "Lists will become ungrouped and keep their tasks.",
      ),
    },
  }[kind];
  const search = categorySearchKey(q);
  const visible = search
    ? items.filter((c) => categorySearchKey(label(c)).includes(search))
    : items;
  const changedNotice = t(
    "分类已更改，请核对后再试。",
    "This category changed. Review it before trying again.",
  );
  // Block the refused choice immediately. Offer a new one only from a
  // successful read issued after the refusal, even at the same revision.
  useLayoutEffect(() => {
    if (
      !waiting &&
      kind === "list" &&
      group &&
      labels.groups.has(group) &&
      (refused === "stale_version" || refused === "not_found")
    )
      setGroup(reselect);
  }, [kind, group, refused, labels, waiting]);
  const run = async (
    op: Exclude<CatalogWrite, `create_${string}`>,
    input: Record<string, unknown>,
    retire?: () => void,
  ) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await write(op, { ...input, ...scopeOwner(data) });
      if (result !== "saved") {
        if (result === "checking") {
          retire?.();
          if (op.startsWith("delete_")) setRemove(undefined);
          if (op.startsWith("rename_")) setRetired(true);
        }
        return;
      }
      retire?.();
      updated();
      if (op.startsWith("rename_")) finishEdit();
      if (op.startsWith("delete_")) {
        focus.current = "search";
        setRemove(undefined);
      }
    } catch (e) {
      const message = errorMessage(e);
      if (message === "workspace_changed") {
        retire?.();
        refresh();
        setError(
          t(
            "工作区已切换，本次操作未执行。",
            "Workspace changed. Nothing was applied.",
          ),
        );
      } else if (/stale_version|not_found|category_conflict/.test(message)) {
        // The rejection itself invalidates the confirmation, even while a
        // newer directory read is still in flight.
        retire?.();
        if (op.startsWith("delete_")) setRemove(undefined);
        if (op === "rename_tag" || op === "rename_group") setRetired(true);
        refresh();
        setError(changedNotice);
      } else setError(actionMessage(e, t));
    } finally {
      setBusy(false);
    }
  };
  const creationError = (message: string) => {
    if (message.startsWith("invalid_field: name"))
      return t(
        "名称不能为空，且不能超过 2048 字节。",
        "Enter a name up to 2048 bytes.",
      );
    if (message === "not_found")
      return t("分组已删除，请重新选择。", "Group deleted. Choose another.");
    if (message === "stale_version")
      return t(
        "分类已更改，请核对分组后再试。",
        "The category changed. Review the group and try again.",
      );
    if (message === "workspace_changed")
      return t(
        "工作区已切换，本次操作未执行。",
        "Workspace changed. Nothing was applied.",
      );
    return t(
      "无法创建，请核对输入后再试。",
      "Could not create. Check the input and try again.",
    );
  };
  const revise = (text: string) => {
    if (attempt?.phase === "refused") creations.dismiss(kind, attempt);
    setName(text);
  };
  const selectKind = (k: typeof kind) => {
    if (k === kind) return;
    suspend();
    setKind(k);
    setEdited(undefined);
    setRemove(undefined);
    setError("");
    setQ("");
  };
  const missingGroup = (id: string) =>
    kind === "list" && !!id && !labels.groups.has(id);
  const edit = (item: StoredCategory) => {
    const draft = drafts.get(slot(item.id));
    suspend(item.id);
    focus.current = "form-" + item.id;
    setRetired(
      !!draft && (draft.retired || draft.original.target !== target(item)),
    );
    setEdited(draft?.original ?? review(item));
    setRemove(undefined);
    setError("");
    setNewName(draft?.name ?? item.name);
    setNewGroup(draft?.group ?? item.group_id ?? "");
  };
  const canSave = (rename || move) && !(move && missingGroup(newGroup));
  // Keep only counts for the catalog, not a second copy of all task bodies.
  const projectTasks = (tasks: Task[]) => {
    const totals = new Map<string, number>();
    const count = (id: string) => totals.set(id, (totals.get(id) || 0) + 1);
    for (const list of available(data.lists))
      if (list.group_id) count(list.group_id);
    for (const task of tasks) {
      count(task.list_id);
      task.tag_ids.forEach(count);
    }
    return totals;
  };
  const { value: counts, failure } = useQueryRead(
    { projectTasks, data, refresh },
    { view: "all" },
    data.revision,
  );
  const pendingHint = (id: CategoryKind) => {
    if (id === kind) return;
    switch (attempts[id]?.phase) {
      case "sending":
        return t("正在创建…", "Creating…");
      case "retry":
        return t("创建结果尚未确认", "Creation is unconfirmed");
      case "refused":
        return t("未能创建，输入已保留", "Creation failed. Input retained.");
    }
  };
  return (
    <div className="page-stack">
      <div className="segmented help-anchor">
        {(
          [
            ["tag", t("标签", "Tags")],
            ["list", t("清单", "Lists")],
            ["group", t("分组", "Groups")],
          ] as const
        ).map(([id, text]) => (
          <button
            key={id}
            type="button"
            aria-pressed={kind === id}
            title={pendingHint(id)}
            disabled={busy}
            onClick={() => selectKind(id)}
          >
            {text}
            {attempts[id] && kind !== id && <span aria-hidden="true"> ·</span>}
          </button>
        ))}
        <CategoryHelp />
      </div>
      <form
        className="panel inline wrap category-create"
        onSubmit={(e) => {
          e.preventDefault();
          if (
            busy ||
            sending ||
            waiting ||
            (!retry && (!trimName(name) || missingGroup(group)))
          )
            return;
          setError("");
          void creations.submit(
            kind,
            attempt,
            () => {
              // The submitted name is now displayed from the request, including
              // after a remount. Only a validated receipt or explicit discard
              // removes it. Other tabs retain their local drafts.
              setName("");
              return {
                request: {
                  ...scopeOwner(data),
                  name,
                  idempotency_key: crypto.randomUUID(),
                  ...(group && {
                    group_id: group,
                    ...labels.forLists([], group),
                  }),
                },
                destination: group ? labels.groupTargets.get(group) : undefined,
              };
            },
            updated,
            refresh,
            awaitGroupRead,
          );
        }}
      >
        <input
          key={kind}
          {...nameInput}
          disabled={busy || sending || retry || waiting}
          placeholder={category.title}
          aria-label={category.title}
          required
          onChange={(e) => revise(e.target.value)}
        />
        {kind === "list" && (
          <GroupSelect
            value={waiting ? checkingGroup : group}
            change={(id) => {
              if (attempt?.phase === "refused") revise(name);
              setGroup(id);
            }}
            disabled={busy || sending || retry || waiting}
          />
        )}
        <button
          key={retry ? "retry" : "submit"}
          className="primary"
          {...guard(() =>
            retry
              ? [kind, "retry", attempt.request.idempotency_key]
              : [kind, name, group, labels.groupTargets.get(group)],
          )}
          disabled={
            busy ||
            sending ||
            waiting ||
            (!retry && (missingGroup(group) || !trimName(name)))
          }
        >
          {sending
            ? t("正在创建…", "Creating…")
            : retry
              ? t("重试创建", "Retry creation")
              : t("创建", "Create")}
        </button>
        {retry && (
          <>
            <button
              type="button"
              disabled={busy}
              {...guard(
                () => [kind, "discard", attempt.request.idempotency_key],
                () => creations.dismiss(kind, attempt),
              )}
            >
              {t("放弃重试", "Stop retrying")}
            </button>
            <p className="meta" role="alert">
              {t(
                "创建结果尚未确认。可安全重试原请求。放弃重试后，请先核对已有分类再新建。",
                "Creation is unconfirmed. Retry the original request safely. If you stop retrying, check existing categories before creating another.",
              )}
            </p>
          </>
        )}
        {refused && (
          <p className="error" role="alert">
            {waiting
              ? t(
                  "分类已更改，请等待分组刷新。如刷新失败，请重试。",
                  "The category changed. Wait for the groups to refresh. Retry if the refresh fails.",
                )
              : creationError(refused)}
          </p>
        )}
      </form>
      <input
        type="search"
        aria-label={category.search}
        placeholder={category.search + "…"}
        {...searchInput}
        onChange={(e) => setQ(e.target.value)}
      />
      {failure}
      {interruption}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <section
        className="panel rows category-list"
        onKeyDownCapture={(event) => {
          // Opening a parked draft moves focus into a form. A held Enter
          // there would implicitly submit without a keydown on Save.
          if (event.repeat && event.key === "Enter") event.preventDefault();
        }}
      >
        {Array.from(
          drafts,
          ([key, draft]) =>
            draft.kind === kind &&
            !labels[`${kind}s`].has(draft.original.id) && (
              <div className="line" key={key}>
                <span
                  id={prefix + "deleted-" + draft.original.id}
                  role="status"
                >
                  {t(
                    "分类已删除，草稿仅供复制",
                    "Category deleted. Copy your draft if needed",
                  )}{" "}
                  · <bdi>{draft.original.caption}</bdi>
                  {draft.name !== draft.original.name && (
                    <>
                      {" "}
                      · <bdi>{draft.name}</bdi>
                    </>
                  )}
                  {kind === "list" &&
                    draft.group !== (draft.original.group_id ?? "") && (
                      <>
                        {" "}
                        ·{" "}
                        <bdi>
                          {!draft.group
                            ? t("无分组", "Ungrouped")
                            : (labels.groups.get(draft.group) ??
                              t("分组已更改", "Group changed"))}
                        </bdi>
                      </>
                    )}
                </span>
                <button
                  type="button"
                  aria-describedby={prefix + "deleted-" + draft.original.id}
                  disabled={busy}
                  onClick={() => {
                    focus.current = "search";
                    const pending = new Map(drafts);
                    pending.delete(key);
                    setDrafts(pending);
                  }}
                >
                  {t("放弃草稿", "Discard draft")}
                </button>
              </div>
            ),
        )}
        {visible.map((item) => (
          <div className="line" key={item.id}>
            {edited?.id === item.id ? (
              <form
                id={prefix + "form-" + item.id}
                className="inline wrap"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!canSave) return;
                  if (retired) {
                    setError(changedNotice);
                    return;
                  }
                  await run(`rename_${kind}`, {
                    ...basis(edited, move ? newGroup : null),
                    ...(rename ? { name: newName } : {}),
                    ...(move ? { group_id: newGroup || null } : {}),
                  });
                }}
              >
                {retired && (
                  <div className="inline wrap">
                    <span role="status" className="meta">
                      {t(
                        "分类已更改，请核对当前对象",
                        "Category changed. Review this item",
                      )}{" "}
                      · {label(item)}
                    </span>
                    {item.version === edited.version ? (
                      <button
                        type="button"
                        disabled={busy}
                        {...guard(
                          () => [target(item)],
                          () => {
                            setEdited(review(item));
                            setRetired(false);
                            setError("");
                          },
                        )}
                      >
                        {t("核对并继续", "Keep editing")}
                      </button>
                    ) : (
                      <span className="meta">
                        {t(
                          "请保留需要的输入，取消后重新编辑。",
                          "Copy any input you need, cancel and reopen the editor.",
                        )}
                      </span>
                    )}
                  </div>
                )}
                <input
                  {...renameInput}
                  disabled={busy || !!edited.conflicts?.name}
                  required
                  aria-label={t("新名称", "New name")}
                  onChange={(e) => setNewName(e.target.value)}
                />
                {kind === "list" && (
                  <GroupSelect
                    value={newGroup}
                    change={setNewGroup}
                    disabled={busy || !!edited.conflicts?.group_id}
                  />
                )}
                <button
                  disabled={busy || !canSave}
                  {...guard(() => [
                    target(item),
                    newName,
                    newGroup,
                    move && labels.groupTargets.get(newGroup),
                  ])}
                >
                  {t("保存", "Save")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    finishEdit();
                    setError("");
                  }}
                >
                  {t("取消", "Cancel")}
                </button>
              </form>
            ) : (
              <>
                <span className="inline">
                  {kind === "tag" ? (
                    <Tags size={16} />
                  ) : kind === "list" ? (
                    <Folder size={16} />
                  ) : (
                    <FolderTree size={16} />
                  )}{" "}
                  <span id={prefix + "label-" + item.id}>{label(item)}</span>{" "}
                  <small>
                    {counts ? (counts.get(item.id) ?? 0) : "—"}{" "}
                    {kind === "group"
                      ? t("个清单", "lists")
                      : t("项任务", "tasks")}
                  </small>
                </span>
                {item.id !== "inbox" && (
                  <div className="inline wrap">
                    {drafts.has(slot(item.id)) && (
                      <small>{t("未保存", "Unsaved")}</small>
                    )}
                    {remove?.id === item.id ? (
                      <>
                        <small>{category.remove}</small>
                        <button
                          disabled={busy}
                          onClick={() => {
                            focus.current = "delete-" + item.id;
                            setRemove(undefined);
                            setError("");
                          }}
                        >
                          {t("取消", "Cancel")}
                        </button>
                        <button
                          className="danger"
                          disabled={busy}
                          {...guard(
                            () => [target(item)],
                            () => void run(`delete_${kind}`, basis(remove)),
                          )}
                        >
                          {t("确认删除", "Confirm deletion")}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          id={prefix + "edit-" + item.id}
                          className="icon"
                          disabled={
                            busy ||
                            (!drafts.has(slot(item.id)) &&
                              !!item.conflicts?.name &&
                              (kind !== "list" || !!item.conflicts.group_id))
                          }
                          aria-label={t("编辑分类", "Edit category")}
                          aria-describedby={prefix + "label-" + item.id}
                          {...guard(
                            () => [target(item)],
                            () => edit(item),
                          )}
                        >
                          <Pencil size={15} />
                        </button>
                        <button
                          id={prefix + "delete-" + item.id}
                          className="icon"
                          disabled={busy}
                          aria-label={t("删除分类", "Delete category")}
                          aria-describedby={prefix + "label-" + item.id}
                          {...guard(
                            () => [target(item)],
                            () => {
                              setRemove(review(item));
                              setError("");
                            },
                          )}
                        >
                          <Trash2 size={15} />
                        </button>
                      </>
                    )}
                  </div>
                )}
                {(["name", "group_id"] as const).map((field) => {
                  const candidates = item.conflicts?.[field];
                  if (!candidates) return null;
                  return (
                    <ConflictChoice
                      key={field}
                      target={target(item)}
                      field={field}
                      candidates={candidates}
                      busy={busy}
                      settle={(candidate, retire) =>
                        void run(
                          "resolve_category",
                          {
                            ...basis(
                              item,
                              field === "group_id" ? candidate : null,
                            ),
                            kind,
                            field,
                            candidate,
                            ...(field === "group_id" && candidate !== null
                              ? {
                                  expected_group_version:
                                    data.groups.find(
                                      (g) => !g.deleted && g.id === candidate,
                                    )?.version ?? null,
                                }
                              : {}),
                          },
                          retire,
                        )
                      }
                    />
                  );
                })}
              </>
            )}
          </div>
        ))}
        {visible.length === 0 && (
          <p className="empty">
            {search ? t("没有匹配的结果", "No matches") : category.empty}
          </p>
        )}
      </section>
    </div>
  );
}
