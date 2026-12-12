import { useEffect, useId, useRef, useState } from "react";
import {
  CircleHelp,
  Pencil,
  Trash2,
  Tags,
  Folder,
  FolderTree,
} from "lucide-react";
import {
  available,
  call,
  errorMessage,
  labelOf,
  useLanguage,
  useText,
  type StoredCategory,
  type Task,
  type WorkspaceMeta,
} from "./model";

function CategoryHelp() {
  const t = useText();
  const id = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<"hint" | "pinned" | null>(null);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(null);
    };
    const outside = (event: Event) => {
      if (!anchor.current?.contains(event.target as Node)) setOpen(null);
    };
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  return (
    <div
      ref={anchor}
      className="category-help"
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse" && !open) setOpen("hint");
      }}
      onPointerLeave={() => {
        if (open === "hint" && !anchor.current?.querySelector(":focus-visible"))
          setOpen(null);
      }}
    >
      <button
        type="button"
        className="icon"
        onFocus={(e) => {
          if (e.currentTarget.matches(":focus-visible")) setOpen("hint");
        }}
        onClick={() => setOpen(open === "pinned" ? null : "pinned")}
        aria-label={t("分类有什么区别？", "How do categories work?")}
        aria-describedby={open ? id : undefined}
        aria-expanded={!!open}
      >
        <CircleHelp size={17} aria-hidden />
      </button>
      {open && (
        <div className="category-hint" role="tooltip" id={id}>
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
        </div>
      )}
    </div>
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
    lang = useLanguage();
  const [kind, setKind] = useState<"tag" | "list" | "group">("tag"),
    [q, setQ] = useState(""),
    [name, setName] = useState(""),
    [group, setGroup] = useState("");
  // A refresh may replace the row while its form or confirmation is open.
  const [edited, setEdited] = useState<StoredCategory>(),
    [newName, setNewName] = useState(""),
    [newGroup, setNewGroup] = useState(""),
    [remove, setRemove] = useState<StoredCategory>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const items = available(
      kind === "tag" ? data.tags : kind === "list" ? data.lists : data.groups,
    ),
    groups = available(data.groups);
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
        "清单中的任务将移至「待归置」。",
        "Tasks in this list will move to Unassigned.",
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
  const visible = items.filter((c) =>
    labelOf(c, lang).toLowerCase().includes(search),
  );
  const run = async (op: string, input: Record<string, unknown>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await call(op, input);
      updated();
      if (op.startsWith("create_")) setName("");
      if (op.startsWith("rename_")) setEdited(undefined);
      if (op.startsWith("delete_")) setRemove(undefined);
    } catch (e) {
      const message = errorMessage(e);
      if (/stale_version|not_found/.test(message)) {
        refresh();
        setError(
          t(
            "分类已更改，请取消当前操作，核对后再试。",
            "This category changed. Cancel and review it before trying again.",
          ),
        );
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
    kind === "list" && !!id && !groups.some((g) => g.id === id);
  const groupOptions = (id: string) => (
    <>
      {missingGroup(id) && (
        <option value={id} disabled>
          {t("分组已删除，请重新选择", "Group deleted. Choose another.")}
        </option>
      )}
      <option value="">{t("无分组", "Ungrouped")}</option>
      {groups.map((g) => (
        <option key={g.id} value={g.id}>
          {g.name}
        </option>
      ))}
    </>
  );
  const edit = (item: StoredCategory) => {
    setEdited(item);
    setRemove(undefined);
    setError("");
    setNewName(item.name);
    setNewGroup(groups.find((g) => g.id === item.group_id)?.id || "");
  };
  const [counts, setCounts] = useState<Map<string, number>>(new Map());
  useEffect(() => {
    let active = true;
    void call<{ tasks: Task[] }>("search_tasks", { view: "all" })
      .then(({ tasks }) => {
        if (!active) return;
        const counts = new Map<string, number>();
        const count = (id: string) => counts.set(id, (counts.get(id) || 0) + 1);
        for (const list of available(data.lists))
          if (list.group_id) count(list.group_id);
        for (const task of tasks) {
          count(task.list_id);
          task.tag_ids.forEach(count);
        }
        setCounts(counts);
      })
      .catch((e) => {
        if (active) setError(errorMessage(e));
      });
    return () => {
      active = false;
    };
  }, [data]);
  return (
    <div className="page-stack">
      <div className="segmented catalog-switcher">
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
            disabled={busy}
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
          if (name.trim() && !missingGroup(group))
            void run("create_" + kind, {
              name,
              ...(kind === "list" && group ? { group_id: group } : {}),
            });
        }}
      >
        <input
          value={name}
          disabled={busy}
          placeholder={category.title}
          aria-label={category.title}
          required
          onChange={(e) => setName(e.target.value)}
        />
        {kind === "list" && (
          <select
            aria-label={t("分组", "Group")}
            value={group}
            disabled={busy}
            onChange={(e) => setGroup(e.target.value)}
          >
            {groupOptions(group)}
          </select>
        )}
        <button className="primary" disabled={busy || missingGroup(group)}>
          {t("创建", "Create")}
        </button>
      </form>
      <input
        type="search"
        aria-label={category.search}
        placeholder={category.search + "…"}
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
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
                  if (missingGroup(newGroup)) return;
                  await run("rename_" + kind, {
                    id: item.id,
                    expected_version: edited.version,
                    name: newName,
                    ...(kind === "list" ? { group_id: newGroup || null } : {}),
                  });
                }}
              >
                <input
                  value={newName}
                  disabled={busy}
                  required
                  aria-label={t("新名称", "New name")}
                  onChange={(e) => setNewName(e.target.value)}
                />
                {kind === "list" && (
                  <select
                    value={newGroup}
                    disabled={busy}
                    aria-label={t("分组", "Group")}
                    onChange={(e) => setNewGroup(e.target.value)}
                  >
                    {groupOptions(newGroup)}
                  </select>
                )}
                <button disabled={busy || missingGroup(newGroup)}>
                  {t("保存", "Save")}
                </button>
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
                  {labelOf(item, lang)}{" "}
                  <small>
                    {counts.get(item.id) || 0}{" "}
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
                            void run("delete_" + kind, {
                              id: item.id,
                              expected_version: remove.version,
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
                          disabled={busy}
                          aria-label={t("编辑分类", "Edit category")}
                          onClick={() => edit(item)}
                        >
                          <Pencil size={15} />
                        </button>
                        <button
                          className="icon"
                          disabled={busy}
                          aria-label={t("删除分类", "Delete category")}
                          onClick={() => {
                            setRemove(item);
                            setError("");
                          }}
                        >
                          <Trash2 size={15} />
                        </button>
                      </>
                    )}
                  </div>
                )}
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
