import { test, expect, jump, quick } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const paint = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );

async function prepare(app) {
  const { page, call } = app;
  await page.setViewportSize({ width: 1150, height: 780 });
  await call("create_tasks", {
    tasks: Array.from({ length: 9 }, (_, i) => ({ title: "核对" + i })),
  });
  await page.reload();
  const row = page.locator(".tasks[aria-busy=false] .task-row").first();
  await expect(row).toBeVisible();
  const id = (await row.locator(".task-content").getAttribute("id")).slice(
    "task-entry-".length,
  );
  await page.locator("#quick-title").fill("保留草稿");
  return { row, id };
}

for (const entry of ["筛选", "搜索", "标题", "星标", "完成"]) {
  test("展开新增时第一次点击不移动目标 · " + entry, async ({ app }) => {
    const { page, call } = app;
    const { row, id } = await prepare(app);
    const target = {
      筛选: button(page, "筛选"),
      搜索: page.getByLabel("搜索任务", { exact: true }),
      标题: row.locator(".task-content"),
      星标: row.locator(".star"),
      完成: row.locator(".toggle-complete"),
    }[entry];
    await target.scrollIntoViewIfNeeded();
    await paint(page);
    const r = await target.boundingBox();
    const point = [r.x + r.width / 2, r.y + r.height / 2];
    const hits = () =>
      target.evaluate(
        (el, [x, y]) => el.contains(document.elementFromPoint(x, y)),
        point,
      );
    expect(await hits()).toBe(true);
    // A second locator-based click would follow the control after reflow.
    await page.mouse.move(...point);
    await page.mouse.down();
    await paint(page);
    const held = await hits();
    await page.mouse.up();
    await paint(page);
    expect(held).toBe(true);
    if (entry === "筛选")
      await expect(target).toHaveAttribute("aria-expanded", "true");
    if (entry === "搜索") await expect(target).toBeFocused();
    if (entry === "标题") {
      await expect(page.locator("#detail-title")).toBeVisible();
      expect(app.requests("get_task").at(-1).id).toBe(id);
      await page.keyboard.press("Escape");
    }
    await expect(page.locator("#quick-title")).toHaveValue("保留草稿");
    if (["星标", "完成", "标题"].includes(entry)) {
      await expect(quick(page).locator(".form-body")).toBeVisible();
      await button(quick(page), "展开或收起草稿").click();
    }
    await expect(quick(page).locator(".form-body")).toHaveCount(0);
    await expect(page.locator("#quick-title")).toHaveValue("保留草稿");
    for (const [name, op] of [
      ["星标", "update_task"],
      ["完成", "set_task_completed"],
    ]) {
      const expected = entry === name;
      if (expected) await expect.poll(() => app.requests(op).length).toBe(1);
      expect(app.requests(op).map((x) => x.id)).toEqual(expected ? [id] : []);
    }
    expect(app.requests("save_task")).toHaveLength(0);
    await app.restart();
    const rows = (await call("snapshot")).tasks;
    expect(
      rows.filter((t) => t.priority === "important").map((t) => t.id),
    ).toEqual(entry === "星标" ? [id] : []);
    expect(rows.filter((t) => t.completed_at).map((t) => t.id)).toEqual(
      entry === "完成" ? [id] : [],
    );
  });
}

for (const changed of [true, false]) {
  test(
    "新增展开时按住星标，再" + (changed ? "改标题拒绝" : "改备注仍可执行"),
    async ({ app }) => {
      const { page, call } = app;
      const { row, id } = await prepare(app);
      const star = row.locator(".star");
      await star.hover();
      await page.mouse.down();
      const edit = await call("update_task", {
        id,
        ...(changed ? { title: "改名" } : { notes: "保留" }),
      });
      const read = app.observeReply("search_tasks");
      await app.notify();
      await read;
      await expect(row.locator(".star")).toBeVisible();
      await paint(page);
      await page.mouse.up();
      if (!changed) await expect(star).toHaveAttribute("aria-pressed", "true");
      else await expect(row).toContainText("改名");
      await paint(page);
      expect(app.requests("update_task")).toHaveLength(changed ? 0 : 1);
      await app.restart();
      expect(await call("get_task", { id })).toMatchObject({
        title: edit.title,
        notes: edit.notes,
        priority: changed ? "normal" : "important",
      });
    },
  );
}

for (const entry of [
  "标题",
  "备注",
  "清单",
  "标签",
  "重要",
  "计划",
  "半填截止",
  "日历新建",
  "日历改预填",
  "日历未确认标签",
]) {
  test("关闭前核对普通草稿 · " + entry, async ({ app }) => {
    const { page, call } = app;
    const calendar = entry.startsWith("日历");
    await call("create_list", { name: "其他清单" });
    await call("create_tag", { name: "新分类" });
    const task = await call("save_task", { task: { title: "原文" } });
    await page.reload();
    if (calendar) await jump(page, "calendar");
    const trigger = calendar
      ? button(page, "添加任务")
      : page.locator("#task-entry-" + task.id);
    await trigger.click();
    const d = page.getByRole("dialog");
    const title = d.locator("#detail-title");
    const due = d.locator("#detail-due");
    const plan = d.getByLabel("计划日期");
    const star = d.getByLabel("标记重要");
    const notes = d.getByLabel("备注");
    const prefill = await plan.inputValue();
    if (entry === "重要") await star.check();
    else if (entry === "半填截止") await due.press("ArrowUp");
    else if (entry === "日历改预填") await plan.clear();
    else if (entry === "计划") await plan.fill("2027-03-02");
    else if (entry === "备注") await notes.fill("已编辑");
    else if (entry === "清单") {
      await button(d, "所属清单").click();
      await d.getByRole("radio", { name: "其他清单" }).click();
      await expect(button(d, "所属清单")).toHaveText("其他清单");
    } else if (entry === "标签" || entry === "日历未确认标签") {
      await button(d, "标签").click();
      if (calendar) {
        await button(d, "新增标签").click();
        await d.getByLabel("新增标签").fill("草稿标签");
      } else await d.getByRole("checkbox", { name: "新分类" }).check();
      await page.keyboard.press("Escape");
      await expect(button(d, "继续编辑")).toHaveCount(0);
    } else await title.fill("已编辑");
    await page.keyboard.press("Escape");
    await paint(page);
    expect(await button(d, "继续编辑").count()).toBe(1);
    await expect(button(d, "继续编辑")).toBeFocused();
    await page.keyboard.press("Escape");
    await button(d, "继续编辑").click();
    if (entry === "重要") await expect(star).toBeChecked();
    else if (entry === "半填截止")
      expect(await due.evaluate((el) => el.validity.badInput)).toBe(true);
    else if (entry === "日历改预填") await expect(plan).toHaveValue("");
    else if (entry === "计划") await expect(plan).toHaveValue("2027-03-02");
    else if (entry === "备注") {
      await expect(notes).toHaveValue("已编辑");
      await expect(notes).toBeFocused();
    } else if (entry === "清单")
      await expect(button(d, "所属清单")).toContainText("其他清单");
    else if (entry === "标签")
      await expect(button(d, "标签")).toContainText("新分类");
    else if (entry === "日历未确认标签")
      await expect(d).toContainText("标签名尚未确认");
    else await expect(title).toHaveValue("已编辑");
    await button(d, "关闭").click();
    await button(d, "放弃草稿并关闭").click();
    await expect(d).toHaveCount(0);
    await trigger.click();
    await expect(title).toHaveValue(calendar ? "" : "原文");
    await expect(plan).toHaveValue(prefill);
    await page.keyboard.press("Escape");
    await expect(d).toHaveCount(0);
    expect(app.requests("save_task")).toHaveLength(0);
    await app.restart();
    expect((await call("snapshot")).tasks).toMatchObject([
      { id: task.id, version: task.version },
    ]);
    expect((await call("snapshot")).tags).toHaveLength(1);
  });
}

test("只搜索或把标题、标签改回原值直接退出，不影响正常保存", async ({
  app,
}) => {
  const { page, call } = app;
  const tags = await Promise.all(
    ["甲", "乙"].map((name) => call("create_tag", { name })),
  );
  const task = await call("save_task", {
    task: { title: "既有", tag_ids: tags.map((t) => t.id) },
  });
  await page.reload();
  const row = page.locator("#task-entry-" + task.id);
  await row.click();
  const d = page.getByRole("dialog");
  const title = d.locator("#detail-title");
  await title.fill("新标题");
  await title.fill("既有");
  await button(d, "标签").click();
  const first = d.getByRole("checkbox", {
    name: tags.find((t) => t.id === task.tag_ids[0]).name,
  });
  await first.uncheck();
  await first.check();
  await d.getByLabel("搜索选项").fill("查找");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(d).toHaveCount(0);
  await row.click();
  await title.fill("确定修改");
  await button(d, "关闭").click();
  await paint(page);
  expect(await button(d, "继续编辑").count()).toBe(1);
  await button(d, "继续编辑").press("Enter");
  await title.press("Enter");
  await expect(d).toHaveCount(0);
  expect(app.requests("save_task")).toHaveLength(1);
  await app.restart();
  expect(await call("get_task", { id: task.id })).toMatchObject({
    title: "确定修改",
    tag_ids: task.tag_ids,
  });
});
