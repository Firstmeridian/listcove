import { readFile } from "node:fs/promises";
import path from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const focus = (page) =>
  page.evaluate(() => window.dispatchEvent(new Event("focus")));
const button = (root, name) => root.getByRole("button", { name, exact: true });
const combo = (root, name) => root.getByRole("combobox", { name, exact: true });

test("回收站只能恢复已看到的那一次删除", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "原稿" } });
  await call("delete_task", { id });
  await jump(page, "trash");
  const row = page.locator(".task-content");
  await expect(row).toContainText("原稿");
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
      }
      await confirm.click();
      await expect(dialog.getByRole("alert")).toContainText("本次操作未执行");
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

test("已删清单旧行无法编辑，原任务可从待归置明确打开", async ({ app }) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "待删除" });
  const task = await call("save_task", {
    task: { title: "原任务", list_id: list.id },
  });
  await page.reload();
  await jump(page, "list/" + list.id);
  const row = page.locator(".task-content");
  await expect(row).toBeVisible();
  await call("delete_list", { id: list.id });
  await row.click();
  await expect(page.getByRole("alert")).toContainText("任务已移出当前范围");
  await expect(row).toHaveCount(0);
  await jump(page, "unassigned");
  await row.click();
  const dialog = page.getByRole("dialog");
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
