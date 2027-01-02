import { readFile } from "node:fs/promises";
import path from "node:path";
import { test, expect, jump, quick } from "./fixture.mjs";
import { refreshDuringInput } from "./input-refresh.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
async function finishText(app, field, text) {
  await field.fill(text);
  await refreshDuringInput(app, field);
  await app.page.keyboard.insertText("末段");
  await expect(field).toHaveAttribute("data-native-input", text + "末段");
  await expect(field).toHaveValue(text + "末段");
}

for (const action of [
  "新标签名称",
  "新名称",
  "搜索标签",
  "搜索任务",
  "搜索选项",
]) {
  test(`刷新时保留${action}的末段并按完整内容操作`, async ({ app }) => {
    const { page, call } = app;
    const rows = page.locator(".category-list .line");
    await call("create_tag", { name: "工作" });
    if (action.startsWith("搜索"))
      await call("create_tag", { name: "工作末段" });
    await call("save_task", { task: { title: "工作末段" } });
    await call("save_task", { task: { title: "工作" } });
    await page.reload();
    await expect(page.locator(".task-content")).toHaveCount(2);
    if (action === "搜索选项") {
      await quick(page).getByLabel("添加待办").fill("草稿");
      await button(quick(page), "标签").click();
    } else if (action !== "搜索任务") {
      await jump(page, "catalog");
      if (action === "新名称") await button(page, "编辑分类").click();
    }
    const field = page.getByLabel(action, { exact: true });
    await finishText(app, field, "工作");
    if (action.startsWith("搜索")) {
      const results =
        action === "搜索任务"
          ? page.locator(".task-content")
          : action === "搜索标签"
            ? rows
            : page.locator(".pick-options label");
      await expect(results).toHaveCount(1);
      await expect(results).toContainText("工作末段");
      return;
    }
    await field.press("Enter");
    await expect(rows.filter({ hasText: "工作末段" })).toHaveCount(1);
    await app.restart();
    const names = (await call("snapshot")).tags.map((t) => t.name);
    expect(names.sort()).toEqual(
      action === "新名称" ? ["工作末段"] : ["工作", "工作末段"],
    );
  });
}

for (const list of [true, false])
  for (const create of [true, false]) {
    const label = list ? "所属清单" : "标签";
    test(`刷新时${create ? "输入" : "选择"}${label}，重启后保留实际关联`, async ({
      app,
    }) => {
      const { page, call } = app;
      if (!create)
        await call(list ? "create_list" : "create_tag", { name: "工作" });
      await page.reload();
      const form = quick(page),
        title = form.getByLabel("添加待办");
      await title.fill("关联核对");
      await button(form, label).click();
      if (create) {
        const action = list ? "新建清单" : "新增标签";
        await button(form, action).click();
        const input = form.getByRole("textbox", { name: action, exact: true });
        await finishText(app, input, "工作");
        await input.press("Enter");
      } else {
        const choice = form.getByRole(list ? "radio" : "checkbox", {
          name: "工作",
          exact: true,
        });
        await refreshDuringInput(app, choice);
        await choice.click();
        if (!list) {
          await expect(choice).toHaveAttribute("data-native-checked", "true");
          await expect(choice).toBeChecked();
          await choice.press("Escape");
        }
      }
      const expected = create ? "工作末段" : "工作";
      await expect(button(form, label)).toContainText(expected);
      await expect(page.locator(".task-content")).toContainText("后台新增");
      await title.press("Enter");
      await expect(page.locator(".task-content")).toHaveCount(2);
      await app.restart();
      const { tasks, tags, lists } = await call("snapshot");
      const task = tasks.find((t) => t.title === "关联核对");
      const item = (list ? lists : tags).find((t) => t.name === expected);
      expect(list ? [task.list_id] : task.tag_ids).toEqual([item.id]);
    });
  }

for (const upper of [true, false]) {
  const label = upper ? "至" : "从";
  test(`删去筛选日期“${label}”的一段不放宽查询和实际导出，补全及清空生效`, async ({
    app,
  }) => {
    const { page, call, files, directory } = app;
    const dates = ["2027-01-01", "2027-01-02", "2027-01-03"];
    await call("create_tasks", {
      tasks: dates.map((planned_date) => ({
        title: planned_date,
        planned_date,
      })),
    });
    await page.reload();
    const rows = page.locator(".task-content"),
      filters = page.locator(".filters");
    await expect(rows).toHaveCount(3);
    async function open() {
      const toggle = button(filters, "筛选");
      if ((await toggle.getAttribute("aria-expanded")) !== "true")
        await toggle.click();
    }
    await open();
    const field = filters.getByLabel(label, { exact: true });
    const applied = dates[upper ? 0 : 2];
    await field.fill(applied);
    await expect(rows).toHaveCount(1);
    await field.press("Delete");
    await field.press("Tab");
    await expect(filters.getByRole("status")).toContainText(applied);
    await expect(rows).toHaveCount(1);
    await jump(page, "data");
    await page
      .getByRole("combobox", { name: "范围", exact: true })
      .selectOption("filter");
    await button(page, "预览范围").click();
    files.save = path.join(directory, "range.json");
    await button(page, "保存 JSON…").click();
    await expect(page.locator("main").getByRole("status")).toContainText(
      "range.json",
    );
    expect(
      JSON.parse(await readFile(files.save, "utf8")).tasks.map(
        (t) => t.planned_date,
      ),
    ).toEqual([applied]);
    await app.restart();
    await jump(page, "all");
    await open();
    await expect(field).toHaveValue(applied);
    await field.press("Delete");
    await field.fill(dates[1]);
    await expect(rows).toHaveCount(2);
    await field.fill("");
    await expect(rows).toHaveCount(3);
    await field.fill(applied);
    await field.press("Delete");
    await button(filters, "清除附加筛选").click();
    await expect(filters.getByRole("status")).toHaveCount(0);
    await expect(field).toHaveValue("");
    expect(await field.evaluate((el) => el.validity.valid)).toBe(true);
    await expect(rows).toHaveCount(3);
  });
}

for (const deleted of ["original", "target", "unrelated", "late"]) {
  test(`选择分组时删除 ${deleted}，不能把选择改成无分组`, async ({ app }) => {
    const { page, call } = app;
    const ids = {};
    for (const name of ["original", "target", "unrelated"])
      if (name !== "target" || deleted !== "late")
        ids[name] = (await call("create_group", { name })).id;
    await page.reload();
    await jump(page, "catalog");
    await button(page.locator("main .segmented"), "清单").click();
    const form = page.locator(".category-create");
    await form.getByLabel("新清单名称").fill("新项目");
    const field = form.getByRole("combobox");
    await field.selectOption(ids.original);
    if (deleted === "late") {
      await field.focus();
      ids.target = (await call("create_group", { name: "target" })).id;
      await app.notify();
      await expect(field).toContainText("target");
    }
    const removed = deleted === "late" ? "target" : deleted;
    await call("delete_group", { id: ids[removed] });
    await refreshDuringInput(app, field);
    await field.press("t");
    await expect(field).toHaveAttribute("data-native-input", ids.target);
    await field.press("Tab");
    const create = button(form, "创建");
    if (removed === "target") {
      await expect(field.locator("option:checked")).toContainText("分组已删除");
      await expect(create).toBeDisabled();
      await field.selectOption("");
    } else await expect(field).toHaveValue(ids.target);
    await create.click();
    await expect(form.getByLabel("新清单名称")).toHaveValue("");
    await app.restart();
    const list = (await call("workspace_meta")).lists.find(
      (l) => l.name === "新项目",
    );
    expect(list.group_id ?? null).toBe(
      removed === "target" ? null : ids.target,
    );
  });
}
for (const change of ["原名变化", "重名新增", "无关组改名"]) {
  test("清单明确选组 · 键入过程中" + change, async ({ app }) => {
    const { page, call } = app;
    const target = await call("create_group", { name: "target" });
    const right = await call("create_group", { name: "other" });
    await page.reload();
    await jump(page, "catalog");
    await button(page.locator("main .segmented"), "清单").click();
    const form = page.locator(".category-create");
    await form.getByLabel("新清单名称").fill("键入清单");
    const select = form.getByRole("combobox");
    const submit = button(form, "创建");
    if (change === "原名变化")
      await call("rename_group", { id: target.id, name: "changed" });
    await call("rename_group", {
      id: right.id,
      name: change === "无关组改名" ? "other+" : "target",
    });
    await refreshDuringInput(app, select);
    await select.press("t");
    await expect(select).toHaveAttribute("data-native-input", target.id);
    await select.press("Tab");
    await expect(select).toContainText(
      change === "无关组改名"
        ? "other+"
        : change === "原名变化"
          ? "changed"
          : "target · ",
    );
    if (change !== "无关组改名") {
      if (await submit.isEnabled()) await submit.click();
      expect(app.requests("create_list")).toHaveLength(0);
      await expect(select.locator("option:checked")).toContainText("重新选择");
      // Repeat the same race while the "select again" option is current.
      if (change === "原名变化") {
        await call("rename_group", { id: right.id, name: "travel" });
        await refreshDuringInput(app, select);
        await select.press("t");
        await expect(select).toHaveAttribute("data-native-input", right.id);
        await select.press("Tab");
        await expect(select).toContainText("travel");
        expect(await submit.isEnabled()).toBe(false);
        await expect(select.locator("option:checked")).toContainText(
          "重新选择",
        );
      }
      await select.selectOption(right.id);
    }
    const saved = app.observeReply("create_list");
    await submit.click();
    await saved;
    await app.restart();
    const result = (await call("workspace_meta")).lists.filter(
      (l) => l.name === "键入清单",
    );
    expect(result).toHaveLength(1);
    expect(app.requests("create_list")).toHaveLength(1);
    expect(result[0].group_id).toBe(
      change === "无关组改名" ? target.id : right.id,
    );
  });
}
