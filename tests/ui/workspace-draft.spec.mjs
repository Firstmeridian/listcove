import { test, expect, jump, quick, newTask } from "./fixture.mjs";
import path from "node:path";
const button = (root, name) => root.getByRole("button", { name, exact: true });

async function prepare(app) {
  const file = path.join(app.directory, "source.lcb");
  await app.call("save_task", { task: { title: "恢复的任务" } });
  await app.call("backup", { path: file });
  await app.restart(true);
  const entry = quick(app.page).getByLabel("添加待办");
  await entry.fill("另一个工作区的草稿");
  app.files.open = file;
  return { entry, file };
}

test("取消和失败保留快速草稿，切换后旧草稿只供复制", async ({ app }) => {
  const { page } = app;
  const { entry } = await prepare(app);
  for (const mode of ["cancel", "fail", "accept"]) {
    await jump(page, "data");
    if (mode === "accept") {
      // A transport failure cannot establish that the write never arrived.
      // Leaving Data must preserve both the draft and the pending check.
      await expect(button(page, "选择备份…")).toBeDisabled();
      await expect(page.getByRole("alert")).toContainText("工作区尚未使用");
      expect(app.requests("restore_backup")).toHaveLength(1);
      await button(page, "已核对当前工作区").click();
    }
    await button(page, "选择备份…").click();
    const restore = button(page, "恢复到本机");
    await expect(page.getByText(/快速新增中有未保存的草稿/)).toBeVisible();
    if (mode === "cancel") await button(page.locator("main"), "取消").click();
    else {
      if (mode === "fail") app.failNextRead("restore_backup");
      await restore.click();
      if (mode === "fail") await expect(page.getByRole("alert")).toBeVisible();
      else await expect(page.getByText(/恢复完成/)).toBeVisible();
    }
    await jump(page, "all");
    await expect(entry).toHaveValue("另一个工作区的草稿");
    if (mode !== "accept") await expect(entry).toBeEditable();
  }
  expect(app.requests("restore_backup")).toHaveLength(2);
  await expect(entry).not.toBeEditable();
  await entry.press("Enter");
  expect(app.requests("save_task")).toHaveLength(0);
  await button(page, "放弃旧草稿并新建").click();
  await expect(entry).toHaveValue("");
  await newTask(page, "新的输入");
  await app.restart();
  expect((await app.call("snapshot")).tasks.map((t) => t.title).sort()).toEqual(
    ["恢复的任务", "新的输入"].sort(),
  );
});
test("另一窗口恢复了备份，原窗口未送达的快速新增不能写入新工作区", async ({
  app,
}) => {
  const { entry, file } = await prepare(app);
  const hold = app.holdNextRequest("save_task");
  try {
    await entry.press("Enter");
    await hold.received;
    await app.call("restore_backup", { path: file });
  } finally {
    hold.release();
  }
  await expect(entry).not.toBeEditable();
  await expect(entry).toHaveValue("另一个工作区的草稿");
  await expect(app.page.locator(".task-content")).toHaveText(/恢复的任务/);
  await app.restart();
  expect((await app.call("snapshot")).tasks.map((t) => t.title)).toEqual([
    "恢复的任务",
  ]);
});

test("半填的快速新增日期在收起再展开后仍须完成，不能静默改为无日期", async ({
  app,
}) => {
  const { page } = app;
  const form = quick(page),
    title = form.getByLabel("添加待办");
  await title.fill("保留日期");
  const date = form.getByLabel("计划日期");
  await date.focus();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Tab");
  expect(await date.evaluate((el) => el.validity.badInput)).toBe(true);
  await jump(page, "data");
  await jump(page, "all");
  await title.focus();
  await expect(date).toBeVisible();
  expect(await date.evaluate((el) => el.validity.badInput)).toBe(true);
  await title.press("Enter");
  await expect(date).toBeFocused();
  expect(app.requests("save_task")).toHaveLength(0);
  await date.fill("2030-04-26");
  await button(form, "保存").click();
  await expect(page.locator(".task-content")).toContainText("保留日期");
  await app.restart();
  expect((await app.call("snapshot")).tasks).toMatchObject([
    { planned_date: "2030-04-26" },
  ]);
});

test("恢复等待期间新输入的标题与备注不会被悄悄清空或转存", async ({ app }) => {
  const { page } = app,
    { entry } = await prepare(app);
  await entry.clear();
  await jump(page, "data");
  await button(page, "选择备份…").click();
  const hold = app.holdNextRequest("restore_backup");
  try {
    await button(page, "恢复到本机").click();
    await hold.received;
    await jump(page, "all");
    await entry.fill("等待期间的新草稿");
    await quick(page)
      .getByRole("button", { name: "更多", exact: true })
      .click();
    await quick(page).locator("textarea").fill("尚未提交的备注");
  } finally {
    hold.release();
  }
  await expect(page.locator(".task-content")).toContainText("恢复的任务");
  await expect(entry).toHaveValue("等待期间的新草稿");
  await expect(entry).not.toBeEditable();
  const notes = quick(page).locator("textarea");
  await expect(notes).toHaveValue("尚未提交的备注");
  await expect(notes).not.toBeEditable();
  await entry.press("Enter");
  await app.restart();
  expect((await app.call("snapshot")).tasks.map((t) => t.title)).toEqual([
    "恢复的任务",
  ]);
});
for (const reset of [false, true]) {
  test(
    "仅半填计划日期时保持最初清单，清空后重新跟随导航 " +
      (reset ? "清空" : "保留"),
    async ({ app }) => {
      const { page, call } = app;
      const list = await call("create_list", { name: "资料" });
      await page.reload();
      await jump(page, "list/" + list.id);
      const form = quick(page),
        title = form.getByLabel("添加待办");
      await title.focus();
      const date = form.getByLabel("计划日期");
      await date.focus();
      await page.keyboard.press("ArrowUp");
      await page.keyboard.press("Tab");
      expect(await date.evaluate((el) => el.validity.badInput)).toBe(true);
      if (reset) {
        await date.fill("2030-04-26");
        await date.clear();
      }
      await jump(page, "list/inbox");
      await title.focus();
      await expect(button(form, "所属清单")).toHaveText(
        reset ? "收集箱" : "资料",
      );
      await date.fill("2030-04-26");
      await title.fill("新任务");
      const read = app.observeReply("save_task");
      await title.press("Enter");
      const row = await read;
      expect(row.list_id).toBe(reset ? "inbox" : list.id);
    },
  );
}
test("旧窗口签发客户端的请求不能在已恢复的工作区生效", async ({ app }) => {
  const { page } = app,
    { file } = await prepare(app);
  await jump(page, "ai");
  await page.getByLabel("客户端名称").fill("旧工作区");
  const hold = app.holdNextRequest("ai_create");
  try {
    await button(page, "添加只读客户端").click();
    await hold.received;
    await app.call("restore_backup", { path: file });
  } finally {
    hold.release();
  }
  await hold.delivered.catch(() => {});
  await app.restart();
  expect((await app.call("ai_state")).clients).toEqual([]);
});

test("另一窗口恢复时日历新增只供复制，明确关闭后可在新工作区添加", async ({
  app,
}) => {
  const { page, call } = app,
    { file, entry } = await prepare(app);
  await entry.clear();
  await jump(page, "calendar");
  const add = button(page, "添加任务");
  await add.click();
  const dialog = page.getByRole("dialog");
  const title = dialog.getByLabel("任务标题"),
    notes = dialog.getByRole("textbox", { name: "备注", exact: true });
  await title.fill("日历未保存");
  await notes.fill("保留输入");
  await call("restore_backup", { path: file });
  await app.notify();
  await expect(dialog.getByText(/上一工作区的草稿/)).toBeVisible();
  await expect(title).not.toBeEditable();
  await expect(title).toHaveValue("日历未保存");
  await expect(notes).toHaveValue("保留输入");
  await expect(notes).not.toBeEditable();
  await title.press("Enter");
  await expect(button(dialog, "保存")).toHaveCount(0);
  expect(app.requests("save_task")).toHaveLength(0);
  await button(dialog, "放弃旧草稿并关闭").click();
  await add.click();
  await title.fill("新工作区日程");
  const reply = app.observeReply("save_task");
  await button(dialog, "保存").click();
  await reply;
  await app.restart();
  expect((await call("snapshot")).tasks.map((t) => t.title).sort()).toEqual(
    ["恢复的任务", "新工作区日程"].sort(),
  );
});
