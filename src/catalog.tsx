import { useEffect, useState } from "react";
import { Pencil, Trash2, Tags, FolderTree } from "lucide-react";
import {
  available,
  call,
  errorMessage,
  labelOf,
  useLanguage,
  useText,
  type Category,
  type Task,
  type WorkspaceMeta,
} from "./model";

export function Catalog({
  data,
  updated,
}: {
  data: WorkspaceMeta;
  updated: () => void;
}) {
  const t = useText(),
    lang = useLanguage();
  const [kind, setKind] = useState<"tag" | "list" | "group">("tag"),
    [q, setQ] = useState(""),
    [name, setName] = useState(""),
    [group, setGroup] = useState("");
  const [edited, setEdited] = useState(""),
    [newName, setNewName] = useState(""),
    [newGroup, setNewGroup] = useState(""),
    [remove, setRemove] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const items = available(
      kind === "tag" ? data.tags : kind === "list" ? data.lists : data.groups,
    ),
    groups = available(data.groups);
  const run = async (op: string, input: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      await call(op, input);
      updated();
      setName("");
      setEdited("");
      setRemove("");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const selectKind = (k: typeof kind) => {
    setKind(k);
    setEdited("");
    setRemove("");
    setName("");
    setError("");
    setQ("");
  };
  const groupOptions = (
    <>
      <option value="">{t("无分组", "Ungrouped")}</option>
      {groups.map((g) => (
        <option key={g.id} value={g.id}>
          {g.name}
        </option>
      ))}
    </>
  );
  const edit = (item: Category) => {
    setEdited(item.id);
    setNewName(item.name);
    setNewGroup(item.group_id || "");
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
      <div className="segmented">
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
            onClick={() => selectKind(id)}
          >
            {text}
          </button>
        ))}
      </div>
      <form
        className="panel inline wrap"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim())
            void run("create_" + kind, {
              name,
              ...(kind === "list" && group ? { group_id: group } : {}),
            });
        }}
      >
        <input
          value={name}
          placeholder={t("新分类名称", "New category name")}
          aria-label={t("新分类名称", "New category name")}
          required
          onChange={(e) => setName(e.target.value)}
        />
        {kind === "list" && (
          <select
            aria-label={t("分组", "Group")}
            value={group}
            onChange={(e) => setGroup(e.target.value)}
          >
            {groupOptions}
          </select>
        )}
        <button className="primary" disabled={busy}>
          {t("创建", "Create")}
        </button>
      </form>
      <input
        aria-label={t("搜索分类", "Search categories")}
        placeholder={t("搜索分类…", "Search categories…")}
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <section className="panel rows">
        {items
          .filter((c) =>
            labelOf(c, lang).toLowerCase().includes(q.toLowerCase()),
          )
          .map((item) => (
            <div className="line" key={item.id}>
              {edited === item.id ? (
                <form
                  className="inline wrap"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    await run("rename_" + kind, {
                      id: item.id,
                      name: newName,
                      ...(kind === "list"
                        ? { group_id: newGroup || null }
                        : {}),
                    });
                  }}
                >
                  <input
                    value={newName}
                    required
                    aria-label={t("新名称", "New name")}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                  {kind === "list" && (
                    <select
                      value={newGroup}
                      aria-label={t("分组", "Group")}
                      onChange={(e) => setNewGroup(e.target.value)}
                    >
                      {groupOptions}
                    </select>
                  )}
                  <button disabled={busy}>{t("保存", "Save")}</button>
                  <button type="button" onClick={() => setEdited("")}>
                    {t("取消", "Cancel")}
                  </button>
                </form>
              ) : (
                <>
                  <span className="inline">
                    {kind === "tag" ? (
                      <Tags size={16} />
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
                    <div className="inline">
                      {remove === item.id ? (
                        <>
                          <button onClick={() => setRemove("")}>
                            {t("取消", "Cancel")}
                          </button>
                          <button
                            className="danger"
                            disabled={busy}
                            onClick={() =>
                              void run("delete_" + kind, { id: item.id })
                            }
                          >
                            {t("确认删除", "Confirm deletion")}
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            className="icon"
                            aria-label={t("编辑分类", "Edit category")}
                            onClick={() => edit(item)}
                          >
                            <Pencil size={15} />
                          </button>
                          <button
                            className="icon"
                            aria-label={t("删除分类", "Delete category")}
                            onClick={() => setRemove(item.id)}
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
        {items.length === 0 && (
          <p className="empty">{t("尚无分类", "No categories yet")}</p>
        )}
      </section>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}
