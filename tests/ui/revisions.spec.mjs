import { readFile } from "node:fs/promises";
import path from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const focus = (page) =>
  page.evaluate(() => window.dispatchEvent(new Event("focus")));
const button = (root, name) => root.getByRole("button", { name, exact: true });
const combo = (root, name) => root.getByRole("combobox", { name, exact: true });

test("失效条件在筛选收起时仍有提示，只按明确选择移除并保留有效条件", async ({
  app,
}) => {
  const { page, call } = app;
  const oldList = await call("create_list", { name: "旧清单" });
  const liveList = await call("create_list", { name: "现有清单" });
  const oldTag = await call("create_tag", { name: "旧标签" });
  const liveTag = await call("create_tag", { name: "现有标签" });
  await call("create_tasks", {
    tasks: [
      {
        title: "保留这项",
        list_id: liveList.id,
        tag_ids: [oldTag.id, liveTag.id],
      },
      { title: "没有所选标签", list_id: liveList.id },
      { title: "不在全局所选清单", tag_ids: [liveTag.id] },
    ],
  });
  await page.reload();
  await button(page, "筛选").click();
  for (const [picker, options] of [
    ["清单筛选", ["旧清单", "现有清单"]],
    ["标签筛选", ["旧标签", "现有标签"]],
  ]) {
    await button(page, picker).click();
    for (const name of options)
      await page.getByRole("checkbox", { name, exact: true }).check();
    if (picker === "标签筛选")
      await page.getByRole("radio", { name: "全部满足" }).check();
    await button(page, picker).click();
  }
  const rows = page.locator(".task-content");
  await expect(rows).toHaveCount(1);
  await call("delete_list", { id: oldList.id });
  await call("delete_tag", { id: oldTag.id });
  await app.restart();
  const remove = button(page, "移除失效条件");
  await expect(remove).toBeVisible();
  await expect(page.locator(".empty-tasks")).toBeVisible();
  await button(page, "筛选").click();
  for (const picker of ["清单筛选", "标签筛选"])
    await expect(button(page, picker)).toContainText("1 项已失效");
  await jump(page, "list/" + liveList.id);
  await expect(button(page, "清单筛选")).toHaveCount(0);
  await expect(page.locator(".filters")).toContainText("标签已失效");
  await remove.click();
  await expect(rows).toHaveText([/保留这项/]);
  await jump(page, "all");
  await expect(button(page, "清单筛选")).toContainText("1 项已失效");
  await remove.click();
  await expect(button(page, "清单筛选")).toHaveText("已选 1 项 · 现有清单");
  await expect(button(page, "标签筛选")).toHaveText("已选 1 项 · 现有标签");
  await expect(remove).toHaveCount(0);
  await app.restart();
  await expect(rows).toHaveText([/保留这项/]);
});

test("解决重复规则冲突后可在原详情保存备注", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "两端规则" } });
  const rule = {
    id,
    start: "2026-12-12",
    interval: 1,
    timezone: "Asia/Hong_Kong",
  };
  await call("test_prepare_peer", [
    { op: "set_recurrence", input: { ...rule, frequency: "weekly" } },
  ]);
  await call("set_recurrence", { ...rule, frequency: "daily" });
  await call("test_merge_peer");
  await app.restart();
  expect((await call("get_task", { id })).conflicts.recurrence).toHaveLength(2);
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  const notes = dialog.getByLabel("备注");
  await notes.fill("规则待确认");
  await dialog.getByText("重复任务", { exact: true }).click();
  await expect(dialog.getByText(/重复规则有多个版本/)).toBeVisible();
  await combo(dialog, "频率").selectOption("monthly");
  const pending = app.holdNextReply("set_recurrence");
  try {
    await button(dialog, "保存重复规则").click();
    await pending.received;
    await notes.fill("规则已核对");
    await expect(button(dialog, "保存")).toBeDisabled();
    await notes.press("Control+Enter");
    expect((await call("get_task", { id })).notes).toBe("");
  } finally {
    pending.release();
  }
  await expect(dialog.getByText(/重复规则有多个版本/)).toHaveCount(0);
  await button(dialog, "保存").click();
  await expect(dialog).toHaveCount(0);
  await app.restart();
  const saved = await call("get_task", { id });
  expect(saved.recurrence.frequency).toBe("monthly");
  expect(saved.conflicts.recurrence).toBeUndefined();
  expect(saved.notes).toBe("规则已核对");
});

test("生成实例不能采用详情未显示的新标题、备注和清单", async ({ app }) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "新清单" });
  const { id } = await call("save_task", {
    task: { title: "原标题", notes: "原备注" },
  });
  const day = "2026-11-15";
  await call("set_recurrence", {
    id,
    start: day,
    frequency: "daily",
    timezone: "UTC",
  });
  await page.reload();
  const dialog = page.getByRole("dialog");
  const generate = button(dialog, "生成实例");
  const open = async () => {
    await page.locator(".task-content").click();
    await dialog.getByText("重复任务", { exact: true }).click();
    await dialog.getByLabel("生成实例至").fill(day);
  };
  await open();
  const changed = { title: "新标题", notes: "新备注", list_id: list.id };
  await call("update_task", { id, ...changed });
  // Before refresh the core rejects this write. After refresh the rule
  // is unchanged, but its source fields are no longer the ones on screen.
  await generate.click();
  await expect(dialog.getByRole("alert")).toContainText("未生成实例");
  await expect(page.locator(".task-content")).toContainText(changed.title);
  await expect(dialog.getByLabel("任务标题")).toHaveValue("原标题");
  await expect(dialog.getByLabel("备注")).toHaveValue("原备注");
  await expect(button(dialog, "所属清单")).toHaveText("收集箱");
  await expect(generate).toBeDisabled();
  await expect(dialog.getByText(/核对标题、清单/)).toBeVisible();
  await dialog.getByLabel("间隔").fill("2");
  await expect(button(dialog, "保存重复规则")).toBeDisabled();
  await button(dialog, "确认当前任务").click();
  await expect(dialog.getByLabel("间隔")).toHaveValue("2");
  await button(dialog, "保存重复规则").click();
  await expect(button(dialog, "保存重复规则")).toBeEnabled();
  await expect(generate).toBeDisabled();
  await app.restart();
  expect((await call("snapshot")).tasks).toMatchObject([
    { id, ...changed, recurrence: { interval: 2 } },
  ]);
  await open();
  await expect(dialog.getByLabel("任务标题")).toHaveValue(changed.title);
  await expect(button(dialog, "所属清单")).toHaveText("新清单");
  await generate.click();
  await expect(dialog).toContainText("本机已保存");
  await app.restart();
  expect(
    (await call("snapshot")).tasks.filter((t) => t.series_id === id),
  ).toMatchObject([{ ...changed, original_date: day }]);
});

test("生成实例提示使用已保存内容，原地保存后才继承新标题和清单", async ({
  app,
}) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "待选清单" });
  const { id } = await call("save_task", { task: { title: "初始标题" } });
  const start = "2026-11-15",
    next = "2026-11-16";
  await call("set_recurrence", {
    id,
    start,
    frequency: "daily",
    timezone: "UTC",
  });
  await page.reload();
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("任务标题").fill("草稿标题");
  await button(dialog, "所属清单").click();
  await dialog.getByRole("radio", { name: "待选清单" }).click();
  await expect(button(dialog, "所属清单")).toHaveText("待选清单");
  await dialog.getByText("重复任务", { exact: true }).click();
  const through = dialog.getByLabel("生成实例至");
  await through.fill(start);
  const generate = button(dialog, "生成实例");
  const warning = dialog.getByText(/使用已保存的任务内容/);
  await expect(warning).toBeVisible();
  await generate.click();
  await expect(dialog).toContainText("本机已保存");
  await expect(dialog.getByLabel("任务标题")).toHaveValue("草稿标题");
  await dialog.locator("summary").filter({ hasText: "任务步骤" }).click();
  await dialog.getByLabel("步骤名称").fill("下一步");
  await button(dialog, "保存").click();
  await expect(dialog).toContainText("任务已保存。步骤尚未保存");
  await expect(warning).toHaveCount(0);
  await button(dialog, "添加").click();
  await expect(dialog.getByRole("checkbox", { name: "下一步" })).toBeVisible();
  await through.fill(next);
  await generate.click();
  await expect.poll(async () => (await call("snapshot")).tasks.length).toBe(3);
  await app.restart();
  const { tasks } = await call("snapshot");
  expect(tasks.find((t) => t.original_date === start)).toMatchObject({
    title: "初始标题",
    list_id: "inbox",
    series_id: id,
  });
  expect(tasks.find((t) => t.original_date === next)).toMatchObject({
    title: "草稿标题",
    list_id: list.id,
    series_id: id,
  });
});

for (const [kind, action] of [
  ["list", "完成"],
  ["tag", "标记重要"],
  ["tag", "恢复任务"],
]) {
  test(`删除分类后，旧范围中的「${action}」不能只按任务版本写入`, async ({
    app,
  }) => {
    const { page, call } = app;
    const category = await call("create_" + kind, { name: "临时分类" });
    const task = await call("save_task", {
      task: {
        title: "旧行",
        ...(kind === "list"
          ? { list_id: category.id }
          : { tag_ids: [category.id] }),
      },
    });
    const trash = action === "恢复任务";
    const before = trash ? await call("delete_task", { id: task.id }) : task;
    await page.reload();
    if (kind === "list") await jump(page, "list/" + category.id);
    else {
      if (trash) await jump(page, "trash");
      await button(page, "筛选").click();
      await button(page, "标签筛选").click();
      await page.getByRole("checkbox", { name: "临时分类" }).check();
      await button(page, "筛选").click();
    }
    const target = button(page, trash ? action : action + " 旧行");
    await expect(target).toBeVisible();
    await call("delete_" + kind, { id: category.id });
    const latest = await call("get_task", { id: task.id });
    expect(latest.version).toBe(before.version);
    await target.click();
    await expect(page.getByRole("alert")).toContainText("内容已更新");
    await app.restart();
    expect(await call("get_task", { id: task.id })).toEqual(latest);
  });
}

test("折叠的无效重复间隔不能阻止独立保存备注", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "测试" } });
  await page.reload();
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("备注").fill("保留备注");
  const section = dialog.getByText("重复任务", { exact: true });
  await section.click();
  const interval = dialog.getByLabel("间隔");
  await interval.fill("366");
  await expect(button(dialog, "保存重复规则")).toBeDisabled();
  await expect(dialog.getByRole("alert")).toContainText("1 到 365");
  await section.click();
  await button(dialog, "保存").click();
  await expect(dialog).toContainText("重复规则尚未保存");
  await section.click();
  await expect(interval).toHaveValue("366");
  await button(dialog, "取消").click();
  await button(dialog, "放弃草稿并关闭").click();
  await expect(dialog).toHaveCount(0);
  await app.restart();
  const task = await call("get_task", { id });
  expect(task.notes).toBe("保留备注");
  expect(task.recurrence).toBeFalsy();
});

test("回收站只能恢复已看到的那一次删除", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "原稿" } });
  await call("delete_task", { id });
  await jump(page, "trash");
  const row = page.locator(".task-content");
  await expect(row).toContainText("原稿");
  await expect(row).toBeDisabled();
  await expect(row).not.toHaveAttribute("aria-haspopup");
  await call("restore_task", { id });
  await call("update_task", { id, title: "再次删除", notes: "仍然保留" });
  const latest = await call("delete_task", { id });
  // The native notification can arrive after the user has pressed restore.
  await button(page, "恢复任务").click();
  await expect(page.getByRole("alert")).toContainText("内容已更新");
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject({
    deleted: true,
    version: latest.version,
  });
  await expect(row).toContainText("再次删除");
  await button(page, "恢复任务").click();
  await expect(row).toHaveCount(0);
  expect(await call("get_task", { id })).toMatchObject({
    deleted: false,
    notes: "仍然保留",
  });
});

async function prepareAction(dialog, action) {
  if (action === "删除") {
    await button(dialog, "删除任务").click();
    return button(dialog, "移至回收站");
  }
  await dialog.getByText("历史与字段恢复", { exact: true }).click();
  const history = combo(dialog, "变更记录");
  await history.selectOption(
    await history.locator('[data-op="create_task"]').getAttribute("value"),
  );
  await combo(dialog, "字段").selectOption("title");
  await expect(dialog.locator("pre")).toHaveText("最初标题");
  return button(dialog, "恢复此字段");
}

for (const action of ["删除", "恢复标题"]) {
  test(`${action}前提示放弃草稿，确认等待中不能再编辑`, async ({ app }) => {
    const { page, call } = app;
    const { id } = await call("save_task", { task: { title: "最初标题" } });
    await call("update_task", { id, title: "后来标题" });
    await page.reload();
    const dialog = page.getByRole("dialog");
    await page.locator(".task-content").click();
    const original = await prepareAction(dialog, action);
    const notes = dialog.getByRole("textbox", { name: "备注", exact: true });
    await notes.fill("重要草稿");
    await expect(original).toHaveCount(0);
    await expect(dialog).toContainText("放弃草稿");
    // Keep the first draft via a regular save, then explicitly discard a second one.
    await button(dialog, "保存").click();
    await expect(dialog).toHaveCount(0);
    await page.locator(".task-content").click();
    await expect(notes).toHaveValue("重要草稿");
    await notes.fill("明确放弃");
    await prepareAction(dialog, action);
    const deleting = action === "删除";
    const pending = app.holdNextReply(
      deleting ? "delete_task" : "restore_field",
    );
    try {
      await button(
        dialog,
        deleting ? "放弃草稿并移至回收站" : "放弃草稿并恢复此字段",
      ).click();
      await pending.received;
      await expect(notes).toBeDisabled();
      await expect(dialog.locator("#detail-title")).toBeDisabled();
    } finally {
      pending.release();
    }
    await expect(dialog).toHaveCount(0);
    await app.restart();
    expect(await call("get_task", { id })).toMatchObject({
      title: deleting ? "后来标题" : "最初标题",
      deleted: deleting,
      notes: "重要草稿",
    });
  });
}

for (const action of ["删除", "恢复标题"]) {
  test(
    action + "的旧确认不能覆盖后续修改，重新查看后可操作",
    async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("save_task", { task: { title: "最初标题" } });
      await call("update_task", { id, title: "确认时的标题" });
      await page.reload();
      const row = page.locator(".task-content");
      await row.click();
      const dialog = page.getByRole("dialog");
      const confirm = await prepareAction(dialog, action);
      const updated = await call("update_task", {
        id,
        title: "其他端的新标题",
        notes: "需保留",
      });
      if (action === "恢复标题") {
        // Deliver a newer task into an editor whose original fields remain visible.
        const fresh = app.holdNextReply("get_task");
        try {
          await focus(page);
          expect((await fresh.received).version).toBe(updated.version);
        } finally {
          fresh.release();
        }
        await expect(row).toContainText(updated.title);
        await expect(dialog.locator("#detail-title")).toHaveValue(
          "确认时的标题",
        );
        // A refreshed task must invalidate the old confirmation immediately.
        await expect(dialog).toContainText("重新打开任务后再恢复");
        await expect(confirm).toHaveCount(0);
        await expect(combo(dialog, "变更记录")).toHaveValue("");
      } else {
        await confirm.click();
        await expect(dialog.getByRole("alert")).toContainText("本次操作未执行");
      }
      await app.restart();
      expect(await call("get_task", { id })).toMatchObject({
        title: updated.title,
        version: updated.version,
        deleted: false,
      });
      await row.click();
      await expect(dialog.locator("#detail-title")).toHaveValue(updated.title);
      await (await prepareAction(dialog, action)).click();
      await expect(dialog).toHaveCount(0);
      await app.restart();
      expect(await call("get_task", { id })).toMatchObject({
        title: action === "删除" ? updated.title : "最初标题",
        deleted: action === "删除",
        notes: "需保留",
      });
    },
  );
}

async function calendarDay(page, day) {
  await page.evaluate((day) => {
    localStorage.setItem("listcove.month", JSON.stringify(day.slice(0, 7)));
    localStorage.setItem("listcove.calendar.day", JSON.stringify(day));
  }, day);
}

for (const view of ["清单", "日历"]) {
  test(
    view + "查询条件未变时，版本刷新前和等待中均不能改到已移出的同名任务",
    async ({ app }) => {
      const { page, call } = app;
      const left = await call("create_list", { name: "甲" }),
        right = await call("create_list", { name: "乙" });
      const day = "2026-12-10",
        other = "2026-12-11";
      const title = "同名任务";
      const here = { list_id: left.id, planned_date: day };
      const there = { list_id: right.id, planned_date: other };
      const {
        tasks: [a, b],
      } = await call("create_tasks", {
        tasks: [
          { title, ...here },
          { title, ...there },
        ],
      });
      await calendarDay(page, day);
      await page.reload();
      const calendar = view === "日历";
      await jump(page, calendar ? "calendar" : "list/" + left.id);
      const row = page.locator(calendar ? ".calendar-task" : ".task-content");
      await expect(row).toHaveCount(1);
      const move = async (out, into) => {
        await call("update_task", { id: out.id, ...there });
        await call("update_task", { id: into.id, ...here });
      };
      await move(a, b);
      // Click before the app knows the native workspace changed.
      await row.click();
      await expect(page.getByRole("alert")).toContainText("任务已移出当前范围");
      const dialog = page.getByRole("dialog");
      await expect(dialog).toHaveCount(0);
      await app.restart();
      await expect(row).toHaveCount(1);
      await move(b, a);
      const hold = app.holdNextReply("search_tasks");
      try {
        await focus(page);
        const result = await hold.received;
        expect(result.tasks.find((t) => t.planned_date === day)?.id).toBe(a.id);
        if (calendar) {
          await expect(row).toHaveCount(0);
        } else {
          await expect(page.locator(".tasks")).toHaveAttribute("inert", "");
          // A real pointer event and keyboard focus on the stale row must both fail.
          const rect = await row.boundingBox();
          await page.mouse.click(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          );
          await row.evaluate((el) => el.focus());
          await expect(row).not.toBeFocused();
          await expect(dialog).toHaveCount(0);
        }
      } finally {
        hold.release();
      }
      await row.click();
      await expect(dialog.getByLabel("计划日期")).toHaveValue(day);
      await dialog.getByLabel("备注").fill("选中项");
      await button(dialog, "保存").click();
      await expect(dialog).toHaveCount(0);
      await app.restart();
      expect((await call("get_task", { id: a.id })).notes).toBe("选中项");
      expect((await call("get_task", { id: b.id })).notes).toBe("");
    },
  );
}

for (const dim of ["due", "planned"]) {
  test(
    "日历 " + dim + " 空交集不能扩大统计或导出，回到范围内恢复单日选择",
    async ({ app }) => {
      const { page, call, files, directory } = app;
      const dates = ["2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13"];
      const { tasks } = await call("create_tasks", {
        tasks: dates.map((day, i) => ({
          title: "日程" + i,
          planned_date: day,
          due: { date: dates[3 - i] },
        })),
      });
      await calendarDay(page, dates[0]);
      await jump(page, "calendar");
      await combo(page, "日期维度").selectOption(dim);
      await button(page, "筛选").click();
      const range = page.locator(".filter-options input[type=date]");
      await range.first().fill(dates[1]);
      await range.last().fill(dates[2]);
      for (const day of [dates[0], dates[3], "undated"]) {
        await page.locator("#day-" + day).click();
        await expect(
          page.getByText("当天没有符合条件的任务", { exact: true }),
        ).toBeVisible();
        await jump(page, "data");
        await combo(page, "范围").selectOption("filter");
        await expect(
          page.getByText("当前筛选没有匹配的任务", { exact: true }),
        ).toBeVisible();
        await expect(button(page, "预览范围")).toBeDisabled();
        await expect(button(page, "保存 JSON…")).toHaveCount(0);
        await jump(page, "stats");
        await expect(page.locator(".metric strong").first()).toHaveText("4");
        await combo(page, "统计范围").selectOption("true");
        await expect(
          page.getByText("当前筛选没有匹配的任务", { exact: true }),
        ).toBeVisible();
        await expect(page.locator(".metric")).toHaveCount(0);
        await jump(page, "calendar");
      }
      await page.locator("#day-" + dates[1]).click();
      await expect(page.locator(".calendar-task")).toHaveCount(1);
      await jump(page, "data");
      await combo(page, "范围").selectOption("filter");
      await button(page, "预览范围").click();
      files.save = path.join(directory, "scope.json");
      await button(page, "保存 JSON…").click();
      await expect(page.locator("main").getByRole("status")).toContainText(
        "scope.json",
      );
      expect(
        JSON.parse(await readFile(files.save, "utf8")).tasks.map((t) => t.id),
      ).toEqual([tasks[dim === "due" ? 2 : 1].id]);
    },
  );
}

test("勾选时核对旧行范围，复核中不导出部分选择，允许跨清单选择", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  const left = await call("create_list", { name: "甲" }),
    right = await call("create_list", { name: "乙" });
  const {
    tasks: [a, b],
  } = await call("create_tasks", {
    tasks: [left, right].map((l) => ({ title: "同名", list_id: l.id })),
  });
  await page.reload();
  await jump(page, "list/" + left.id);
  await button(page, "选择").click();
  const box = page.getByRole("checkbox", { name: "选择任务 同名" });
  await expect(box).toBeVisible();
  await call("update_task", { id: a.id, list_id: right.id, notes: "已经在乙" });
  await call("update_task", { id: b.id, list_id: left.id });
  await box.click();
  await expect(page.getByRole("alert")).toContainText("未选中该任务");
  await jump(page, "data");
  await combo(page, "范围").selectOption("selected");
  await expect(button(page, "预览范围")).toBeDisabled();
  await jump(page, "list/" + left.id);
  await button(page, "选择").click();
  await box.check();
  await expect(box).toBeEnabled();
  await jump(page, "list/" + right.id);
  const pending = app.holdNextReply("check_task_selection");
  try {
    await box.check();
    await pending.received;
    await jump(page, "data");
    await combo(page, "范围").selectOption("selected");
    await expect(button(page, "预览范围")).toBeDisabled();
  } finally {
    pending.release();
  }
  await button(page, "预览范围").click();
  files.save = path.join(directory, "both.json");
  await button(page, "保存 JSON…").click();
  await expect(page.locator("main").getByRole("status")).toContainText(
    "both.json",
  );
  expect(
    JSON.parse(await readFile(files.save, "utf8"))
      .tasks.map((t) => t.id)
      .sort(),
  ).toEqual([a.id, b.id].sort());
});

test("目标清单查询到达前已删除，上一页的同一任务不能成为可操作行", async ({
  app,
}) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "正在切入" });
  const task = await call("save_task", {
    task: { title: "原任务", list_id: list.id },
  });
  await page.reload();
  const row = page.locator(".task-content");
  await expect(row).toContainText("原任务");
  const pending = app.holdNextRequest(
    "search_tasks",
    (q) => q.list_ids?.[0] === list.id,
  );
  try {
    await jump(page, "list/" + list.id);
    expect((await pending.received).list_ids).toEqual([list.id]);
    await expect(page.locator(".tasks")).toHaveAttribute("aria-busy", "true");
    await expect(page.locator(".task-content:not([inert] *)")).toHaveCount(0);
    await call("delete_list", { id: list.id });
  } finally {
    pending.release();
  }
  expect((await pending.delivered).tasks).toEqual([]);
  await expect(page.locator(".tasks")).toHaveAttribute("aria-busy", "false");
  await expect(row).toHaveCount(0);
  expect(app.requests("get_task")).toHaveLength(0);
  expect((await call("get_task", { id: task.id })).unassigned).toBe(true);
});

test("已删清单旧行无法编辑，原任务可从未归属清单明确打开", async ({ app }) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "待删除" });
  const task = await call("save_task", {
    task: { title: "原任务", list_id: list.id },
  });
  await page.reload();
  const listRead = app.observeReply(
    "search_tasks",
    (q) => q.list_ids?.[0] === list.id,
  );
  await jump(page, "list/" + list.id);
  expect((await listRead).tasks.map((t) => t.id)).toEqual([task.id]);
  const row = page.locator(".task-content");
  await expect(row).toBeVisible();
  await call("delete_list", { id: list.id });
  await row.click();
  await expect(page.getByRole("alert")).toContainText("任务已移出当前范围");
  expect(app.requests("get_task")).toMatchObject([
    { id: task.id, expected_query: { list_ids: [list.id] } },
  ]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await jump(page, "unassigned");
  const entryIndex = app.requests("get_task").length;
  await row.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("任务标题")).toHaveValue(task.title);
  expect(app.requests("get_task")[entryIndex]).toMatchObject({
    id: task.id,
    expected_query: { view: "unassigned" },
  });
  await dialog.getByLabel("备注").fill("已核对归属");
  await button(dialog, "保存").click();
  await expect(dialog).toHaveCount(0);
  await app.restart();
  expect(await call("get_task", { id: task.id })).toMatchObject({
    notes: "已核对归属",
    unassigned: true,
  });
});

test("旧版保留的倒置日历范围在数据页重启后仍视为空交集", async ({ app }) => {
  const { page } = app;
  await jump(page, "data");
  await page.evaluate(() =>
    localStorage.setItem(
      "listcove.scope",
      JSON.stringify({
        from: "2026-12-11",
        to: "2026-12-10",
        dimension: "due",
      }),
    ),
  );
  await app.restart();
  await combo(page, "范围").selectOption("filter");
  await expect(button(page, "预览范围")).toBeDisabled();
  await expect(
    page.getByText("当前筛选没有匹配的任务", { exact: true }),
  ).toBeVisible();
});

test("标签筛选失效后不能用旧条件预览导出", async ({ app }) => {
  const { page, call } = app;
  const tag = await call("create_tag", { name: "计划中的标签" });
  await page.reload();
  await button(page, "筛选").click();
  await button(page, "标签筛选").click();
  await page.getByRole("checkbox", { name: "计划中的标签" }).check();
  await button(page, "标签筛选").click();
  await jump(page, "data");
  await combo(page, "范围").selectOption("filter");
  await expect(button(page, "预览范围")).toBeEnabled();
  await call("delete_tag", { id: tag.id });
  await focus(page);
  await expect(button(page, "预览范围")).toBeDisabled();
  await expect(page.getByText(/筛选中的标签已不可用/)).toBeVisible();
  await combo(page, "范围").selectOption("all");
  await expect(button(page, "预览范围")).toBeEnabled();
});
