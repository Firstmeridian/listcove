import { test, expect } from "./fixture.mjs";
import { writeFile } from "node:fs/promises";
import path from "node:path";

async function openConflict(app, removed) {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "交付" } });
  const {
    steps: [{ id: step_id }],
  } = await call("add_step", { id, title: "核对清单" });
  // Use an extra independent edit to arrange both visible winners.
  const notes = { id, notes: "保留备注" };
  await call("test_prepare_peer", [
    ...(removed ? [] : [{ op: "update_task", input: notes }]),
    { op: "set_step", input: { id, step_id, completed: true } },
  ]);
  if (removed) await call("update_task", notes);
  await call("remove_step", { id, step_id });
  await call("test_merge_peer");
  await app.restart();
  const current = await call("get_task", { id });
  expect(current.steps).toHaveLength(removed ? 0 : 1);
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  await dialog.locator("summary").filter({ hasText: "有冲突待处理" }).click();
  const conflict = dialog.locator(".conflict").filter({ hasText: "步骤冲突" });
  await expect(conflict).toContainText("核对清单 · 已完成");
  await expect(conflict).toContainText("已移除");
  return { id, step_id, dialog, conflict };
}

test("步骤删除暂时胜出时可保留原步骤，同一窗口的备注草稿仍能保存", async ({
  app,
}) => {
  const { id, step_id, dialog, conflict } = await openConflict(app, true);
  await dialog.getByLabel("备注").fill("后改备注");
  const pending = app.holdNextReply("get_task");
  try {
    await conflict.getByRole("button", { name: "保留此版本" }).click();
    await pending.received;
    await expect(conflict).toHaveCount(0);
    await expect(
      dialog.getByRole("checkbox", { name: "核对清单" }),
    ).toBeChecked();
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  } finally {
    pending.release();
  }
  await app.restart();
  const task = await app.call("get_task", { id });
  expect(task).toMatchObject({
    notes: "后改备注",
    steps: [{ id: step_id, title: "核对清单", completed: true }],
  });
  expect(task.conflicts).toEqual({});
});

test("步骤完成暂时胜出时可确认移除，过期选择不会覆盖后续编辑", async ({
  app,
}) => {
  const { id, step_id, dialog, conflict } = await openConflict(app, false);
  const remove = conflict.getByRole("button", { name: "确认移除" });
  const next = await app.call("add_step", { id, title: "另一窗口" });
  await remove.click();
  await expect(dialog.getByRole("alert")).toContainText("步骤未保存");
  const current = await app.call("get_task", { id });
  expect(current.version).toBe(next.version);
  expect(current.conflicts["step." + step_id]).toHaveLength(2);
  await expect(
    dialog.getByRole("checkbox", { name: "另一窗口" }),
  ).toBeVisible();
  await remove.click();
  await expect(conflict).toHaveCount(0);
  await app.restart();
  const task = await app.call("get_task", { id });
  expect(task.notes).toBe("保留备注");
  expect(task.steps).toEqual(next.steps.filter((step) => step.id !== step_id));
  expect(task.conflicts).toEqual({});
});

test("附件刚保存且详情回读未返回时仍可连续添加和勾选步骤", async ({ app }) => {
  const { page, call, files, directory } = app;
  const { id } = await call("save_task", { task: { title: "交付" } });
  files.open = path.join(directory, "proof.txt");
  await writeFile(files.open, "check");
  await page.reload();
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  for (const label of ["任务步骤", "附件"])
    await dialog.locator("summary").filter({ hasText: label }).click();
  const pending = app.holdNextReply("get_task");
  try {
    await dialog.getByRole("button", { name: "选择文件…" }).click();
    await pending.received;
    for (const title of ["打包", "签收"]) {
      await dialog.getByLabel("步骤名称").fill(title);
      await dialog.getByRole("button", { name: "添加", exact: true }).click();
      const checkbox = dialog.getByRole("checkbox", { name: title });
      await checkbox.click();
      await expect(checkbox).toBeChecked();
    }
    await expect(dialog.getByText("proof.txt", { exact: false })).toBeVisible();
  } finally {
    pending.release();
  }
  await app.restart();
  const task = await call("get_task", { id });
  expect(task.steps.map((step) => step.title).sort()).toEqual(["打包", "签收"]);
  expect(task.steps.every((step) => step.completed)).toBe(true);
  expect(task.attachments).toMatchObject([{ name: "proof.txt" }]);
});
test("任务移动前后添加附件与步骤需要核对最新归属，保留独立草稿", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  const list = await call("create_list", { name: "新归属" });
  const { id } = await call("save_task", { task: { title: "原来的标题" } });
  files.open = path.join(directory, "归属.txt");
  await writeFile(files.open, "check");
  await page.reload();
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog"),
    btn = (name) => d.getByRole("button", { name, exact: true });
  for (const label of ["任务步骤", "附件"])
    await d.locator("summary").filter({ hasText: label }).click();
  const step = d.getByLabel("步骤名称");
  await step.fill("保留草稿");
  const p = await app.openWindow(),
    other = p.getByRole("dialog");
  await p.locator(".task-content").click();
  await other.locator("#detail-title").fill("另一窗口的标题");
  await other.getByRole("button", { name: "所属清单" }).click();
  await other.getByRole("radio", { name: "新归属" }).click();
  await other.getByRole("button", { name: "保存", exact: true }).click();
  await expect(other).toHaveCount(0);
  const choose = btn("选择文件…"),
    add = btn("添加"),
    review = btn("确认当前任务");
  await choose.click();
  await expect(d.getByRole("alert")).toContainText("附件操作未执行");
  await expect(choose).toBeDisabled();
  await expect(add).toBeDisabled();
  await expect(d.getByLabel("任务标题")).toHaveValue("原来的标题");
  await expect(btn("所属清单")).toHaveText("收集箱");
  await expect(
    d.getByRole("status").filter({ hasText: "另一窗口的标题" }),
  ).toContainText("新归属");
  expect((await call("get_task", { id })).attachments).toHaveLength(0);
  await review.click();
  await expect(choose).toBeEnabled();
  await call("update_task", { id, title: "再次更名" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(review).toBeVisible();
  await expect(choose).toBeDisabled();
  await expect(step).toHaveValue("保留草稿");
  await review.click();
  await choose.click();
  await expect(d).toContainText("归属.txt");
  await add.click();
  await expect(d.getByRole("checkbox", { name: "保留草稿" })).toBeVisible();
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject({
    title: "再次更名",
    list_id: list.id,
    steps: [{ title: "保留草稿" }],
    attachments: [{ name: "归属.txt" }],
  });
});
test("只修改备注无需重新确认，文件选择期间再次移动仍须拒绝旧写入", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  const { id } = await call("save_task", { task: { title: "同一任务" } });
  const list = await call("create_list", { name: "外部新清单" });
  files.open = path.join(directory, "proof.txt");
  await writeFile(files.open, "keep");
  await page.reload();
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog"),
    choose = d.getByRole("button", { name: "选择文件…" });
  await d.locator("summary").filter({ hasText: "附件" }).click();
  await call("update_task", { id, notes: "已改备注" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await d.getByText("重复任务", { exact: true }).click();
  await expect(d).toContainText("核对标题、清单");
  await expect(choose).toBeEnabled();
  await page.exposeFunction("moveDuringPicker", () =>
    call("update_task", { id, list_id: list.id }),
  );
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "plugin:dialog|open") await window.moveDuringPicker();
      return invoke(cmd, args);
    };
  });
  await choose.click();
  await expect(d.getByRole("alert")).toContainText("附件操作未执行");
  await expect(choose).toBeDisabled();
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject({
    title: "同一任务",
    notes: "已改备注",
    list_id: list.id,
    attachments: [],
  });
});

test("文件选择期间删除清单不会写入未核对的任务，核对未归属后可以添加", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  const a = await call("create_list", { name: "原清单" });
  const { id } = await call("save_task", {
    task: { title: "归属待核对", list_id: a.id },
  });
  files.open = path.join(directory, "check.txt");
  await writeFile(files.open, "keep");
  await page.reload();
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog"),
    choose = d.getByRole("button", { name: "选择文件…" });
  await d.locator("summary").filter({ hasText: "附件" }).click();
  await page.exposeFunction("deleteDuringPicker", () =>
    call("delete_list", { id: a.id }),
  );
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "plugin:dialog|open") {
        window.__TAURI_INTERNALS__.invoke = invoke;
        await window.deleteDuringPicker();
      }
      return invoke(cmd, args);
    };
  });
  await choose.click();
  await expect(d.getByRole("alert")).toContainText("附件操作未执行");
  await expect(choose).toBeDisabled();
  await expect(
    d.getByRole("status").filter({ hasText: "当前任务" }),
  ).toContainText("未归属清单");
  expect((await call("get_task", { id })).attachments).toHaveLength(0);
  await d.getByRole("button", { name: "确认当前任务" }).click();
  await choose.click();
  await expect(d).toContainText("check.txt");
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject({
    list_id: a.id,
    attachments: [{ name: "check.txt" }],
  });
});
