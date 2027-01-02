// Keep task titles identical. Only the visible directory distinguishes them.
export async function listPair({ call, page }, unique = false) {
  const pair = [];
  for (const name of ["工作", "个人"]) {
    const group = await call("create_group", { name });
    const list = await call("create_list", {
      name: unique && pair.length ? "其他" : "项目",
      group_id: group.id,
    });
    const { id } = await call("save_task", {
      task: { title: "回执", list_id: list.id },
    });
    const row = page.locator("#task-entry-" + id);
    pair.push({
      group,
      list,
      id,
      row,
      toggle: row.locator("..").locator(".toggle-complete"),
    });
  }
  const [a, b] = pair;
  return {
    a,
    b,
    swap: async (rename = false) => {
      if (rename) await call("rename_list", { id: a.list.id, name: "代办" });
      else {
        await call("rename_group", { id: a.group.id, name: "个人" });
        await call("rename_group", { id: b.group.id, name: "工作" });
      }
    },
    snapshot: async () =>
      Promise.all(
        pair.map(async ({ id }) => ({
          task: await call("get_task", { id }),
          events: (await call("history", { id })).events,
        })),
      ),
  };
}
