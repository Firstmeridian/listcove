import { reviewedList, test, expect } from "./fixture.mjs";

async function open(app, list) {
  const { page, call } = app;
  const task = await call("save_task", {
    task: { title: "编辑会话", list_id: list?.id ?? "inbox" },
  });
  await page.reload();
  const same = (input) => input.id === task.id;
  const read = app.observeReply("get_task", same);
  await page.locator(".task-content").filter({ hasText: task.title }).click();
  expect((await read).version).toBe(task.version);
  const dialog = page.getByRole("dialog");
  await dialog.locator("summary").filter({ hasText: "任务步骤" }).click();
  return {
    task,
    same,
    dialog,
    step: dialog.getByLabel("步骤名称"),
    button: (name) => dialog.getByRole("button", { name, exact: true }),
  };
}

test("出现放弃提示后直接继续输入，首个字符和草稿均保留", async ({ app }) => {
  const { task, dialog, button, step } = await open(app);
  await step.fill("草稿");
  for (const [input, value] of [
    [step, "改下这一步"],
    [dialog.getByLabel("备注"), "新备注"],
    [dialog.getByLabel("任务标题"), "新标题"],
  ]) {
    await button("关闭").click();
    await expect(button("放弃草稿并关闭")).toBeVisible();
    await input.fill(value);
    await expect(input).toHaveValue(value);
    await expect(button("放弃草稿并关闭")).toHaveCount(0);
  }
  await expect(step).toHaveValue("改下这一步");
  await button("保存").click();
  await expect(dialog).toContainText("任务已保存");
  await button("添加").click();
  await expect(step).toHaveValue("");
  await app.restart();
  expect(await app.call("get_task", { id: task.id })).toMatchObject({
    title: "新标题",
    notes: "新备注",
    steps: [{ title: "改下这一步" }],
  });
});

test("打开后删除原清单，主动重选并保存可立即提交独立草稿", async ({ app }) => {
  const a = await app.call("create_list", { name: "将被删除" });
  const b = await app.call("create_list", { name: "新归属" });
  const { task, same, dialog, button, step } = await open(app, a);
  await step.fill("重选后添加");
  await app.call("delete_list", { id: a.id });
  const first = app.observeReply("get_task", same);
  await app.notify();
  expect((await first).unassigned).toBe(true);
  await expect(button("确认当前任务")).toBeVisible();
  await button("所属清单").click();
  await dialog.getByRole("radio", { name: b.name }).click();
  const reread = app.holdNextReply("get_task", same);
  try {
    await button("保存").click();
    const updated = await reread.received;
    expect(updated.list_id).toBe(b.id);
    expect(updated.unassigned).toBeUndefined();
    await expect(button("确认当前任务")).toHaveCount(0);
    await expect(dialog.getByText("未归属清单", { exact: true })).toHaveCount(
      0,
    );
    await expect(step).toHaveValue("重选后添加");
    await expect(button("添加")).toBeEnabled();
    await button("添加").click();
    await expect(step).toHaveValue("");
    expect(app.requests("add_step")).toEqual([
      {
        id: task.id,
        title: "重选后添加",
        expected_version: updated.version,
        ...(await app.owner()),
        ...reviewedList(b, true),
        expected_list_version: b.version,
      },
    ]);
  } finally {
    reread.release();
  }
  await app.restart();
  expect(await app.call("get_task", { id: task.id })).toMatchObject({
    list_id: b.id,
    steps: [{ title: "重选后添加" }],
  });
});

test("输入、连续步骤、无关修改和成组通知只触发对应的读取", async ({ app }) => {
  const { same, task, dialog, step, button } = await open(app);
  const counts = () =>
    ["workspace_meta", "get_task", "history"].map(
      (op) => app.requests(op).length,
    );
  const initial = app.observeReply("history", same);
  await dialog.getByText("历史与字段恢复", { exact: true }).click();
  expect((await initial).task_version).toBe(task.version);
  const start = counts();
  const delta = () => counts().map((x, i) => x - start[i]);
  await dialog.getByLabel("备注").pressSequentially("twenty letters here!");
  await step.pressSequentially("first step");
  expect(delta()).toEqual([0, 0, 0]);
  for (let i = 1; i <= 3; i++) {
    if (i !== 1) await step.fill("step " + i);
    const history = app.observeReply("history", same);
    const detail = app.observeReply("get_task", same);
    await button("添加").click();
    const row = await detail;
    expect(row.steps).toHaveLength(i);
    expect((await history).task_version).toBe(row.version);
    expect(delta()).toEqual([i, i, i]);
  }
  const unrelated = await app.call("save_task", {
    task: { title: "无关任务" },
  });
  const latest = await app.call("get_task", { id: task.id });
  const read = app.observeReply("get_task", same);
  await app.notify(app.page, 12);
  expect(await read).toMatchObject(latest);
  expect(delta()).toEqual([4, 4, 3]);
  const meta = app.observeReply("workspace_meta");
  await app.notify(app.page, 12);
  expect((await meta).revision).toBe(
    (await app.call("workspace_meta")).revision,
  );
  expect(delta()).toEqual([5, 4, 3]);
  const target = await app.call("update_task", {
    id: task.id,
    notes: unrelated.title,
  });
  const refreshed = app.observeReply("get_task", same);
  const activity = app.observeReply("history", same);
  await app.notify(app.page, 12);
  expect((await refreshed).version).toBe(target.version);
  expect((await activity).task_version).toBe(target.version);
  expect(delta()).toEqual([6, 5, 4]);
  await expect(button("确认当前任务")).toHaveCount(0);
  await expect(dialog.getByLabel("备注")).toHaveValue("twenty letters here!");
  expect(app.requests("save_task")).toHaveLength(0);
});
