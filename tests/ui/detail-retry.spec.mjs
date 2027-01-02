import { join } from "node:path";
import { test, expect, draftCategory, jump, quick } from "./fixture.mjs";

const stepTitle = "保留这份步骤草稿";
const button = (root, name) => root.getByRole("button", { name, exact: true });

async function edit(app, page, task) {
  const same = (input) => input.id === task.id;
  const read = app.observeReply("get_task", same, page);
  await page.locator(".task-content").filter({ hasText: task.title }).click();
  const dialog = page.getByRole("dialog");
  const notes = dialog.getByLabel("备注");
  expect(await read).toMatchObject({
    id: task.id,
    version: task.version,
    notes: task.notes,
  });
  await expect(notes).toHaveValue(task.notes);
  return { dialog, notes, save: button(dialog, "保存"), same };
}
async function start(app, keepDraft = true) {
  const task = await app.call("save_task", {
    task: { title: "回执核对", notes: "A" },
  });
  await app.page.reload();
  const view = await edit(app, app.page, task);
  const step = view.dialog.getByLabel("步骤名称");
  if (keepDraft) {
    await view.dialog
      .locator("summary")
      .filter({ hasText: "任务步骤" })
      .click();
    await step.fill(stepTitle);
  }
  await view.notes.fill("B");
  return { ...view, task, step };
}

async function facts(app, id) {
  const task = await app.call("get_task", { id });
  const history = await app.call("history", { id });
  const { revision } = await app.call("workspace_meta");
  return { task, history, revision };
}
async function loseReply(app, view) {
  const original = app.dropNextReply("save_task", view.same);
  const read = app.observeReply("get_task", view.same);
  await view.save.click();
  const result = await original;
  expect(result).toMatchObject({ id: view.task.id, notes: "B" });
  expect(result.version).not.toBe(view.task.version);
  await app.notify();
  expect((await read).version).toBe(result.version);
  await expect(view.dialog.getByRole("alert")).toBeVisible();
  return result;
}

async function anotherWindow(app, view, previous, notes) {
  const other = await app.openWindow();
  const form = await edit(app, other, previous);
  const save = app.observeReply("save_task", view.same, other);
  const read = app.observeReply("get_task", view.same);
  await form.notes.fill(notes);
  await form.save.click();
  const result = await save;
  expect(result).toMatchObject({ id: previous.id, notes });
  expect(app.requests("save_task", other)).toMatchObject([
    { expected_version: previous.version },
  ]);
  await app.notify(app.page, 12);
  expect(await read).toMatchObject({
    id: result.id,
    version: result.version,
    notes,
  });
  await other.close();
  return result;
}

function originalRequest(app, task) {
  const requests = app.requests("save_task");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    id: task.id,
    expected_version: task.version,
    task: { notes: "B" },
    idempotency_key: expect.stringMatching(/.+/),
  });
  return requests[0];
}

async function showName(dialog, list) {
  const create = list ? "新建清单" : "新增标签";
  await button(dialog, list ? "所属清单" : "标签").click();
  await button(dialog, create).click();
  return dialog.getByRole("textbox", { name: create, exact: true });
}

for (const list of [false, true]) {
  test(`保存回执丢失后重试仍保留后来输入的未确认名称 · ${list ? "新建清单" : "新增标签"}`, async ({
    app,
  }) => {
    const view = await start(app, false);
    const { task, same, dialog, save, notes } = view;
    const committed = await loseReply(app, view);
    const first = originalRequest(app, task);
    const before = await facts(app, task.id);
    expect(before.history.events).toHaveLength(2);
    const name = "稍后再确认";
    await (await showName(dialog, list)).fill(name);
    await notes.click();
    await expect(await showName(dialog, list)).toHaveValue(name);
    await notes.click();
    const replay = app.observeReply("save_task", same);
    await button(dialog, "重试上次保存").click();
    expect(await replay).toEqual(committed);
    expect(app.requests("save_task")).toEqual([first, first]);
    expect(await facts(app, task.id)).toEqual(before);
    const kind = list ? "lists" : "tags";
    const created = async () =>
      (await app.call("snapshot"))[kind].filter((row) => row.name === name);
    expect(await created()).toHaveLength(0);
    await expect(dialog).toBeVisible();
    const field = await showName(dialog, list);
    await expect(field).toHaveValue(name);
    await field.press("Enter");
    expect(await created()).toHaveLength(0);
    const next = app.observeReply("save_task", same);
    await save.click();
    const saved = await next;
    await expect(dialog).toHaveCount(0);
    const requests = app.requests("save_task");
    expect(requests).toHaveLength(3);
    expect(requests[2].expected_version).toBe(committed.version);
    expect(requests[2].idempotency_key).not.toBe(first.idempotency_key);
    expect(requests[2].task).not.toHaveProperty("notes");
    await app.restart();
    expect((await created()).map((row) => row.id)).toEqual([
      list ? saved.list_id : saved.tag_ids[0],
    ]);
    const after = await facts(app, task.id);
    expect(after.history.events).toHaveLength(3);
    expect(after.task).toMatchObject({
      id: task.id,
      notes: "B",
      version: saved.version,
    });
  });
}

test("首笔未送达，普通保存和回车不能替新输入重放，重试后可明确放弃两种名称", async ({
  app,
}) => {
  const { task, dialog, same, save, notes } = await start(app, false);
  app.failNextRead("save_task");
  await save.click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("保存结果未确认");
  const first = originalRequest(app, task);
  for (const list of [false, true]) {
    await (await showName(dialog, list)).fill(list ? "清单候选" : "标签候选");
    await notes.click();
  }
  await save.click();
  expect(app.requests("save_task")).toEqual([first]);
  await expect(alert).toContainText("输入已改变");
  await dialog.getByLabel("任务标题").press("Enter");
  await notes.press("Control+Enter");
  expect(app.requests("save_task")).toEqual([first]);
  const before = await facts(app, task.id);
  expect(before.task.version).toBe(task.version);
  expect(before.history.events).toHaveLength(1);
  const replay = app.observeReply("save_task", same);
  await button(dialog, "重试上次保存").click();
  expect(await replay).toMatchObject({ id: task.id, notes: "B" });
  expect(app.requests("save_task")).toEqual([first, first]);
  for (const list of [false, true]) {
    await expect(await showName(dialog, list)).toHaveValue(
      list ? "清单候选" : "标签候选",
    );
    await notes.click();
  }
  await button(dialog, "取消").click();
  await expect(dialog).toContainText("清单名和标签名尚未确认");
  await button(dialog, "放弃草稿并关闭").click();
  await expect(dialog).toHaveCount(0);
  await app.restart();
  const snapshot = await app.call("snapshot");
  expect(snapshot.lists).toHaveLength(1);
  expect(snapshot.tags).toEqual([]);
  expect(snapshot.tasks).toMatchObject([{ id: task.id, notes: "B" }]);
  expect((await app.call("history", { id: task.id })).events).toHaveLength(2);
});

for (const moved of [false, true]) {
  test(`重试时保留分类名并采用新读回，另一窗口${moved ? "改标题后禁止覆盖目标" : "改备注后可另存分类"}`, async ({
    app,
  }) => {
    const view = await start(app, false);
    const { task, dialog, same, save, notes } = view;
    const committed = await loseReply(app, view);
    const name = "后续标签";
    await (await showName(dialog, false)).fill(name);
    await notes.click();
    const first = originalRequest(app, task);
    const replay = app.holdNextReply("save_task", same);
    let latest;
    try {
      await button(dialog, "重试上次保存").click();
      expect(await replay.received).toEqual(committed);
      latest = await anotherWindow(app, view, committed, "其他窗口");
      if (moved) {
        latest = await app.call("update_task", {
          id: task.id,
          title: "新目标",
        });
        const read = app.observeReply("get_task", same);
        await app.notify();
        expect((await read).version).toBe(latest.version);
      }
    } finally {
      replay.release();
    }
    await replay.delivered;
    await expect(notes).toHaveValue("其他窗口");
    const field = await showName(dialog, false);
    await expect(field).toHaveValue(name);
    expect(app.requests("save_task")).toEqual([first, first]);
    await field.press("Enter");
    if (moved) {
      await expect(save).toBeDisabled();
      await expect(dialog.getByRole("alert")).toContainText("重新打开");
      await notes.press("Control+Enter");
      expect(app.requests("save_task")).toHaveLength(2);
    } else {
      const saved = app.observeReply("save_task", same);
      await save.click();
      await saved;
      expect(app.requests("save_task")[2]).toMatchObject({
        expected_version: latest.version,
        new_tags: [{ name }],
      });
      expect(app.requests("save_task")[2].task).not.toHaveProperty("notes");
    }
    await app.restart();
    const { tasks, tags } = await app.call("snapshot");
    expect(tags.map((tag) => tag.name)).toEqual(moved ? [] : [name]);
    expect(tasks).toMatchObject([
      {
        id: task.id,
        title: latest.title,
        notes: latest.notes,
        tag_ids: tags.map((tag) => tag.id),
      },
    ]);
    expect((await app.call("history", { id: task.id })).events).toHaveLength(4);
  });
}

for (const calendar of [false, true]) {
  test(`${calendar ? "日历新增" : "快速新增"}的回执丢失后保持输入锁定，原样重放结束且不创建未确认分类`, async ({
    app,
  }) => {
    const { page } = app;
    if (calendar) {
      await jump(page, "calendar");
      await button(page, "添加任务").click();
    }
    const root = calendar ? page.getByRole("dialog") : quick(page);
    const title = root.getByLabel(calendar ? "任务标题" : "添加待办");
    await title.fill("一次新增");
    await (await showName(root, false)).fill("没有确认");
    await title.click();
    const drop = app.dropNextReply("save_task");
    await title.press("Enter");
    const task = await drop;
    const first = app.requests("save_task")[0];
    expect(first.new_tags).toEqual([]);
    const retry = button(root, "重试上次保存");
    await expect(retry).toBeEnabled();
    await expect(title).toBeDisabled();
    await expect(button(root, "标签")).toBeDisabled();
    const saved = app.observeReply("save_task");
    await retry.click();
    expect(await saved).toEqual(task);
    if (calendar) await expect(root).toHaveCount(0);
    else await expect(title).toHaveValue("");
    expect(app.requests("save_task")).toEqual([first, first]);
    await app.restart();
    const { tasks, tags } = await app.call("snapshot");
    expect(tasks).toMatchObject([{ id: task.id, version: task.version }]);
    expect(tags).toHaveLength(0);
    expect((await app.call("history", { id: task.id })).events).toHaveLength(1);
  });
}

test("快速新增未送达，重试在恢复备份后才抵达，旧工作区的内容只供复制", async ({
  app,
}) => {
  const { page, call } = app;
  const path = join(app.directory, "source.lcb");
  const source = await call("save_task", { task: { title: "来自备份" } });
  await call("backup", { path });
  await app.restart(true);
  const old = await call("workspace_meta");
  const form = quick(page);
  const title = form.getByLabel("添加待办");
  await title.fill("旧工作区的草稿");
  await (await showName(form, true)).fill("未确认清单名");
  await title.click();
  app.failNextRead("save_task");
  await title.press("Enter");
  const retry = button(form, "重试上次保存");
  await expect(retry).toBeEnabled();
  const first = app.requests("save_task")[0];
  expect(first.expected_workspace_id).toBe(old.workspace_id);
  const gate = app.holdNextRequest("save_task");
  try {
    await retry.click();
    expect(await gate.received).toEqual(first);
    expect((await call("restore_backup", { path })).workspace_id).not.toBe(
      old.workspace_id,
    );
  } finally {
    gate.release();
  }
  await expect(gate.delivered).rejects.toThrow("workspace_changed");
  await expect(title).not.toBeEditable();
  await expect(title).toHaveValue("旧工作区的草稿");
  await expect(form).toContainText("未确认清单名");
  await expect(retry).toHaveCount(0);
  await title.press("Enter");
  expect(app.requests("save_task")).toEqual([first, first]);
  await app.restart();
  const { tasks, lists } = await call("snapshot");
  expect(tasks).toMatchObject([{ id: source.id, title: source.title }]);
  expect(lists).toHaveLength(1);
});

test("旧保存重试不能提交后来填写的步骤或规则，确认后可分别保存", async ({
  app,
}) => {
  const view = await start(app, false);
  const { task, dialog, step, same } = view;
  const committed = await loseReply(app, view);
  const first = originalRequest(app, task);
  await dialog.locator("summary").filter({ hasText: "任务步骤" }).click();
  await step.fill(stepTitle);
  await view.save.click();
  expect(app.requests("save_task")).toEqual([first]);
  await expect(dialog.getByRole("alert")).toContainText("输入已改变");
  await dialog.getByText("重复任务", { exact: true }).click();
  const interval = dialog.getByRole("spinbutton");
  await interval.fill("3");
  const replay = app.observeReply("save_task", same);
  await button(dialog, "重试上次保存").click();
  expect(await replay).toEqual(committed);
  expect(app.requests("save_task")).toEqual([first, first]);
  await expect(interval).toHaveValue("3");
  await expect(step).toHaveValue(stepTitle);
  expect(app.requests("add_step")).toEqual([]);
  expect(app.requests("set_recurrence")).toEqual([]);
  expect((await facts(app, task.id)).history.events).toHaveLength(2);
  for (const [op, label] of [
    ["add_step", "添加"],
    ["set_recurrence", "保存重复规则"],
  ]) {
    const saved = app.observeReply(op, same);
    await button(dialog, label).click();
    await saved;
    expect(app.requests(op)).toHaveLength(1);
  }
  await app.restart();
  const after = await facts(app, task.id);
  expect(after.task).toMatchObject({
    notes: "B",
    steps: [{ title: stepTitle }],
    recurrence: { interval: 3 },
  });
  expect(after.history.events).toHaveLength(4);
});

test("重试按规则草稿原文核对，改后不能回车代重试，改回原文可原样重试", async ({
  app,
}) => {
  const view = await start(app, false);
  const { dialog, task, notes, same } = view;
  await dialog.getByText("重复任务", { exact: true }).click();
  const interval = dialog.getByRole("spinbutton");
  await interval.fill("2");
  const receipt = await loseReply(app, view);
  const first = originalRequest(app, task);
  await interval.fill("02");
  await notes.press("Control+Enter");
  expect(app.requests("save_task")).toEqual([first]);
  await expect(interval).toHaveValue("02");
  await interval.fill("2");
  const until = dialog.getByLabel("结束日期（可选）");
  await until.press("1");
  expect(await until.evaluate((el) => el.validity.badInput)).toBe(true);
  await dialog.getByLabel("任务标题").press("Enter");
  expect(app.requests("save_task")).toEqual([first]);
  await until.press("Backspace");
  expect(await until.evaluate((el) => el.validity.badInput)).toBe(false);
  const replay = app.observeReply("save_task", same);
  await notes.press("Control+Enter");
  expect(await replay).toEqual(receipt);
  expect(app.requests("save_task")).toEqual([first, first]);
  await expect(interval).toHaveValue("2");
  expect(app.requests("set_recurrence")).toEqual([]);
  await app.restart();
  const after = await facts(app, task.id);
  expect(after.task.version).toBe(receipt.version);
  expect(after.task.recurrence).toBeFalsy();
  expect(after.history.events).toHaveLength(2);
});

test("生成截止日从空白变成半填时不代发未送达的保存，清空后可直接重试", async ({
  app,
}) => {
  const { dialog, task, notes, save, same } = await start(app, false);
  await dialog.getByText("重复任务", { exact: true }).click();
  const through = dialog.getByLabel("生成实例至");
  await through.fill("");
  app.failNextRead("save_task");
  await save.click();
  await expect(button(dialog, "重试上次保存")).toBeEnabled();
  const first = originalRequest(app, task);
  await through.press("1");
  await expect(through).toHaveValue("");
  expect(await through.evaluate((el) => el.validity.badInput)).toBe(true);
  await notes.press("Control+Enter");
  expect(app.requests("save_task")).toEqual([first]);
  expect((await app.call("get_task", { id: task.id })).notes).toBe("A");
  await through.press("Backspace");
  await expect(through).toHaveValue("");
  expect(await through.evaluate((el) => el.validity.badInput)).toBe(false);
  const replay = app.observeReply("save_task", same);
  await notes.press("Control+Enter");
  expect((await replay).notes).toBe("B");
  expect(app.requests("save_task")).toEqual([first, first]);
  await expect(dialog).toHaveCount(0);
  await app.restart();
  const after = await facts(app, task.id);
  expect(after.task.notes).toBe("B");
  expect(after.history.events).toHaveLength(2);
});

for (const partial of [true, false]) {
  test(`重试保留后来${partial ? "半填" : "手选"}的生成截止日，生成实例后可正常保存关闭`, async ({
    app,
  }) => {
    const { page, call } = app;
    await page.clock.setFixedTime(new Date("2026-12-01T05:00:00Z"));
    const { id } = await call("save_task", {
      task: { title: "模板", notes: "A" },
    });
    const start = "2027-01-01",
      end = "2027-01-08";
    const task = await call("set_recurrence", {
      id,
      frequency: "weekly",
      start,
      timezone: "UTC",
    });
    await page.reload();
    const view = await edit(app, page, task);
    const { dialog, notes, same, save } = view;
    await notes.fill("B");
    const receipt = await loseReply(app, { ...view, task });
    const first = originalRequest(app, task);
    const before = await facts(app, id);
    await dialog.getByText("重复任务", { exact: true }).click();
    const through = dialog.getByLabel("生成实例至");
    const generate = button(dialog, "生成实例");
    await expect(through).toHaveValue("2026-12-01");
    if (partial) await through.press("Backspace");
    else await through.fill(end);
    const unfinished = () => through.evaluate((el) => el.validity.badInput);
    expect(await unfinished()).toBe(partial);
    if (!partial) {
      await dialog.getByLabel("任务标题").press("Enter");
      expect(app.requests("save_task")).toEqual([first]);
    }
    const replay = app.observeReply("save_task", same);
    await button(dialog, "重试上次保存").click();
    expect(await replay).toEqual(receipt);
    expect(app.requests("save_task")).toEqual([first, first]);
    expect(app.requests("generate_occurrences")).toEqual([]);
    expect(await facts(app, id)).toEqual(before);
    expect(await dialog.count()).toBe(1);
    await expect(through).toHaveValue(partial ? "" : end);
    expect(await unfinished()).toBe(partial);
    const pending = dialog
      .getByRole("status")
      .filter({ hasText: "生成截止日" });
    await expect(pending).toBeVisible();
    if (partial) {
      await expect(generate).toBeDisabled();
      await through.fill(end);
    }
    const generated = app.observeReply("generate_occurrences", same);
    await generate.click();
    expect((await generated).ids).toHaveLength(2);
    await expect(through).toHaveValue(end);
    await expect(pending).toHaveCount(0);
    await notes.fill("C");
    const written = app.observeReply("save_task", same);
    await save.click();
    expect((await written).notes).toBe("C");
    await expect(dialog).toHaveCount(0);
    expect(app.requests("generate_occurrences")).toMatchObject([
      { id, through: end },
    ]);
    await app.restart();
    const tasks = (await call("snapshot")).tasks;
    expect(tasks.find((t) => t.id === id).notes).toBe("C");
    expect(
      tasks
        .filter((t) => t.series_id === id)
        .map((t) => [t.original_date, t.notes])
        .sort(),
    ).toEqual([
      [start, "B"],
      [end, "B"],
    ]);
  });
}

for (const back of [true, false]) {
  test(`已提交但丢回执，${back ? "另一窗口把 B 改回 A 后" : "后台刷新后"}原样重试只确认一次写入`, async ({
    app,
  }) => {
    const view = await start(app);
    const { task, notes, step, save, same } = view;
    const second = await loseReply(app, view);
    const latest = back ? await anotherWindow(app, view, second, "A") : second;
    expect(new Set([task.version, second.version, latest.version]).size).toBe(
      back ? 3 : 2,
    );
    const before = await facts(app, task.id);
    expect(before.history.events).toHaveLength(back ? 3 : 2);
    const first = originalRequest(app, task);
    await expect(notes).toHaveValue("B");
    await expect(step).toHaveValue(stepTitle);
    const reply = app.observeReply("save_task", same);
    await save.click();
    const replayed = await reply;
    const inputs = app.requests("save_task");
    // Continue through restart even on the old build so the first wrong
    // request and its persisted effect can be inspected in the same run.
    expect.soft(inputs).toEqual([first, first]);
    expect.soft(replayed).toEqual(second);
    expect.soft(await notes.inputValue()).toBe(latest.notes);
    expect.soft(await step.inputValue()).toBe(stepTitle);
    const committed = await facts(app, task.id);
    await expect(
      app.call("save_task", {
        ...first,
        task: { ...first.task, notes: "异文" },
      }),
    ).rejects.toThrow("idempotency_key_reused");
    await app.restart();
    const after = await facts(app, task.id);
    expect(
      [before, committed, after].map(({ history, task }) => [
        history.events.length,
        task.notes,
        task.version === latest.version,
      ]),
    ).toEqual(Array(3).fill([back ? 3 : 2, latest.notes, true]));
    expect(committed).toEqual(before);
    expect(after.task).toMatchObject({
      id: task.id,
      version: latest.version,
      notes: latest.notes,
      steps: [],
    });
    expect(after.history).toEqual(before.history);
    await app.page
      .locator(".task-content")
      .filter({ hasText: task.title })
      .click();
    await expect(notes).toHaveValue(latest.notes);
  });
}

test("迟到的保存回执不能退回已读取的新备注，保留步骤并按最新版本继续编辑", async ({
  app,
}) => {
  const view = await start(app);
  const { task, notes, step, save, same, dialog } = view;
  const gate = app.holdNextReply("save_task", same);
  let latest;
  try {
    await save.click();
    const second = await gate.received;
    expect(second.notes).toBe("B");
    latest = await anotherWindow(app, view, second, "新窗口");
    originalRequest(app, task);
    await expect(step).toHaveValue(stepTitle);
  } finally {
    gate.release();
  }
  await gate.delivered;
  await expect(notes).toHaveValue("新窗口");
  await expect(step).toHaveValue(stepTitle);
  const next = app.observeReply("save_task", same);
  await dialog.getByLabel("任务标题").fill("后续编辑");
  await save.click();
  expect(await next).toMatchObject({ notes: "新窗口", title: "后续编辑" });
  expect(app.requests("save_task")[1].expected_version).toBe(latest.version);
  await button(dialog, "添加").click();
  await expect(step).toHaveValue("");
  await app.restart();
  expect(await app.call("get_task", { id: task.id })).toMatchObject({
    notes: "新窗口",
    title: "后续编辑",
    steps: [{ title: stepTitle }],
  });
});

test("确认丢失的回执与保存新意图分开，草稿分类只创建一次", async ({ app }) => {
  const view = await start(app, false);
  const { task, save, dialog, notes, same } = view;
  await draftCategory(dialog, "所属清单", "新归属");
  await draftCategory(dialog, "标签", "一次创建");
  const second = await loseReply(app, view);
  const first = originalRequest(app, task);
  await notes.fill("另一次编辑");
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("输入已改变");
  expect(app.requests("save_task")).toHaveLength(1);
  const replay = app.observeReply("save_task", same);
  await button(dialog, "重试上次保存").click();
  expect(await replay).toEqual(second);
  expect(app.requests("save_task")).toEqual([first, first]);
  await expect(notes).toHaveValue("另一次编辑");
  await expect(dialog.getByRole("alert")).toContainText("当前输入尚未保存");
  const next = app.observeReply("save_task", same);
  await save.click();
  const saved = await next;
  await expect(dialog).toHaveCount(0);
  expect(saved.notes).toBe("另一次编辑");
  const inputs = app.requests("save_task");
  expect(inputs).toHaveLength(3);
  expect(inputs[2].idempotency_key).not.toBe(first.idempotency_key);
  expect(inputs[2].expected_version).toBe(second.version);
  expect(inputs[2].new_tags).toEqual([]);
  expect(inputs[2]).not.toHaveProperty("new_list");
  await app.restart();
  const { lists, tags, tasks } = await app.call("snapshot");
  expect(lists.filter((l) => l.name === "新归属").map((l) => l.id)).toEqual([
    second.list_id,
  ]);
  expect(tags.filter((t) => t.name === "一次创建").map((t) => t.id)).toEqual(
    second.tag_ids,
  );
  expect(tasks).toMatchObject([
    {
      id: task.id,
      notes: "另一次编辑",
      list_id: second.list_id,
      tag_ids: second.tag_ids,
      version: saved.version,
    },
  ]);
});

test("保存已提交后关闭并重开同一任务，旧回执不能关闭新详情或清空新输入", async ({
  app,
}) => {
  const view = await start(app, false);
  const gate = app.holdNextReply("save_task", view.same);
  let second, fresh;
  try {
    await view.save.click();
    second = await gate.received;
    await app.page.keyboard.press("Escape");
    await expect(view.dialog).toHaveCount(0);
    const read = app.observeReply("search_tasks", (q) => q.view === "all");
    await app.notify();
    expect((await read).tasks).toMatchObject([
      { id: second.id, version: second.version },
    ]);
    fresh = await edit(app, app.page, second);
    await fresh.notes.fill("新会话");
  } finally {
    gate.release();
  }
  await gate.delivered;
  await expect(fresh.notes).toHaveValue("新会话");
  originalRequest(app, view.task);
  await fresh.save.click();
  await expect(fresh.dialog).toHaveCount(0);
  await app.restart();
  expect((await facts(app, second.id)).task.notes).toBe("新会话");
});

for (const renamed of [false, true]) {
  test(
    "新清单信息在途时再存备注，" +
      (renamed ? "外部改名仍需核对" : "本人刚提交的归属仍可用"),
    async ({ app }) => {
      const { dialog, notes, task, save, step, same } = await start(app);
      const name = "新归属";
      await draftCategory(dialog, "所属清单", name);
      const metadata = app.holdNextReply("workspace_meta");
      const saved = app.observeReply("save_task", same);
      const add = button(dialog, "添加");
      let next, list;
      try {
        await save.click();
        const prior = await saved;
        expect((await metadata.received).lists).toContainEqual(
          expect.objectContaining({ name, id: prior.list_id }),
        );
        await expect(button(dialog, "所属清单")).toContainText(
          "正在更新清单信息",
        );
        await expect(add).toBeDisabled();
        if (renamed)
          await app.call("rename_list", {
            id: prior.list_id,
            name: "外部改名",
          });
        await notes.fill("连续保存");
        const read = app.observeReply("get_task", same);
        const before = await facts(app, task.id);
        const observation = app.observeReply("save_task", same).then(
          () => "saved",
          (e) => e.message,
        );
        await save.click();
        expect(await observation).toBe(renamed ? "stale_version" : "saved");
        next = await read;
        expect(next).toMatchObject({
          id: task.id,
          notes: renamed ? "B" : "连续保存",
          list_id: prior.list_id,
          active_list: { name: renamed ? "外部改名" : name },
        });
        if (renamed) {
          expect(await facts(app, task.id)).toEqual(before);
          await expect(notes).toHaveValue("连续保存");
        }
        list = next.active_list;
        expect(app.requests("save_task")[1].expected_version).toBe(
          prior.version,
        );
      } finally {
        metadata.release();
      }
      await metadata.delivered;
      await expect(step).toHaveValue(stepTitle);
      const check = button(dialog, "确认当前任务");
      expect(await check.count()).toBe(renamed ? 1 : 0);
      if (renamed) {
        await expect(add).toBeDisabled();
        await check.click();
        const current = app.observeReply("save_task", same);
        await save.click();
        next = await current;
        expect(next.notes).toBe("连续保存");
      }
      const write = app.observeReply("add_step", same);
      await add.click();
      expect((await write).steps).toMatchObject([{ title: stepTitle }]);
      expect(app.requests("add_step")).toMatchObject([
        {
          id: task.id,
          expected_version: next.version,
          expected_list_version: list.version,
        },
      ]);
      await app.restart();
      expect(await app.call("get_task", { id: task.id })).toMatchObject({
        list_id: list.id,
        notes: "连续保存",
        steps: [{ title: stepTitle }],
      });
    },
  );
}

for (const roundTrip of [false, true]) {
  test(
    "主动提交的清单先被观察，回执前" +
      (roundTrip ? "又移走并移回要核对" : "只有新的备注不重复核对"),
    async ({ app }) => {
      const { task, same, step, notes, dialog, save } = await start(app);
      await draftCategory(dialog, "所属清单", "本次提交的清单");
      const held = app.holdNextReply("save_task", same);
      let current;
      const observe = async (value) => {
        const reply = app.observeReply("get_task", same);
        await app.notify();
        expect(await reply).toMatchObject({
          id: task.id,
          version: value.version,
          list_id: value.list_id,
          notes: value.notes,
        });
      };
      try {
        await save.click();
        const own = await held.received;
        await observe(own);
        if (roundTrip)
          await observe(
            await app.call("update_task", {
              id: task.id,
              list_id: task.list_id,
            }),
          );
        current = await app.call("update_task", {
          id: task.id,
          notes: "后续备注",
          ...(roundTrip ? { list_id: own.list_id } : {}),
        });
        await observe(current);
      } finally {
        held.release();
      }
      await held.delivered;
      await expect(notes).toHaveValue("后续备注");
      await expect(step).toHaveValue(stepTitle);
      const check = button(dialog, "确认当前任务");
      expect(await check.count()).toBe(roundTrip ? 1 : 0);
      if (roundTrip) {
        await expect(button(dialog, "添加")).toBeDisabled();
        await check.click();
      }
      const reply = app.observeReply("add_step", same);
      await button(dialog, "添加").click();
      expect((await reply).steps).toMatchObject([{ title: stepTitle }]);
      expect(app.requests("add_step")[0].expected_version).toBe(
        current.version,
      );
    },
  );
}

for (const [change, editNotes] of [
  ["改回原备注", false],
  ["新增步骤", true],
  ["新增步骤", false],
  ["同改备注", true],
]) {
  test(`丢失回执后只保留后改${editNotes ? "标题和备注" : "标题"}，期间${change}`, async ({
    app,
  }) => {
    const view = await start(app, change === "新增步骤");
    const { task, dialog, notes, step, save, same } = view;
    const second = await loseReply(app, view);
    let latest;
    if (change === "新增步骤") {
      await button(dialog, "添加").click();
      await expect(step).toHaveValue("");
      latest = await app.call("get_task", { id: task.id });
      expect(latest.steps).toMatchObject([{ title: stepTitle }]);
    } else
      latest = await anotherWindow(
        app,
        view,
        second,
        change === "改回原备注" ? "A" : "外部备注",
      );
    const title = dialog.getByLabel("任务标题");
    await title.fill("只保存新意图");
    if (editNotes) await notes.fill("C");
    const first = originalRequest(app, task);
    const replay = app.observeReply("save_task", same);
    await button(dialog, "重试上次保存").click();
    expect(await replay).toEqual(second);
    expect(app.requests("save_task")).toEqual([first, first]);
    await expect(title).toHaveValue("只保存新意图");
    await expect(notes).toHaveValue(editNotes ? "C" : latest.notes);
    const conflict = change === "同改备注";
    if (conflict) {
      await expect(dialog.getByRole("alert")).toContainText("重新打开");
      await expect(save).toBeDisabled();
      await title.press("Enter");
      expect(app.requests("save_task")).toHaveLength(2);
    } else {
      const saved = app.observeReply("save_task", same);
      await save.click();
      expect((await saved).title).toBe("只保存新意图");
      const last = app.requests("save_task")[2];
      expect(last.idempotency_key).not.toBe(first.idempotency_key);
      expect(last.expected_version).toBe(latest.version);
      if (editNotes) expect(last.task.notes).toBe("C");
      else expect(last.task).not.toHaveProperty("notes");
    }
    await app.restart();
    expect(await app.call("get_task", { id: task.id })).toMatchObject({
      title: conflict ? task.title : "只保存新意图",
      notes: editNotes && !conflict ? "C" : latest.notes,
      steps: latest.steps,
    });
  });
}

test("粘贴带行分隔空白的任务和新分类名称，按宿主返回的同一名称完成保存", async ({
  app,
}) => {
  const { page } = app;
  const paste = (name) => "\u0085 " + name + " \u0085";
  const created = app.observeReply("save_task");
  await page.locator("#quick-title").fill(paste("快速"));
  await page.locator("#quick-title").press("Enter");
  const task = await created;
  expect(task.title).toBe("快速");
  await expect(page.locator("#quick-title")).toHaveValue("");
  const { dialog, save, same } = await edit(app, page, task);
  await dialog.getByLabel("任务标题").fill(paste("详情"));
  await draftCategory(dialog, "所属清单", paste("新清单"));
  await draftCategory(dialog, "标签", paste("新标签"));
  await dialog.locator("summary").filter({ hasText: "任务步骤" }).click();
  await dialog.getByLabel("步骤名称").fill(stepTitle);
  const detail = app.observeReply("get_task", same);
  await save.click();
  expect(await detail).toMatchObject({
    title: "详情",
    active_list: { name: "新清单" },
  });
  await expect(button(dialog, "添加")).toBeEnabled();
  await expect(button(dialog, "确认当前任务")).toHaveCount(0);
  expect(app.requests("save_task")).toMatchObject([
    { task: { title: "快速" } },
    {
      task: { title: "详情" },
      new_list: { name: "新清单" },
      new_tags: [{ name: "新标签" }],
    },
  ]);
  await app.restart();
  const { tasks, tags } = await app.call("snapshot");
  expect(tasks).toMatchObject([{ id: task.id, title: "详情" }]);
  expect(tags.map((t) => t.name)).toContain("新标签");
});

test("只改备注保留宿主接受的原始标题边界字符", async ({ app }) => {
  const title = "\ufeff原始标题\ufeff";
  const task = await app.call("save_task", { task: { title } });
  expect(task.title).toBe(title);
  await app.page.reload();
  const { notes, save, same } = await edit(app, app.page, task);
  await notes.fill("只改备注");
  const update = app.observeReply("save_task", same);
  await save.click();
  const receipt = await update;
  await app.restart();
  expect((await app.call("get_task", { id: task.id })).title).toBe(title);
  expect(receipt.notes).toBe("只改备注");
  expect(app.requests("save_task")[0].task).not.toHaveProperty("title");
});

test.describe("重试时的录入时区", () => {
  test.use({ timezoneId: "" });

  async function openTimed(app, task) {
    const { page } = app;
    const session = await page.context().newCDPSession(page);
    async function zone(timezoneId) {
      await session.send("Emulation.setTimezoneOverride", { timezoneId });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    }
    await zone("Asia/Hong_Kong");
    const row = await app.call("save_task", {
      task: { title: "时刻草稿", notes: "A", ...task },
    });
    await page.reload();
    const form = await edit(app, page, row);
    await form.notes.fill("B");
    return {
      ...form,
      task: row,
      async changeZone() {
        const read = app.observeReply(
          "get_task",
          (i) => form.same(i) && i.timezone === "UTC",
        );
        await zone("UTC");
        expect((await read).editor_times.timezone).toBe("UTC");
        await expect(form.dialog).toContainText("仍按香港时间保存");
      },
    };
  }

  for (const [field, other] of [
    ["reminder", null],
    ["reminder", "due"],
    ["due", "reminder"],
  ]) {
    test(`丢回执后新填 ${field}，保留香港时刻及${other ?? "空白"}的最新读回`, async ({
      app,
    }) => {
      const existing = { at: "2027-03-04T08:01:29Z", timezone: "UTC" };
      const view = await openTimed(app, other ? { [other]: existing } : {});
      const { dialog, task, same, save } = view;
      const committed = await loseReply(app, view);
      if (field === "due")
        await dialog.getByLabel("截止类型").selectOption("time");
      const input = dialog.locator("#detail-" + field);
      await input.fill("2027-03-04T18:00");
      await expect(save).toBeEnabled();
      // Only the other field is edited outside the dialog. Its seconds
      // and its own projection must survive the later, separate save.
      const update = { at: "2027-03-04T04:00:31Z", timezone: "UTC" };
      const latest =
        other === "reminder"
          ? await app.call("update_task", { id: task.id, reminder: update })
          : committed;
      await view.changeZone();
      const replay = app.observeReply("save_task", same);
      await button(dialog, "重试上次保存").click();
      expect(await replay).toEqual(committed);
      await expect(dialog.getByRole("alert")).toContainText("当前输入尚未保存");
      expect.soft(await dialog.innerText()).toContain("仍按香港时间保存");
      await expect(input).toHaveValue("2027-03-04T18:00");
      if (other)
        await expect(dialog.locator("#detail-" + other)).toHaveValue(
          other === "reminder" ? "2027-03-04T04:00" : "2027-03-04T08:01",
        );
      const result = app.observeReply("save_task", same);
      await save.click();
      await result;
      const [first, again, last] = app.requests("save_task");
      expect(again).toEqual(first);
      expect(last.expected_version).toBe(latest.version);
      if (other) expect(last.task).not.toHaveProperty(other);
      await app.restart();
      const fresh = await app.call("get_task", { id: task.id });
      if (other)
        expect(fresh[other]).toEqual(other === "reminder" ? update : existing);
      expect(fresh[field]).toEqual({
        at: "2027-03-04T10:00:00.000Z",
        timezone: "Asia/Hong_Kong",
      });
    });
  }

  for (const [reenter, prior] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    test(`${prior ? "原有" : "新增"}提醒换区后${reenter ? "清空再填相同读数是新意图" : "未改输入仍原样重放"}`, async ({
      app,
    }) => {
      const view = await openTimed(
        app,
        prior
          ? {
              reminder: { at: "2027-03-04T10:00:29Z", timezone: "UTC" },
            }
          : {},
      );
      const { dialog, task, same, save } = view;
      const input = dialog.locator("#detail-reminder");
      await input.fill("2027-03-04T18:00");
      const committed = await loseReply(app, view);
      await view.changeZone();
      if (reenter) {
        await input.fill("");
        await expect(dialog).not.toContainText("仍按香港时间保存");
        await input.fill("2027-03-04T18:00");
        await save.click();
        await expect(dialog.getByRole("alert")).toContainText("输入已改变");
        expect(app.requests("save_task")).toHaveLength(1);
      }
      const replay = app.observeReply("save_task", same);
      await (reenter ? button(dialog, "重试上次保存") : save).click();
      expect(await replay).toEqual(committed);
      if (reenter) {
        await expect(input).toHaveValue("2027-03-04T18:00");
        const last = app.observeReply("save_task", same);
        await save.click();
        await last;
      }
      await expect(dialog).toHaveCount(0);
      const requests = app.requests("save_task");
      expect(requests[1]).toEqual(requests[0]);
      expect(requests).toHaveLength(reenter ? 3 : 2);
      await app.restart();
      expect((await app.call("get_task", { id: task.id })).reminder).toEqual(
        reenter
          ? { at: "2027-03-04T18:00:00.000Z", timezone: "UTC" }
          : committed.reminder,
      );
    });
  }
});

for (const later of [false, true]) {
  test(`原标签被删除，原样重试${later ? "后仅添加新选中的标签" : "不因目录刷新而更换请求"}`, async ({
    app,
  }) => {
    const { page, call } = app;
    const added = await call("create_tag", { name: "仍可选" });
    const old = await call("create_tag", { name: "原标签" });
    const task = await call("save_task", {
      task: { title: "标签回放", notes: "A", tag_ids: later ? [old.id] : [] },
    });
    await page.reload();
    const view = await edit(app, page, task);
    const { notes, save, dialog, same } = view;
    await notes.fill("B");
    const tags = button(dialog, "标签");
    if (!later) {
      await tags.click();
      await dialog.getByRole("checkbox", { name: old.name }).check();
      await page.keyboard.press("Escape");
    }
    const submitted = await loseReply(app, { ...view, task });
    if (later) {
      await tags.click();
      await dialog.getByRole("checkbox", { name: added.name }).check();
      await page.keyboard.press("Escape");
      await notes.fill("C");
    }
    const original = originalRequest(app, task);
    expect(original.task.add_tags).toEqual(later ? [] : [old.id]);
    await call("delete_tag", { id: old.id });
    const read = app.observeReply("get_task", same);
    await app.notify();
    expect(await read).toMatchObject({
      tag_ids: [],
      version: submitted.version,
    });
    await expect(tags).toHaveText(later ? added.name : "选择标签");
    const replay = app.observeReply("save_task", same);
    await (later ? button(dialog, "重试上次保存") : save).click();
    expect(await replay).toEqual(submitted);
    expect(app.requests("save_task")).toEqual([original, original]);
    if (later) {
      await expect(notes).toHaveValue("C");
      const changed = app.observeReply("save_task", same);
      await save.click();
      await changed;
      expect(app.requests("save_task")[2].task).toMatchObject({
        notes: "C",
        add_tags: [added.id],
        remove_tags: [],
      });
    }
    await expect(dialog).toHaveCount(0);
    await app.restart();
    expect(await call("get_task", { id: task.id })).toMatchObject({
      notes: later ? "C" : "B",
      tag_ids: later ? [added.id] : [],
    });
    expect((await call("history", { id: task.id })).events).toHaveLength(
      later ? 3 : 2,
    );
  });
}

for (const deleted of [false, true]) {
  test(`重放等待中${deleted ? "删除标签本身允许保存其余选择" : "从任务解绑标签阻止旧选择覆盖"}`, async ({
    app,
  }) => {
    const { page, call } = app;
    const added = await call("create_tag", { name: "保留选择" });
    const task = await call("save_task", {
      task: { title: "晚到的目录", notes: "A" },
      new_tags: [{ name: "原有标签" }],
    });
    await page.reload();
    const view = await edit(app, page, task);
    const { dialog, save, notes, same } = view;
    await notes.fill("B");
    const submitted = await loseReply(app, { ...view, task });
    const tags = button(dialog, "标签");
    await tags.click();
    await dialog.getByRole("checkbox", { name: added.name }).check();
    await page.keyboard.press("Escape");
    const replay = app.holdNextReply("save_task", same);
    let latest;
    try {
      await button(dialog, "重试上次保存").click();
      expect(await replay.received).toEqual(submitted);
      if (deleted) await call("delete_tag", { id: task.tag_ids[0] });
      latest = await call("update_task", {
        id: task.id,
        priority: "important",
        ...(deleted ? {} : { remove_tags: task.tag_ids }),
      });
      const read = app.observeReply("get_task", same);
      await app.notify();
      expect(await read).toMatchObject({
        tag_ids: [],
        version: latest.version,
      });
      if (deleted) await expect(tags).toHaveText(added.name);
    } finally {
      replay.release();
    }
    await replay.delivered;
    await expect(dialog.getByLabel("标记重要")).toBeChecked();
    const [first, again] = app.requests("save_task");
    expect(first).toEqual(again);
    if (deleted) {
      expect(await save.isEnabled()).toBe(true);
      const result = app.observeReply("save_task", same);
      await save.click();
      await result;
      expect(app.requests("save_task")[2]).toMatchObject({
        expected_version: latest.version,
        task: { add_tags: [added.id], remove_tags: [] },
      });
    } else {
      await expect(save).toBeDisabled();
      await expect(dialog.getByRole("alert")).toContainText("重新打开");
      expect(app.requests("save_task")).toHaveLength(2);
    }
    await app.restart();
    expect(await call("get_task", { id: task.id })).toMatchObject({
      priority: "important",
      notes: "B",
      tag_ids: deleted ? [added.id] : [],
    });
  });
}

for (const field of ["planned_date", "due", "reminder"]) {
  test(
    "回执丢失后重试保留原本为空、只填了一段的日期或时刻 " + field,
    async ({ app }) => {
      const view = await start(app, false);
      const { page } = app;
      const { dialog, task, save } = view;
      const result = await loseReply(app, view);
      const first = originalRequest(app, task);
      const control =
        field === "planned_date"
          ? dialog.getByLabel("计划日期")
          : dialog.locator("#detail-" + field);
      await control.focus();
      await page.keyboard.press("ArrowUp");
      await page.keyboard.press("Tab");
      const partial = () =>
        control.evaluate((el) => el.validity.badInput && el.value === "");
      expect(await partial()).toBe(true);
      const replay = app.observeReply("save_task", view.same);
      await button(dialog, "重试上次保存").click();
      expect((await replay).version).toBe(result.version);
      await expect(dialog).toBeVisible();
      expect(await partial()).toBe(true);
      expect(app.requests("save_task")).toEqual([first, first]);
      await save.click();
      await expect(control).toBeFocused();
      expect(app.requests("save_task")).toHaveLength(2);
      const date = "2031-03-17";
      await control.fill(field === "reminder" ? date + "T18:00" : date);
      await save.click();
      await expect(dialog).toHaveCount(0);
      await app.restart();
      const row = await facts(app, task.id);
      expect(row.task.notes).toEqual("B");
      expect(row.history.events).toHaveLength(3);
      if (field === "reminder")
        expect(row.task.reminder.at).toMatch(/^2031-03-17T10:00/);
      else expect(row.task[field]).toEqual(field === "due" ? { date } : date);
    },
  );
}

for (const field of ["planned_date", "reminder"]) {
  test(
    "重试时已有字段只删除一段，重放备注不清除原值 " + field,
    async ({ app }) => {
      const value =
        field === "reminder"
          ? { at: "2031-03-17T10:22:30Z", timezone: "UTC" }
          : "2031-03-17";
      const task = await app.call("save_task", {
        task: { title: "保留原值", notes: "A", [field]: value },
      });
      await app.page.reload();
      const view = await edit(app, app.page, task);
      await view.notes.fill("B");
      await loseReply(app, { ...view, task });
      const control =
        field === "reminder"
          ? view.dialog.locator("#detail-reminder")
          : view.dialog.getByLabel("计划日期");
      await control.focus();
      await app.page.keyboard.press("Delete");
      await app.page.keyboard.press("Tab");
      expect(await control.evaluate((el) => el.validity.badInput)).toBe(true);
      await button(view.dialog, "重试上次保存").click();
      await expect(view.dialog.getByRole("alert")).toContainText(
        "当前输入尚未保存",
      );
      expect(await control.evaluate((el) => el.validity.badInput)).toBe(true);
      await view.save.click();
      await expect(control).toBeFocused();
      expect(app.requests("save_task")).toHaveLength(2);
      await app.restart();
      expect(await app.call("get_task", { id: task.id })).toMatchObject({
        notes: "B",
        [field]: value,
      });
    },
  );
}
