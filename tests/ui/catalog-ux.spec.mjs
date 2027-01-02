import { join } from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
async function catalog(page) {
  await page.reload();
  await jump(page, "catalog");
  const rows = page.locator(".category-list");
  const line = (name) =>
    rows
      .locator(":scope > .line")
      .filter({ has: page.getByText(name, { exact: true }) });
  return {
    tab: (name) => button(page.locator("main .segmented"), name).click(),
    create: page.locator(".category-create"),
    edit: (name) => button(line(name), "编辑分类"),
    remove: (name) => button(line(name), "删除分类"),
    rename: rows.getByLabel("新名称"),
    save: button(rows, "保存"),
    cancel: button(rows, "取消"),
    rows,
  };
}

test("分类新建按类型保留名称和分组，创建只消费当前输入", async ({ app }) => {
  const { page, call } = app;
  const group = await call("create_group", { name: "项目" });
  const { tab, create } = await catalog(page);
  const input = create.getByRole("textbox"),
    choice = create.getByRole("combobox");
  await input.fill("讨论会");
  await tab("清单");
  await expect(input).toHaveValue("");
  await input.fill("设计");
  await choice.selectOption(group.id);
  await tab("分组");
  await input.fill("评审");
  await tab("标签");
  await expect(input).toHaveValue("讨论会");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await tab("清单");
  await expect(input).toHaveValue("设计");
  await expect(choice).toHaveValue(group.id);
  await button(create, "创建").click();
  await expect(input).toHaveValue("");
  await tab("分组");
  await expect(input).toHaveValue("评审");
  await tab("标签");
  await expect(input).toHaveValue("");
  await app.restart();
  const meta = await call("workspace_meta");
  expect(meta.tags.map((tag) => tag.name)).toEqual(["讨论会"]);
  expect(meta.lists.filter((x) => x.name === "设计")).toMatchObject([
    { group_id: group.id },
  ]);
  expect(app.requests("create_group")).toHaveLength(0);
});

test("分类改名换行再切页签，只提交恢复的草稿，取消后不复活", async ({
  app,
}) => {
  const { page, call } = app;
  const a = await call("create_tag", { name: "设计" });
  const b = await call("create_tag", { name: "审阅" });
  const { edit, rename, tab, save, cancel, rows } = await catalog(page);
  await edit(a.name).click();
  await rename.fill("设计会");
  await edit(b.name).click();
  await expect(rename).toHaveValue(b.name);
  await expect(rows.getByText("未保存", { exact: true })).toHaveCount(1);
  await rename.fill("评审会");
  await tab("分组");
  await tab("标签");
  await edit(a.name).click();
  await expect(rename).toHaveValue("设计会");
  expect(app.requests("rename_tag")).toHaveLength(0);
  await save.click();
  await expect(edit("设计会")).toBeVisible();
  await edit(b.name).click();
  await expect(rename).toHaveValue("评审会");
  await cancel.click();
  await edit(b.name).click();
  await expect(rename).toHaveValue(b.name);
  await edit("设计会").click();
  await expect(rename).toHaveValue("设计会");
  await expect(rows.getByText("未保存", { exact: true })).toHaveCount(0);
  await app.restart();
  expect(app.requests("rename_tag")).toMatchObject([
    { id: a.id, name: "设计会" },
  ]);
  const { tags } = await call("workspace_meta");
  expect(tags.find((t) => t.id === b.id)).toEqual(b);
  expect(tags.find((t) => t.id === a.id).name).toBe("设计会");
});

test("分类换行暂存期间另一窗口改名，旧草稿不能借用新版本", async ({ app }) => {
  const { page, call } = app;
  const a = await call("create_tag", { name: "设计" });
  await call("create_tag", { name: "审阅" });
  const { edit, rename, save, cancel } = await catalog(page);
  await edit(a.name).click();
  await rename.fill("新设计");
  await edit("审阅").click();
  await call("rename_tag", { id: a.id, name: "已改名" });
  await app.notify();
  await edit("已改名").click();
  await expect(rename).toHaveValue("新设计");
  await save.click();
  await expect(page.getByRole("alert")).toContainText("分类已更改");
  expect(app.requests("rename_tag")).toHaveLength(0);
  await cancel.click();
  await edit("已改名").click();
  await expect(rename).toHaveValue("已改名");
  await rename.fill("核对后修改");
  await save.click();
  await expect(edit("核对后修改")).toBeVisible();
  await app.restart();
  expect(
    (await call("workspace_meta")).tags.find((tag) => tag.id === a.id).name,
  ).toBe("核对后修改");
  expect(app.requests("rename_tag")).toHaveLength(1);
});

test("暂存时同名分类出现又消失，保留输入并按原版本重新核对", async ({
  app,
}) => {
  const { call, page } = app;
  const a = await call("create_tag", { name: "设计" });
  await call("create_tag", { name: "审阅" });
  const { edit, rename, save, rows } = await catalog(page);
  await edit(a.name).click();
  await rename.fill("设计会");
  await edit("审阅").click();
  const other = await call("create_tag", { name: "设计" });
  await app.notify();
  await expect(edit(a.name + " · " + a.id.slice(0, 8))).toBeVisible();
  await call("delete_tag", { id: other.id });
  await app.notify();
  await edit(a.name).click();
  await expect(rename).toHaveValue("设计会");
  await save.click();
  await expect(page.getByRole("alert")).toContainText("分类已更改");
  expect(app.requests("rename_tag")).toHaveLength(0);
  await button(rows, "核对并继续").click();
  await save.click();
  await expect(edit("设计会")).toBeVisible();
  expect(app.requests("rename_tag")).toMatchObject([
    { id: a.id, expected_version: a.version },
  ]);
});

test("隐藏清单草稿不可重用改名后又改回的分组，重选后才可创建和移组", async ({
  app,
}) => {
  const { call, page } = app;
  const group = await call("create_group", { name: "目标" });
  const list = await call("create_list", { name: "项目" });
  const { tab, create, edit, rows, save } = await catalog(page);
  await tab("清单");
  await create.getByRole("textbox").fill("新增清单");
  await create.getByRole("combobox").selectOption(group.id);
  await edit(list.name).click();
  await rows.getByRole("combobox").selectOption(group.id);
  await tab("分组");
  for (const name of ["已改名", group.name]) {
    await call("rename_group", { id: group.id, name });
    await app.notify();
    await expect(edit(name)).toBeVisible();
  }
  await tab("清单");
  await edit(list.name).click();
  const submit = button(create, "创建");
  for (const [root, action] of [
    [rows, save],
    [create, submit],
  ]) {
    await expect(root.locator("option:checked")).toContainText("重新选择");
    await expect(action).toBeDisabled();
    await root.getByRole("combobox").selectOption(group.id);
  }
  await save.click();
  await expect(edit(list.name)).toBeVisible();
  await submit.click();
  await expect(edit("新增清单")).toBeVisible();
  await app.restart();
  const { lists } = await call("workspace_meta");
  for (const op of ["rename_list", "create_list"])
    expect(app.requests(op)).toMatchObject([{ group_id: group.id }]);
  expect(
    lists
      .filter((l) => l.group_id === group.id)
      .map((l) => l.name)
      .sort(),
  ).toEqual(["新增清单", "项目"]);
});

test("分类键盘编辑、取消、保存后返回同名行，读屏描述匹配实际目标", async ({
  app,
}) => {
  const { call, page } = app;
  const first = await call("create_tag", { name: "同名" });
  const second = await call("create_tag", { name: "同名" });
  const { edit, remove, rename, save, cancel } = await catalog(page);
  const label = (t) => "同名 · " + t.id.slice(0, 8);
  for (const tag of [first, second]) {
    await expect(edit(label(tag))).toHaveAccessibleDescription(label(tag));
    await expect(remove(label(tag))).toHaveAccessibleDescription(label(tag));
  }
  await edit(label(second)).press("Enter");
  await expect(rename).toBeFocused();
  await rename.fill("临时");
  await cancel.press("Space");
  await expect(edit(label(second))).toBeFocused();
  await remove(label(second)).press("Enter");
  await expect(cancel).toBeFocused();
  await cancel.press("Enter");
  await expect(remove(label(second))).toBeFocused();
  await edit(label(second)).press("Space");
  await expect(rename).toBeFocused();
  await rename.fill("核对后");
  await save.press("Enter");
  await expect(edit("核对后")).toBeFocused();
  await expect(edit(first.name)).toHaveAccessibleDescription(first.name);
  expect(app.requests("rename_tag")).toMatchObject([{ id: second.id }]);
  expect(app.requests("delete_tag")).toHaveLength(0);
});

test("分类保存等待回执时主动移焦，回执不把焦点抢回原行", async ({ app }) => {
  const { call, page } = app;
  await call("create_tag", { name: "工作" });
  const { edit, rename, save } = await catalog(page);
  await edit("工作").press("Enter");
  await rename.fill("项目");
  const search = page.getByRole("searchbox");
  const delayed = app.holdNextReply("rename_tag");
  try {
    await save.press("Enter");
    await delayed.received;
    await search.fill("项");
  } finally {
    delayed.release();
  }
  await expect(edit("项目")).toBeVisible();
  await expect(search).toBeFocused();
  expect(app.requests("rename_tag")).toHaveLength(1);
});

test("相同快照换写入者不携带分类管理草稿", async ({ app }) => {
  const { call } = app;
  await call("create_tag", { name: "工作" });
  const path = join(app.directory, "copy.lcb");
  await call("backup", { path });
  const old = await app.openWindow();
  try {
    const { edit, rename, create, tab } = await catalog(old);
    const draft = create.getByRole("textbox");
    await draft.fill("未提交");
    await edit("工作").click();
    await rename.fill("新名称草稿");
    await tab("清单");
    await app.restart(true, { keepOtherWindows: true });
    await call("restore_backup", { path });
    await app.notify(old);
    await expect(draft).toHaveAccessibleName("新标签名称");
    await expect(draft).toHaveValue("");
    await edit("工作").click();
    await expect(rename).toHaveValue("工作");
    expect(app.requests("rename_tag", old)).toHaveLength(0);
  } finally {
    await old.close();
  }
});

for (const suspended of [true, false])
  test(
    "分类被删除又同名重建，只保留可核对的输入 · " +
      (suspended ? "换行后" : "仍在编辑"),
    async ({ app }) => {
      const { call, page } = app;
      const item = await call("create_tag", { name: "设计" });
      await call("create_tag", { name: "评审" });
      const { edit, rename, rows, save } = await catalog(page);
      await edit(item.name).click();
      const raw = suspended ? "设计会" : "设计  会";
      await rename.fill(raw);
      if (suspended) await edit("评审").click();
      await call("delete_tag", { id: item.id });
      const next = await call("create_tag", { name: item.name });
      await app.notify();
      const message = rows
        .getByRole("status")
        .filter({ hasText: "分类已删除" });
      await expect(message).toContainText(raw);
      // The selectable text, unlike textContent, follows CSS whitespace rules.
      const copied = await message
        .locator("bdi")
        .last()
        .evaluate((el) => {
          const selection = window.getSelection();
          selection.selectAllChildren(el);
          const value = selection.toString();
          selection.removeAllRanges();
          return value;
        });
      expect(copied).toBe(raw);
      await edit(item.name).click();
      await expect(rename).toHaveValue(next.name);
      await expect(save).toBeDisabled();
      await button(rows, "放弃草稿").press("Enter");
      await expect(message).toHaveCount(0);
      await expect(page.getByRole("searchbox")).toBeFocused();
      expect(app.requests("rename_tag")).toHaveLength(0);
      await rename.fill("新设计");
      await save.click();
      await expect(edit("新设计")).toBeVisible();
      expect(app.requests("rename_tag")).toMatchObject([{ id: next.id }]);
      await app.restart();
      const { tags } = await call("workspace_meta");
      expect(tags.find((t) => t.id === item.id).deleted).toBe(true);
      expect(tags.find((t) => t.id === next.id).name).toBe("新设计");
    },
  );

test("按住 Enter 打开暂存改名不隐式保存，松开重按才提交", async ({ app }) => {
  const { page, call } = app;
  const a = await call("create_tag", { name: "设计" });
  await call("create_tag", { name: "评审" });
  const { edit, rename } = await catalog(page);
  await edit(a.name).click();
  await rename.fill("新的设计");
  await edit("评审").click();
  await edit(a.name).focus();
  await page.keyboard.down("Enter");
  await expect(rename).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(rename).toHaveValue("新的设计");
  expect(app.requests("rename_tag")).toHaveLength(0);
  await rename.press("Enter");
  await expect(edit("新的设计")).toBeVisible();
  expect(app.requests("rename_tag")).toMatchObject([
    { id: a.id, name: "新的设计" },
  ]);
});
