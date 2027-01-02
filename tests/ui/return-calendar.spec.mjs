import { test, expect, jump } from "./fixture.mjs";
import {
  day,
  expectNoActiveRows,
  november,
  openCalendarTask,
} from "./calendar-return.mjs";

for (const save of [false, true]) {
  test(`日历${save ? "保存" : "取消"}后工作区读取失败，新月份查询仍显示真实任务`, async ({
    app,
  }) => {
    const { page } = app;
    const view = await openCalendarTask(app);
    const next = "2026-12-01";
    const task = await app.call("save_task", {
      task: { title: "隔月任务", planned_date: next },
    });
    app.failNextRead("workspace_meta");
    if (save) await view.saveButton.click();
    else {
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "放弃草稿并关闭" }).press("Enter");
    }
    const error = page.getByRole("alert");
    await expect(error).toContainText("workspace_meta");
    await expectNoActiveRows(view.panel);
    const start = app.requests("search_tasks").length;
    const nextMonth = app.observeReply(
      "search_tasks",
      (q) =>
        q.from === next && q.to === "2026-12-31" && q.dimension === "planned",
    );
    await page.getByRole("button", { name: "下个月" }).click();
    expect((await nextMonth).tasks).toMatchObject([
      { id: task.id, planned_date: next },
    ]);
    await expect(page.locator("#day-" + next)).toHaveAttribute(
      "aria-label",
      / · 1$/,
    );
    await expect(view.panel).toHaveAttribute("aria-busy", "false");
    const active = view.panel.locator(".calendar-task");
    await expect(active).toHaveText(task.title);
    expect(app.requests("search_tasks").slice(start)).toHaveLength(1);
    await active.click();
    await expect(view.dialog.getByLabel("计划日期")).toHaveValue(next);
    expect(app.requests("get_task").at(-1).id).toBe(task.id);
    expect(app.requests("save_task")).toHaveLength(Number(save));
  });
}

for (const failed of [false, true]) {
  test(`改期后元数据${failed ? "失败" : "延迟"}，再次点击当前日历不能解除旧月保护`, async ({
    app,
  }) => {
    const { page } = app;
    const view = await openCalendarTask(app);
    const next = "2026-12-02";
    await view.dialog.getByLabel("计划日期").fill(next);
    const start = app.requests("search_tasks").length;
    const hold = failed ? undefined : app.holdNextReply("workspace_meta");
    if (failed) app.failNextRead("workspace_meta");
    const month = app.observeReply("search_tasks", november());
    try {
      await view.saveButton.click();
      if (hold) await hold.received;
      else
        await expect(page.getByRole("alert")).toContainText("workspace_meta");
      await expect(view.dialog).toHaveCount(0);
      await expectNoActiveRows(view.panel);
      await jump(page, "calendar");
      await expectNoActiveRows(view.panel);
      await page.locator("#day-2026-11-29").click();
      await view.selected.click();
      await expectNoActiveRows(view.panel);
      expect(app.requests("search_tasks").length).toBe(start);
      if (failed)
        await page.getByRole("button", { name: "重试", exact: true }).click();
    } finally {
      hold?.release();
    }
    expect((await month).tasks).toEqual([]);
    await expect(view.panel.locator(".empty")).toBeVisible();
    await expect(view.entry).toHaveCount(0);
    expect(await app.call("get_task", { id: view.id })).toMatchObject({
      planned_date: next,
    });
    expect(app.requests("save_task")).toHaveLength(1);
  });
}

test("无日期和截止查询可独立恢复，先前缓存的月结果仍需重新验证", async ({
  app,
}) => {
  const { page } = app;
  const view = await openCalendarTask(app);
  // Neither of these two tasks can prove the save by containing the original row.
  const undated = await app.call("save_task", { task: { title: "无计划" } });
  const due = await app.call("save_task", {
    task: { title: "截止", due: { date: day }, planned_date: day },
  });
  app.failNextRead("workspace_meta");
  await view.dialog.getByLabel("计划日期").fill("2026-12-02");
  await view.saveButton.click();
  await expect(page.getByRole("alert")).toContainText("workspace_meta");
  const start = app.requests("search_tasks").length;
  const none = app.observeReply(
    "search_tasks",
    (q) => q.dimension === "planned" && q.undated,
  );
  await page.locator("#day-undated").click();
  expect((await none).tasks).toMatchObject([{ id: undated.id }]);
  const visible = view.panel.locator(".calendar-task");
  await expect(visible).toHaveText("无计划");
  await view.selected.click();
  await expectNoActiveRows(view.panel);
  expect(app.requests("search_tasks").slice(start)).toHaveLength(1);
  const change = page.getByLabel("日期维度", { exact: true });
  const freshDue = app.observeReply("search_tasks", november("due"));
  await change.selectOption("due");
  expect((await freshDue).tasks).toMatchObject([{ id: due.id }]);
  await expect(visible).toHaveText("截止");
  const freshMonth = app.observeReply("search_tasks", november());
  await change.selectOption("planned");
  expect((await freshMonth).tasks).toMatchObject([{ id: due.id }]);
  await expect(visible).toHaveText("截止");
  await expect(view.entry).toHaveCount(0);
  expect(app.requests("search_tasks").slice(start)).toHaveLength(3);
});

test("日历查询等待时单按 CapsLock 不取消原任务焦点", async ({ app }) => {
  const view = await openCalendarTask(app);
  const month = app.holdNextReply("search_tasks", november());
  try {
    await view.saveButton.click();
    expect((await month.received).tasks).toMatchObject([view.expected]);
    await expect(view.selected).toBeFocused();
    await app.page.keyboard.press("CapsLock");
    await expect(view.selected).toBeFocused();
  } finally {
    month.release();
  }
  await month.delivered;
  await expect(view.entry).toBeFocused();
});

test("关闭前已发起的旧月查询晚到，不能当作关闭后的新查询", async ({ app }) => {
  const view = await openCalendarTask(app);
  const before = app.holdNextReply("search_tasks", november());
  try {
    await app.call("create_tag", { name: "只刷新" });
    await app.notify();
    expect((await before.received).tasks).toMatchObject([
      { id: view.id, version: view.version },
    ]);
    await view.dialog.getByLabel("计划日期").fill("2026-12-02");
    app.failNextRead("workspace_meta");
    await view.saveButton.click();
    await expect(app.page.getByRole("alert")).toContainText("workspace_meta");
  } finally {
    before.release();
  }
  await before.delivered;
  await expectNoActiveRows(view.panel);
  const after = app.observeReply("search_tasks", november());
  await app.page.getByRole("button", { name: "重试", exact: true }).click();
  expect((await after).tasks).toEqual([]);
  await expect(view.panel.locator(".empty")).toBeVisible();
  await expect(view.selected).toBeFocused();
});
