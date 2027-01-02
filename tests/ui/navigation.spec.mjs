import { test, expect, jump } from "./fixture.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
test.use({ hasTouch: true });

test("清单编辑与标签删除确认只作用于打开时的版本", async ({ app }) => {
  const { page, call, restart } = app;
  const group = await call("create_group", { name: "新组" });
  const list = await call("create_list", { name: "原清单" });
  const tag = await call("create_tag", { name: "原标签" });
  await page.reload();
  await jump(page, "catalog");
  await button(page, "清单").click();
  const rows = page.locator("section.rows");
  await button(rows, "编辑分类").click();
  await page.getByLabel("新名称").fill("本地改名");
  await call("rename_list", {
    id: list.id,
    name: "远端清单",
    group_id: group.id,
  });
  // A refreshed list must not lend its version to an earlier edit.
  await button(page, "刷新工作区").click();
  await expect(page.locator('[data-nav="list/' + list.id + '"]')).toHaveText(
    "远端清单",
  );
  await button(rows, "保存").click();
  await expect(page.getByRole("alert")).toContainText("分类已更改");
  await expect(page.getByLabel("新名称")).toHaveValue("本地改名");
  expect(app.requests("rename_list")).toHaveLength(0);
  await button(rows, "取消").click();
  await button(page, "标签").click();
  await button(rows, "删除分类").click();
  await call("rename_tag", { id: tag.id, name: "远端标签" });
  // With no UI refresh the write host still rejects the stale confirmation.
  await button(rows, "确认删除").click();
  await expect(page.getByRole("alert")).toContainText("分类已更改");
  await restart();
  const stored = await call("snapshot");
  expect(stored.lists.find((t) => t.id === list.id)).toMatchObject({
    name: "远端清单",
    group_id: group.id,
  });
  expect(stored.tags.find((t) => t.id === tag.id)).toMatchObject({
    name: "远端标签",
    deleted: false,
  });
  await button(rows, "删除分类").click();
  await button(rows, "确认删除").click();
  await expect(rows).toContainText("尚无标签");
  await button(page, "清单").click();
  await button(rows, "编辑分类").click();
  await expect(rows.getByRole("combobox")).toHaveValue(group.id);
  await page.getByLabel("新名称").fill("核对后改名");
  await button(rows, "保存").click();
  await expect(rows).toContainText("核对后改名");
  expect(app.requests("rename_list")).toHaveLength(1);
  await restart();
  expect(
    (await call("snapshot")).lists.find((t) => t.id === list.id),
  ).toMatchObject({ name: "核对后改名", group_id: group.id });
});

test("分类创建等待回执，后续编辑保留另一份创建草稿", async ({ app }) => {
  const { page } = app;
  await jump(page, "catalog");
  const input = page.getByLabel("新标签名称");
  const delayed = app.holdNextReply("create_tag");
  await input.fill("一次提交");
  await button(page, "创建").click();
  await delayed.received;
  try {
    await expect(input).toBeDisabled();
    await expect(button(page, "正在创建…")).toBeDisabled();
    await button(page, "分组").click();
    await page.getByLabel("新分组名称").fill("独立的分组草稿");
    await button(page, "标签").click();
    await expect(input).toHaveValue("一次提交");
    await expect(input).toBeDisabled();
    await expect(button(page, "正在创建…")).toBeDisabled();
    expect(app.requests("create_tag")).toHaveLength(1);
    expect(app.requests("create_group")).toHaveLength(0);
  } finally {
    delayed.release();
  }
  await expect(input).toHaveValue("");
  await input.fill("下一份草稿");
  await button(page, "编辑分类").click();
  await page.getByLabel("新名称").fill("重命名完成");
  await button(page, "保存").click();
  await expect(page.locator("section.rows")).toContainText("重命名完成");
  await expect(input).toHaveValue("下一份草稿");
  const search = page.getByRole("searchbox", { name: "搜索标签" });
  await search.fill("不存在");
  await expect(page.locator("section.rows")).toContainText("没有匹配的结果");
  await button(page, "分组").click();
  await expect(page.getByLabel("新分组名称")).toHaveValue("独立的分组草稿");
});

test("分类帮助可悬停阅读、按键关闭，窄窗触控可固定和收起", async ({
  app,
}, info) => {
  const { page } = app;
  await jump(page, "catalog");
  const trigger = button(page, "分类有什么区别？");
  const panel = page.getByRole("tooltip");
  await trigger.hover();
  await expect(panel).toContainText("多个标签");
  await expect(panel).toContainText("一个清单");
  await expect(panel).toContainText("归入");
  await panel.hover();
  await expect(panel).toBeVisible();
  await page.screenshot({
    path: info.outputPath("categories.png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await button(page, "分组").focus();
  await page.keyboard.press("Tab");
  await expect(trigger).toBeFocused();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(panel).toBeHidden();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("新标签名称")).toBeFocused();
  await page.setViewportSize({ width: 360, height: 410 });
  await trigger.tap();
  await page.mouse.move(3, 3);
  await expect(panel).toBeInViewport({ ratio: 1 });
  await page.screenshot({
    path: info.outputPath("categories-narrow.png"),
    animations: "disabled",
  });
  await trigger.tap();
  await expect(panel).toBeHidden();
  expect(
    await page.locator("main").evaluate((n) => n.scrollWidth <= n.clientWidth),
  ).toBe(true);
});

test("栏目使用淡出和淡入，连续切换只提交最后一次选择并保留草稿", async ({
  app,
}) => {
  const { page } = app;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.locator("#quick-title").fill("保留的快速新增");
  const observe = () =>
    page.evaluate(() => {
      window.routeFades = [];
      document.addEventListener("animationstart", (event) => {
        if (event.animationName.startsWith("page-"))
          window.routeFades.push(event.animationName);
      });
    });
  await observe();
  await jump(page, "catalog");
  await expect
    .poll(() => page.evaluate(() => window.routeFades.slice().sort()))
    .toEqual(["page-enter", "page-exit"]);
  await page.evaluate(() => {
    for (const route of ["all", "calendar", "important"])
      document.querySelector('[data-nav="' + route + '"]').click();
  });
  await expect(page.locator("h1")).toHaveText("重要");
  await expect(page.locator("#quick-title")).toHaveValue("保留的快速新增");
  await page.emulateMedia({ reducedMotion: "reduce" });
  const direct = await page.evaluate(() => {
    window.routeFades.length = 0;
    document.querySelector('[data-nav="calendar"]').click();
    return document.querySelector("h1").textContent;
  });
  expect(direct).toBe("日历");
  await expect(page.locator(".day").first()).toBeVisible();
  expect(await page.evaluate(() => window.routeFades)).toEqual([]);
  expect(errors).toEqual([]);
});

test("未归属清单说明删除后的去向，打开原任务可重选清单并保存", async ({
  app,
}, info) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "临时清单" });
  const task = await call("save_task", {
    task: { title: "仍需办理", list_id: list.id },
  });
  await page.reload();
  await jump(page, "catalog");
  await button(page, "清单").click();
  const rows = page.locator("section.rows");
  await button(rows, "删除分类").click();
  await expect(rows).toContainText("未归属清单");
  await button(rows, "确认删除").click();
  await expect(rows).not.toContainText("临时清单");
  await button(page, "未归属清单").click();
  await expect(page.getByRole("heading", { name: "未归属清单" })).toBeVisible();
  const row = page.locator(".task-content");
  await expect(row).toContainText("仍需办理");
  const trigger = button(page, "为什么任务没有所属清单？");
  const panel = page.getByRole("tooltip");
  await trigger.hover();
  await expect(panel).toContainText("原先所属的清单已被删除");
  await expect(trigger).toHaveAccessibleDescription(/所属清单.*保存/);
  await panel.hover();
  await expect(panel).toBeVisible();
  await page.screenshot({
    path: info.outputPath("unassigned.png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await button(page, "筛选").click();
  const filter = button(page, "清单筛选");
  await filter.click();
  await page.getByRole("checkbox", { name: "收集箱" }).check();
  await filter.click();
  await expect(page.locator(".empty-tasks")).toContainText("选择「全部清单」");
  await filter.click();
  await button(page, "全部清单").click();
  await filter.click();
  await row.click();
  const dialog = page.getByRole("dialog");
  const picker = button(dialog, "所属清单");
  await expect(picker).toContainText("选择清单");
  await picker.click();
  await dialog.getByRole("radio", { name: "收集箱" }).click();
  await expect(picker).toHaveText("收集箱");
  await button(dialog, "保存").click();
  await expect(dialog).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await app.restart();
  await jump(page, "list/inbox");
  await expect(row).toContainText("仍需办理");
  expect(await call("get_task", { id: task.id })).toMatchObject({
    list_id: "inbox",
  });
});

test("任务栏目按需解释日期规则，切换后不保留前一个提示", async ({ app }) => {
  const { page } = app;
  const panel = page.getByRole("tooltip");
  const trigger = page.locator(".page-heading .page-help button");
  await expect(trigger).toHaveCount(0);
  await jump(page, "today");
  await trigger.tap();
  await expect(panel).toContainText("逾期");
  await jump(page, "planned");
  await expect(
    page.getByRole("heading", { name: "已计划", exact: true }),
  ).toBeVisible();
  await expect(panel).toBeHidden();
  await page.setViewportSize({ width: 360, height: 410 });
  await trigger.tap();
  await expect(panel).toContainText("计划日期或截止日期");
  await expect(panel).toBeInViewport({ ratio: 1 });
  await button(page, "筛选").tap();
  await expect(panel).toBeHidden();
  await page.locator("#quick-title").tap();
  await expect(page.locator("#quick-title")).toBeFocused();
});
