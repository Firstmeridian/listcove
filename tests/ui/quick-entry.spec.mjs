import { test, expect, jump, quick } from "./fixture.mjs";
import { refreshDuringInput, useEnglish } from "./input-refresh.mjs";
import path from "node:path";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const today = "2027-01-03";
async function start(app, view) {
  const { page } = app;
  await page.clock.setFixedTime(new Date("2027-01-02T16:05:00Z"));
  await page.reload();
  await expect(page.locator(".eyeline")).toHaveText("2027年1月3日");
  await jump(page, view);
  const q = quick(page),
    title = q.locator("#quick-title");
  await title.focus();
  return {
    q,
    title,
    plan: q.getByLabel("计划日期", { exact: true }),
    star: q.getByLabel("标记重要", { exact: true }),
  };
}

for (const view of ["today", "important", "all", "planned", "list/inbox"]) {
  test(
    "只输标题从 " + view + " 按所见预填，成功后可直接按本次 ID 查看",
    async ({ app }) => {
      const { page, call } = app;
      const { title, plan, star } = await start(app, view);
      const expected = {
        priority: view === "important" ? "important" : "normal",
        planned_date: view === "today" ? today : null,
        list_id: "inbox",
        reminder: null,
        due: null,
        title: "标题",
      };
      expect(await plan.inputValue()).toBe(expected.planned_date ?? "");
      expect(await star.isChecked()).toBe(view === "important");
      await title.fill(expected.title);
      const saved = app.observeReply("save_task");
      await title.press("Enter");
      const row = await saved;
      expect(row).toMatchObject(expected);
      expect(app.requests("save_task")).toMatchObject([{ task: expected }]);
      const entry = page.locator("#task-entry-" + row.id);
      await expect(page.locator(".tasks")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      await expect(entry).toHaveCount(view === "planned" ? 0 : 1);
      const show = button(page, "查看任务");
      expect(await show.count()).toBe(1);
      await expect(show).toHaveAttribute("aria-haspopup", "dialog");
      await show.press("Enter");
      await expect(page.locator("#detail-title")).toHaveValue(row.title);
      expect(app.requests("get_task").at(-1).id).toBe(row.id);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await app.restart();
      expect(await call("get_task", { id: row.id })).toMatchObject(expected);
    },
  );
}

for (const view of ["today", "important"]) {
  test(
    "取消 " + view + " 预填后先切换入口，下一笔再采用新默认值",
    async ({ app }) => {
      const { page } = app;
      const { title, plan, star } = await start(app, view);
      const date = view === "today";
      if (date) {
        expect(await plan.inputValue()).toBe(today);
        await plan.clear();
      } else {
        expect(await star.isChecked()).toBe(true);
        await star.uncheck();
      }
      await jump(page, date ? "important" : "today");
      await title.focus();
      await expect(star).not.toBeChecked();
      await expect(plan).toHaveValue("");
      await title.fill("按已清空选择");
      await title.press("Enter");
      await expect(title).toHaveValue("");
      await expect(title).toBeFocused();
      await expect(plan).toHaveValue(date ? "" : today);
      await expect(star).toBeChecked({ checked: date });
      await page.keyboard.insertText("按新入口");
      await page.keyboard.press("Enter");
      await expect(title).toHaveValue("");
      await app.restart();
      const tasks = (await app.call("snapshot")).tasks;
      expect(tasks).toHaveLength(2);
      expect(tasks.find((t) => t.title === "按已清空选择")).toMatchObject({
        planned_date: null,
        priority: "normal",
      });
      expect(tasks.find((t) => t.title === "按新入口")).toMatchObject({
        planned_date: date ? null : today,
        priority: date ? "important" : "normal",
      });
    },
  );
}

test("今天跨午夜仅空白跟随，用户输入后保留已见绝对日", async ({ app }) => {
  const { page } = app;
  const { title, plan } = await start(app, "today");
  for (const day of [4, 5]) {
    if (day === 5) await title.fill("午夜前的草稿");
    await page.clock.setFixedTime(new Date("2027-01-0" + day + "T04:00:00Z"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator(".eyeline")).toHaveText("2027年1月" + day + "日");
    expect(await plan.inputValue()).toBe("2027-01-04");
  }
  await jump(page, "important");
  await title.focus();
  await expect(plan).toHaveValue("2027-01-04");
  await title.press("Enter");
  await expect(title).toHaveValue("");
  await app.restart();
  expect((await app.call("snapshot")).tasks).toMatchObject([
    { planned_date: "2027-01-04", priority: "normal" },
  ]);
});

test("首次输入与跨日时钟回执交错时按输入前所见日期提交", async ({ app }) => {
  const { page } = app;
  const { title, plan } = await start(app, "today");
  await page.clock.setFixedTime(new Date("2027-01-04T04:00:00Z"));
  await refreshDuringInput(app, title, "desktop_clock");
  await page.keyboard.insertText("午夜交错");
  await expect(page.locator(".eyeline")).toHaveText("2027年1月4日");
  expect(await plan.inputValue()).toBe(today);
  await title.press("Enter");
  await expect(title).toHaveValue("");
  await app.restart();
  expect((await app.call("snapshot")).tasks).toMatchObject([
    { title: "午夜交错", planned_date: today },
  ]);
});

for (const field of ["标题", "备注", "未确认名称", "搜索"]) {
  test(
    "首次输入与切库回执交错时仅原库保留草稿，搜索不阻止新任务 · " + field,
    async ({ app }) => {
      const { page } = app;
      const backup = path.join(app.directory, "source.lcb");
      await app.call("backup", { path: backup });
      await app.restart(true);
      const form = quick(page),
        title = form.locator("#quick-title");
      await title.focus();
      let input = title;
      if (field === "备注") {
        input = form.getByLabel("备注");
        if (!(await input.isVisible())) await button(form, "更多").click();
      } else if (field !== "标题") {
        await button(form, "标签").click();
        if (field === "未确认名称") await button(form, "新增标签").click();
        input = form.getByLabel(field === "搜索" ? "搜索选项" : "新增标签");
      }
      await app.call("restore_backup", { path: backup });
      await refreshDuringInput(app, input);
      await page.keyboard.insertText("交错的首次输入");
      await expect(page.locator(".task-content")).toContainText("后台新增");
      const discard = button(form, "放弃旧草稿并新建");
      if (field === "搜索") expect(await discard.count()).toBe(0);
      else {
        expect(await discard.count()).toBe(1);
        if (field === "未确认名称")
          await expect(form).toContainText("交错的首次输入");
        else expect(await input.inputValue()).toBe("交错的首次输入");
        await expect(title).not.toBeEditable();
        await title.press("Enter");
        expect(app.requests("save_task")).toHaveLength(0);
        await discard.click();
      }
      await expect(title).toHaveValue("");
      await title.fill("新库新增");
      await title.press("Enter");
      await expect(title).toHaveValue("");
      expect(app.requests("save_task")).toHaveLength(1);
      await app.restart();
      const snapshot = await app.call("snapshot");
      expect(snapshot.tasks.map((t) => t.title).sort()).toEqual([
        "后台新增",
        "新库新增",
      ]);
      expect(snapshot.tags).toHaveLength(0);
    },
  );
}

test("切换时区未确认时开始录入今天，不自动写入任一时区的默认日期", async ({
  app,
}) => {
  const { page } = app;
  const { title, plan, q } = await start(app, "today");
  await jump(page, "settings");
  const hold = app.holdNextReply("desktop_clock", (i) => i.timezone === "UTC");
  try {
    await button(page, "显示时区").click();
    await page.getByLabel("搜索选项").fill("UTC");
    await page.getByRole("radio", { name: "UTC", exact: true }).click();
    await hold.received;
    await jump(page, "today");
    await title.fill("切换中");
    await expect(button(q, "保存")).toBeDisabled();
  } finally {
    hold.release();
  }
  await expect(page.locator(".eyeline")).toHaveText("2027年1月2日");
  await expect(plan).toHaveValue("");
  expect(app.requests("save_task")).toHaveLength(0);
  await q.getByRole("button", { name: /使用今天/ }).click();
  await expect(plan).toHaveValue("2027-01-02");
  await title.press("Enter");
  await expect(title).toHaveValue("");
  await app.restart();
  expect((await app.call("snapshot")).tasks).toMatchObject([
    { planned_date: "2027-01-02" },
  ]);
});

test("只按三次回车连续写入三项，长按不重复发令", async ({ app }) => {
  const { page } = app;
  const title = page.locator("#quick-title");
  await title.focus();
  const titles = ["甲一", "乙二", "丙三"];
  for (const word of titles) {
    await page.keyboard.insertText(word);
    await expect(title).toHaveValue(word);
    await page.keyboard.down("Enter");
    await expect(title).toHaveValue("");
    await expect(title).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
  }
  expect(app.requests("save_task").map((x) => x.task.title)).toEqual(titles);
  await app.restart();
  const tasks = (await app.call("snapshot")).tasks;
  expect(tasks.map((t) => t.title).sort()).toEqual([...titles].sort());
  expect(new Set(tasks.map((t) => t.id)).size).toBe(3);
});

test("新增等待期间移焦后不抢焦点，不把搜索输入当作新标题", async ({ app }) => {
  const { page } = app;
  const title = page.locator("#quick-title");
  const search = page.getByLabel("搜索任务", { exact: true });
  await title.fill("原本的标题");
  const hold = app.holdNextReply("save_task");
  try {
    await title.press("Enter");
    await hold.received;
    await expect(title).toBeDisabled();
    await search.click();
    await page.keyboard.insertText("留在搜索");
  } finally {
    hold.release();
  }
  await expect(title).toHaveValue("");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("留在搜索");
  await expect(page.locator(".task-row")).toHaveCount(0);
  await button(page, "查看任务").click();
  await expect(page.locator("#detail-title")).toHaveValue("原本的标题");
  expect(app.requests("save_task")).toHaveLength(1);
});

for (const [width, height, en] of [
  [1150, 780, false],
  [390, 660, false],
  [340, 360, true],
]) {
  test(
    "轻量新增 · " +
      width +
      "×" +
      height +
      " 标题和保存始终在首屏，空时间可识别",
    async ({ app }, info) => {
      const { page } = app;
      await app.call("create_tasks", {
        tasks: Array.from({ length: 9 }, (_, i) => ({ title: "任务" + i })),
      });
      if (en) await useEnglish(page);
      await page.reload();
      await page.setViewportSize({ width, height });
      const q = quick(page),
        title = q.locator("#quick-title"),
        save = q.locator(".primary");
      await title.fill("当前草稿");
      await expect(save).toBeVisible();
      await expect(page.locator(".task-row")).toHaveCount(9);
      await page.evaluate(() =>
        Promise.all(document.getAnimations().map((a) => a.finished)),
      );
      const metric = await page.evaluate(() => {
        const full = (el) => {
          const r = el.getBoundingClientRect();
          return (
            r.top >= 0 &&
            r.bottom <= innerHeight &&
            r.left >= 0 &&
            r.right <= innerWidth
          );
        };
        return {
          tasks: [...document.querySelectorAll(".task-row")].filter(full)
            .length,
          button: full(document.querySelector(".composer .primary")),
          title: full(document.querySelector("#quick-title")),
          overflow:
            document.querySelector("main").scrollWidth -
            document.querySelector("main").clientWidth,
        };
      });
      info.annotations.push({
        type: "quick-layout",
        description: JSON.stringify(metric),
      });
      console.log("quick-layout", width, height, metric);
      await page.screenshot({ path: info.outputPath("quick.png") });
      expect(metric).toMatchObject({ button: true, title: true, overflow: 0 });
      if (width > 1000) expect(metric.tasks).toBeGreaterThan(0);
      const plan = q.locator("[data-time-field=planned_date]");
      await expect(plan).toHaveAccessibleName(en ? "Planned date" : "计划日期");
      await expect(plan).toHaveAccessibleDescription(
        en ? "Not planned" : "未安排",
      );
      await expect(q.locator("#quick-due")).toHaveAccessibleDescription(
        en ? "Not set" : "未设置",
      );
      await button(q, en ? "More" : "更多").click();
      const alarm = q.locator("#quick-reminder");
      await expect(alarm).toHaveAccessibleDescription(
        en ? "No reminder" : "不提醒",
      );
      await expect(alarm).toHaveValue("");
      await plan.fill("2028-02-29");
      await q.locator("textarea").fill("保留备注");
      await button(q, en ? "More" : "更多").click();
      await expect(q.locator("textarea")).toBeHidden();
      await expect(q).toContainText(en ? "Notes added" : "有备注");
      await title.press("Enter");
      await expect(title).toHaveValue("");
      await app.restart();
      expect(
        (await app.call("snapshot")).tasks.find((t) => t.title === "当前草稿"),
      ).toMatchObject({
        planned_date: "2028-02-29",
        due: null,
        reminder: null,
        notes: "保留备注",
      });
    },
  );
}

test("从新增回执按 ID 重新进入，保留筛选外的活动任务，拒绝回收站并允许恢复", async ({
  app,
}) => {
  const { page, call } = app;
  const { title } = await start(app, "planned");
  const saved = app.observeReply("save_task");
  await title.fill("筛选之外");
  await title.press("Enter");
  const { id } = await saved;
  const show = button(page, "查看任务");
  await expect(show).toBeVisible();
  // Only the read that opens a session is bound to its originating view.
  // A later workspace notification can trigger a draft-preserving refresh.
  const open = async () => {
    const index = app.requests("get_task").length;
    await show.press("Enter");
    await expect
      .poll(() => app.requests("get_task")[index])
      .toMatchObject({
        id,
        expected_query: { view: "all" },
      });
  };
  await call("delete_task", { id });
  await open();
  await expect(page.getByRole("alert")).toContainText("任务已移出");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(app.requests("save_task")).toHaveLength(1);
  expect((await call("get_task", { id })).deleted).toBe(true);
  await call("restore_task", { id });
  await open();
  const detail = page.locator("#detail-title");
  await expect(detail).toHaveValue("筛选之外");
  await detail.fill("保留输入");
  await call("save_task", { task: { title: "另一项" } });
  const refresh = app.observeReply("get_task", (q) => q.id === id);
  await app.notify();
  expect(await refresh).toMatchObject({ id, title: "筛选之外" });
  expect(app.requests("get_task").at(-1)).not.toHaveProperty("expected_query");
  await expect(detail).toHaveValue("保留输入");
  await detail.fill("筛选之外");
  await page.keyboard.press("Escape");
  await expect(show).toBeFocused();
  expect(app.requests("save_task")).toHaveLength(1);
});

test("清单改名和任务移位不改写新增时的归属，查看打开原 ID 的最新详情", async ({
  app,
}) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "原位置" });
  const { title } = await start(app, "list/" + list.id);
  await title.fill("原来");
  const done = app.observeReply("save_task");
  await title.press("Enter");
  const { id } = await done;
  const receipt = page.locator(".created-result");
  await expect(receipt).toContainText("原位置");
  await call("update_task", { id, list_id: "inbox", title: "改名后" });
  await call("rename_list", { id: list.id, name: "新位置" });
  await app.notify();
  await expect(page.locator(".task-content")).toHaveCount(0);
  await expect(receipt).toContainText("原位置");
  await button(receipt, "查看任务").click();
  await expect(page.locator("#detail-title")).toHaveValue("改名后");
  await expect(button(page.getByRole("dialog"), "所属清单")).toContainText(
    "收集箱",
  );
});
