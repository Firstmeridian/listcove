import { DraftChoice, useDraftInput, useDraftSelect } from "./controls";
import { useQueryRead } from "./query-read";
import { scopeOwner } from "./filter-scope";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pencil, Trash2, Tags, Folder, FolderTree } from "lucide-react";
import {
  available,
  call,
  errorMessage,
  trimName,
  useText,
  type StoredCategory,
  type CatalogWrite,
  type Task,
  type WorkspaceMeta,
} from "./model";
import { PageHelp } from "./page-help";
import { useCategoryLabels } from "./category-labels";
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
  field,
  candidates,
  busy,
  settle,
}: {
  field: "name" | "group_id";
  candidates: (string | null)[];
  busy: boolean;
  settle: (value: string | null) => void;
}) {
  const t = useText(),
    id = useId(),
    { groups } = useCategoryLabels();
  const [choice, setChoice] = useState<string | null>();
  const isGroup = field === "group_id";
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
      {options.map((value) => (
        <label className="check" key={JSON.stringify(value)}>
          <DraftChoice
            type="radio"
            name={id}
            disabled={missing(value)}
            checked={choice === value}
            onChange={() => setChoice(value)}
          />
          {value === null
            ? t("无分组", "Ungrouped")
            : isGroup
              ? (groups.get(value) ??
                t("分组已删除", "Group deleted") + " · " + value)
              : value}
        </label>
      ))}
      <button
        type="button"
        disabled={
          choice === undefined || missing(choice) || !options.includes(choice)
        }
        onClick={() => {
          if (choice !== undefined) settle(choice);
        }}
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
function useDestination(groups: Map<string, string>, original?: string | null) {
  const [choice, setChoice] = useState<{ id: string; label?: string }>({
    id: "",
  });
  const id = choice.id;
  const stale =
    id !== original && groups.has(id) && groups.get(id) !== choice.label;
  useLayoutEffect(() => {
    if (stale) setChoice({ id: reselect });
  }, [stale]);
  return [
    stale ? reselect : id,
    (id: string) => setChoice({ id, label: groups.get(id) }),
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
  const { groups } = useCategoryLabels();
  const input = useDraftSelect(value);
  const previousGroups = useRef(groups);
  useLayoutEffect(() => {
    // A read can commit after a native selection but before React receives
    // change. Compare only the actually selected option, including that gap.
    const select = input.ref.current;
    const selected = select?.value;
    if (
      selected &&
      selected !== value &&
      groups.has(selected) &&
      previousGroups.current.get(selected) !== groups.get(selected)
    ) {
      // A second interrupted choice has the same draft value. Restore the
      // native selection too so its pending change can't re-enable submit.
      if (value === reselect) select.value = reselect;
      else change(reselect);
    }
    previousGroups.current = groups;
  }, [groups, value, change, input.ref]);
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
          {id === reselect
            ? t("分组已更改，请重新选择", "Group changed. Select again.")
            : (groups.get(id) ??
              t("分组已删除，请重新选择", "Group deleted. Choose another."))}
        </option>
      ))}
    </select>
  );
}

export function Catalog({
  data,
  updated,
  refresh,
}: {
  data: WorkspaceMeta;
  updated: () => void;
  refresh: () => void;
}) {
  const t = useText(),
    labels = useCategoryLabels();
  const [kind, setKind] = useState<"tag" | "list" | "group">("tag"),
    [q, setQ] = useState(""),
    [name, setName] = useState(""),
    [group, setGroup] = useDestination(labels.groups);
  const { guard, interruption } = useActivation();
  // A refresh may replace the row while its form or confirmation is open.
  const [edited, setEdited] = useState<StoredCategory>(),
    [newName, setNewName] = useState(""),
    [newGroup, setNewGroup] = useDestination(labels.groups, edited?.group_id),
    [remove, setRemove] = useState<StoredCategory>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [retry, setRetry] = useState<Record<string, unknown>>();
  const nameInput = useDraftInput(name);
  const searchInput = useDraftInput(q);
  const renameInput = useDraftInput(newName);
  const items = available(
      kind === "tag" ? data.tags : kind === "list" ? data.lists : data.groups,
    ),
    groups = available(data.groups);
  // Editing hides the original label. Keep the draft but retire its
  // authority if any qualifier changed, even if it later changes back.
  const [retired, setRetired] = useState(false);
  useLayoutEffect(() => {
    if (kind !== "list") return;
    const changed = (row: StoredCategory) =>
      labels.identity(row) !== labels.targets.get(row.id);
    if (edited && changed(edited)) setRetired(true);
    if (remove && changed(remove)) {
      setRemove(undefined);
      setError(
        t(
          "清单已更改，请核对后再删除。",
          "List changed. Review before deleting.",
        ),
      );
    }
  }, [kind, labels, edited, remove]);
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
  const search = q.trim().toLowerCase();
  const label = (c: StoredCategory) => labels[`${kind}s`].get(c.id) ?? c.name;
  const categoryTarget = (item: StoredCategory) => [
    item.id,
    item.version,
    label(item),
    labels.targets.get(item.id),
  ];
  const visible = items.filter((c) => label(c).toLowerCase().includes(search));
  const changedNotice = t(
    "分类已更改，请取消当前操作，核对后再试。",
    "This category changed. Cancel and review it before trying again.",
  );
  const run = async (op: CatalogWrite, input: Record<string, unknown>) => {
    if (busy) return;
    const creating = op.startsWith("create_");
    setBusy(true);
    setError("");
    try {
      await call(op, { ...input, ...scopeOwner(data) });
      updated();
      if (creating) {
        setRetry(undefined);
        setName("");
      }
      if (op.startsWith("rename_")) setEdited(undefined);
      if (op.startsWith("delete_")) setRemove(undefined);
    } catch (e) {
      const message = errorMessage(e);
      if (creating) {
        if (
          !/^(workspace_changed|not_found|stale_version|invalid_field|idempotency_key_reused)\b/.test(
            message,
          )
        ) {
          setRetry(input);
          refresh();
          return;
        }
        setRetry(undefined);
      }
      if (message === "workspace_changed") {
        refresh();
        setError(
          t(
            "工作区已切换，本次操作未执行。",
            "Workspace changed. Nothing was applied.",
          ),
        );
      } else if (creating && message.startsWith("invalid_field: name")) {
        setError(
          t(
            "名称不能为空，且不能超过 2048 字节。",
            "Enter a name up to 2048 bytes.",
          ),
        );
      } else if (creating && message === "not_found") {
        refresh();
        setError(
          t("分组已删除，请重新选择。", "Group deleted. Choose another."),
        );
      } else if (creating && message === "stale_version") {
        refresh();
        setError(
          t(
            "分类已更改，请核对分组后再试。",
            "The category changed. Review the group and try again.",
          ),
        );
      } else if (/stale_version|not_found|category_conflict/.test(message)) {
        refresh();
        setError(changedNotice);
      } else setError(message);
    } finally {
      setBusy(false);
    }
  };
  const selectKind = (k: typeof kind) => {
    if (k === kind) return;
    setKind(k);
    setEdited(undefined);
    setRemove(undefined);
    setName("");
    setGroup("");
    setError("");
    setQ("");
  };
  const missingGroup = (id: string) =>
    kind === "list" && !!id && !labels.groups.has(id);
  const edit = (item: StoredCategory) => {
    setRetired(false);
    setEdited(item);
    setRemove(undefined);
    setError("");
    setNewName(item.name);
    setNewGroup(item.group_id ?? "");
  };
  const move = kind === "list" && newGroup !== (edited?.group_id ?? "");
  const rename = !!edited && edited.name !== newName;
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
            disabled={busy || !!retry}
            onClick={() => selectKind(id)}
          >
            {text}
          </button>
        ))}
        <CategoryHelp />
      </div>
      <form
        className="panel inline wrap category-create"
        onSubmit={(e) => {
          e.preventDefault();
          if (retry) void run(`create_${kind}`, retry);
          else if (trimName(name) && !missingGroup(group))
            void run(`create_${kind}`, {
              name,
              idempotency_key: crypto.randomUUID(),
              ...(kind === "list" && group
                ? { group_id: group, ...labels.forLists([], group) }
                : {}),
            });
        }}
      >
        <input
          {...nameInput}
          disabled={busy || !!retry}
          placeholder={category.title}
          aria-label={category.title}
          required
          onChange={(e) => setName(e.target.value)}
        />
        {kind === "list" && (
          <GroupSelect
            value={group}
            change={setGroup}
            disabled={busy || !!retry}
          />
        )}
        <button
          key={retry ? "retry" : "submit"}
          className="primary"
          disabled={
            busy || (!retry && (missingGroup(group) || !trimName(name)))
          }
        >
          {retry ? t("重试创建", "Retry creation") : t("创建", "Create")}
        </button>
        {retry && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setRetry(undefined);
                setName("");
              }}
            >
              {t("放弃重试", "Stop retrying")}
            </button>
            <p className="meta" role="alert">
              {t(
                "创建结果尚未确认。可在此页安全重试。放弃重试或离开后，请先核对已有分类再新建。",
                "Creation is unconfirmed. You can retry safely here. If you stop retrying or leave, check existing categories before creating another.",
              )}
            </p>
          </>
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
      <section className="panel rows category-list">
        {visible.map((item) => (
          <div className="line" key={item.id}>
            {edited?.id === item.id ? (
              <form
                className="inline wrap"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!canSave) return;
                  if (retired) {
                    setError(changedNotice);
                    return;
                  }
                  await run(`rename_${kind}`, {
                    id: item.id,
                    expected_version: edited.version,
                    ...(kind === "list" &&
                      labels.forLists([item.id], move ? newGroup : null)),
                    ...(rename ? { name: newName } : {}),
                    ...(move ? { group_id: newGroup || null } : {}),
                  });
                }}
              >
                {retired && !error && (
                  <p role="status" className="meta">
                    {t(
                      "清单已更改。请保留需要的输入，取消后重新核对。",
                      "List changed. Keep any input you need, then cancel and review.",
                    )}
                  </p>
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
                <button disabled={busy || !canSave}>{t("保存", "Save")}</button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEdited(undefined);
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
                  {label(item)}{" "}
                  <small>
                    {counts ? (counts.get(item.id) ?? 0) : "—"}{" "}
                    {kind === "group"
                      ? t("个清单", "lists")
                      : t("项任务", "tasks")}
                  </small>
                </span>
                {item.id !== "inbox" && (
                  <div className="inline wrap">
                    {remove?.id === item.id ? (
                      <>
                        <small>{category.remove}</small>
                        <button
                          disabled={busy}
                          onClick={() => {
                            setRemove(undefined);
                            setError("");
                          }}
                        >
                          {t("取消", "Cancel")}
                        </button>
                        <button
                          className="danger"
                          disabled={busy}
                          onClick={() =>
                            void run(`delete_${kind}`, {
                              id: item.id,
                              expected_version: remove.version,
                              ...(kind === "list" &&
                                labels.forLists([item.id])),
                            })
                          }
                        >
                          {t("确认删除", "Confirm deletion")}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="icon"
                          disabled={
                            busy ||
                            (!!item.conflicts?.name &&
                              (kind !== "list" || !!item.conflicts.group_id))
                          }
                          aria-label={t("编辑分类", "Edit category")}
                          {...guard(
                            () => categoryTarget(item),
                            () => edit(item),
                          )}
                        >
                          <Pencil size={15} />
                        </button>
                        <button
                          className="icon"
                          disabled={busy}
                          aria-label={t("删除分类", "Delete category")}
                          {...guard(
                            () => categoryTarget(item),
                            () => {
                              setRemove(item);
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
                  // A group's label can change independently of this list's
                  // version. Discard a pending confirmation if choices change.
                  const names =
                    field === "group_id" &&
                    candidates.map((v) => v && labels.groups.get(v));
                  return (
                    <ConflictChoice
                      key={JSON.stringify([
                        item.version,
                        field,
                        names,
                        labels.targets.get(item.id),
                      ])}
                      field={field}
                      candidates={candidates}
                      busy={busy}
                      settle={(candidate) =>
                        void run("resolve_category", {
                          id: item.id,
                          expected_version: item.version,
                          ...(kind === "list" &&
                            labels.forLists(
                              [item.id],
                              field === "group_id" ? candidate : null,
                            )),
                          kind,
                          field,
                          candidate,
                          ...(field === "group_id" && candidate !== null
                            ? {
                                expected_group_version:
                                  groups.find((g) => g.id === candidate)
                                    ?.version ?? null,
                              }
                            : {}),
                        })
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
