import path from "node:path";
import { expect, jump, quick, test } from "./fixture.mjs";
import { refreshDuringInput, useEnglish } from "./input-refresh.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });

async function detail(app, fields = {}) {
  const { id } = await app.call("save_task", {
    task: { title: "原任务", ...fields },
  });
  await app.page.reload();
  await app.page.locator(".task-content").click();
  return { id, dialog: app.page.getByRole("dialog") };
}

for (const mode of ["date", "time"]) {
  test(`半填截止不能通过切换类型清空，补全与主动清空仍生效 ${mode}`, async ({
    app,
  }) => {
    const original =
      mode === "date"
        ? { date: "2027-03-14" }
        : { timezone: "Asia/Hong_Kong", at: "2027-03-14T01:30:00Z" };
    const { id, dialog } = await detail(app, { due: original });
    const type = dialog.getByLabel("截止类型");
    const due = dialog.locator("#detail-due");
    const save = button(dialog, "保存");
    const other = mode === "date" ? "time" : "date";
    await dialog.getByLabel("备注").fill("只改备注");
    const value = await due.inputValue();
    await due.press("Delete");
    expect(await due.evaluate((el) => el.validity.badInput)).toBe(true);
    await type.selectOption(other);
    await expect(type).toHaveValue(mode);
    expect(await due.evaluate((el) => el.validity.badInput)).toBe(true);
    await save.click();
    expect(app.requests("save_task")).toHaveLength(0);
    expect((await app.call("get_task", { id })).due).toEqual(original);

    await due.fill(value);
    await type.focus();
    await type.selectOption(other);
    await expect(type).toHaveValue(other);
    if (mode === "time") {
      await due.press("Delete");
      expect(await due.evaluate((el) => el.validity.badInput)).toBe(true);
      await due.fill(value.slice(0, 10));
    }
    await type.selectOption(mode);
    await expect(due).toHaveValue(value);
    await save.click();
    await expect(dialog).toHaveCount(0);
    expect(app.requests("save_task")).toHaveLength(1);
    expect(app.requests("save_task")[0].task).not.toHaveProperty("due");
    await app.restart();
    expect(await app.call("get_task", { id })).toMatchObject({
      notes: "只改备注",
      due: original,
    });

    await app.page.locator(".task-content").click();
    await due.fill("");
    await type.selectOption(other);
    await type.selectOption(mode);
    await save.click();
    await expect(dialog).toHaveCount(0);
    expect(app.requests("save_task")[1].task.due).toBeNull();
    await app.restart();
    expect((await app.call("get_task", { id })).due).toBeNull();
  });
}

for (const field of ["due", "reminder"]) {
  for (const edit of [
    "最初半填",
    "切换后删一段",
    "逐段清空",
    "删一段再切换",
    "删一段后切换未完成",
  ]) {
    test(`切换显示时区时 ${field} 仅在完整清空后采用新时区 · ${edit}`, async ({
      app,
    }) => {
      const { page } = app;
      const form = quick(page);
      const title = form.getByLabel("添加待办");
      const input = form.locator("#quick-" + field);
      await title.fill("时区核对");
      if (field === "reminder") await button(form, "更多").click();
      if (field === "due")
        await form.getByLabel("截止类型").selectOption("time");
      if (edit === "最初半填") await input.press("ArrowUp");
      else await input.fill("2027-03-14T09:30");
      const before = edit.startsWith("删一段");
      if (before) {
        await input.press("Delete");
        expect(await input.evaluate((el) => el.validity.badInput)).toBe(true);
      }
      const held =
        edit === "删一段后切换未完成"
          ? app.holdNextReply("desktop_clock", (i) => i.timezone === "UTC")
          : undefined;
      try {
        await jump(page, "settings");
        await button(page, "显示时区").click();
        await page.getByLabel("搜索选项").fill("UTC");
        await page.getByRole("radio", { name: "UTC", exact: true }).click();
        if (held) await held.received;
        else await expect(button(page, "显示时区")).toHaveText("UTC");
        await jump(page, "all");
        await title.click();
        if (held) await expect(input).toBeDisabled();
      } finally {
        held?.release();
      }
      await expect(input).toBeEnabled();
      if (!before && edit !== "最初半填") await input.press("Delete");
      expect(await input.evaluate((el) => el.validity.badInput)).toBe(true);
      if (before) {
        await title.press("Enter");
        expect(app.requests("save_task")).toHaveLength(0);
      }
      const clear = edit === "逐段清空";
      if (clear) {
        // The final Delete may not change the serialized value or emit input.
        for (let i = 0; i < 5; i++) {
          await input.press("ArrowRight");
          await input.press("Delete");
        }
        expect(await input.evaluate((el) => el.validity.badInput)).toBe(false);
      }
      await input.fill("2027-03-15T09:30");
      await button(form, "保存").click();
      await expect(page.locator(".task-content")).toContainText("时区核对");
      expect(app.requests("save_task")).toHaveLength(1);
      await app.restart();
      const { tasks } = await app.call("snapshot");
      expect(tasks[0][field]).toEqual(
        clear
          ? { timezone: "UTC", at: "2027-03-15T09:30:00.000Z" }
          : { timezone: "Asia/Hong_Kong", at: "2027-03-15T01:30:00.000Z" },
      );
    });
  }
}

for (const event of ["input", "change"]) {
  test(`截止类型键盘选择在 ${event} 收到刷新后按具体时刻提交`, async ({
    app,
  }) => {
    const { page } = app;
    await useEnglish(page);
    const { id, dialog } = await detail(app);
    const type = dialog.getByRole("combobox", { name: "Due type" });
    await refreshDuringInput(app, type, "workspace_meta", event);
    // Both options start with D, so typing it cycles to Date and time.
    await page.keyboard.press("d");
    await expect(type).toHaveAttribute("data-native-input", "time");
    await expect(
      page.locator(".task-content").filter({ hasText: "后台新增" }),
    ).toHaveCount(1);
    await expect(type).toHaveValue("time");
    const due = dialog.locator("#detail-due");
    await expect(due).toHaveAttribute("type", "datetime-local");
    await due.fill("2027-03-14T09:30");
    await button(dialog, "Save").click();
    await expect(dialog).toHaveCount(0);
    expect(app.requests("save_task")).toHaveLength(1);
    await app.restart();
    expect((await app.call("get_task", { id })).due).toEqual({
      timezone: "Asia/Hong_Kong",
      at: "2027-03-14T01:30:00.000Z",
    });
  });
}

async function candidate(form, list) {
  const action = list ? "新建清单" : "新增标签";
  await button(form, list ? "所属清单" : "标签").click();
  await button(form, action).click();
  return form.getByRole("textbox", { name: action });
}

for (const field of ["备注", "搜索选项", "新建清单", "新增标签"]) {
  test(`组合输入期间不提交，卸载${field}后可正常保存`, async ({ app }) => {
    const { page } = app;
    const editing = field === "新建清单" || field === "新增标签";
    const calendar = field === "新建清单";
    if (calendar) {
      await jump(page, "calendar");
      await button(page, "添加任务").click();
    } else if (editing) await detail(app);
    const form = editing ? page.getByRole("dialog") : quick(page);
    const title = form.getByLabel(editing ? "任务标题" : "添加待办");
    await title.fill("组合输入");
    if (field === "备注") await button(form, "更多").click();
    if (field === "搜索选项") await button(form, "标签").click();
    const input = editing
      ? await candidate(form, field === "新建清单")
      : form.getByLabel(field);
    await input.focus();
    const session = await page.context().newCDPSession(page);
    await session.send("Input.imeSetComposition", {
      text: "候选",
      selectionStart: 2,
      selectionEnd: 2,
    });
    await expect(input).toHaveValue("候选");
    await input.evaluate((el) => el.form.requestSubmit());
    expect(app.requests("save_task")).toHaveLength(0);
    if (editing) await form.getByLabel("备注").click();
    else await page.getByLabel("搜索任务").click();
    await expect(input).toHaveCount(0);
    await title.click();
    if (field === "备注") await expect(input).toHaveValue("候选");
    if (editing) {
      await expect(await candidate(form, calendar)).toHaveValue("候选");
      await title.click();
      const saved = app.observeReply("save_task");
      await button(form, "保存").click();
      const committed = await saved;
      expect(committed).toMatchObject({ title: "组合输入", tag_ids: [] });
      if (!calendar) {
        // Saving an existing task leaves the IME candidate available in
        // the independent tag editor. Explicitly clear it to finish.
        await expect(form).toContainText("标签名尚未确认");
        const kept = await candidate(form, false);
        await expect(kept).toHaveValue("候选");
        expect((await app.call("snapshot")).tags).toHaveLength(0);
        await kept.fill("");
        await title.click();
        await button(form, "取消").click();
      }
      await expect(form).toHaveCount(0);
    } else {
      await title.press("Enter");
      await expect(page.locator(".task-content")).toContainText("组合输入");
    }
    expect(app.requests("save_task")).toHaveLength(1);
    await app.restart();
    const data = await app.call("snapshot");
    expect(data.tasks).toMatchObject([
      {
        title: "组合输入",
        notes: field === "备注" ? "候选" : "",
        list_id: "inbox",
        tag_ids: [],
      },
    ]);
    expect(data.tags).toHaveLength(0);
    expect(data.lists).toHaveLength(1);
  });
}

test("同一标题框失焦后重获焦点，缺失 compositionend 不再拦截 Enter", async ({
  app,
}) => {
  const form = quick(app.page);
  const title = form.getByLabel("添加待办");
  await title.fill("重新聚焦");
  await button(form, "更多").click();
  await title.focus();
  await title.dispatchEvent("compositionstart");
  await title.press("Enter");
  expect(app.requests("save_task")).toHaveLength(0);
  await form.getByLabel("备注").focus();
  await title.press("Enter");
  await expect(app.page.locator(".task-content")).toContainText("重新聚焦");
  expect(app.requests("save_task")).toHaveLength(1);
});

test("收起快速新增保留两个未确认名称，只有确认后才随任务写入", async ({
  app,
}) => {
  const { page } = app;
  const form = quick(page);
  const title = form.getByLabel("添加待办");
  await title.fill("收起测试");
  const list = await candidate(form, true);
  await list.fill("未确认清单");
  await page.locator("h1").first().click();
  await expect(form.getByLabel("备注")).toHaveCount(0);
  await title.click();
  const tag = await candidate(form, false);
  await tag.fill("未确认标签");
  await tag.press("Escape");
  await button(form, "展开或收起草稿").click();
  await expect(form.getByLabel("备注")).toHaveCount(0);
  expect(app.requests("save_task")).toHaveLength(0);
  await title.click();
  await expect(await candidate(form, true)).toHaveValue("未确认清单");
  await list.press("Enter");
  await expect(await candidate(form, false)).toHaveValue("未确认标签");
  await tag.press("Enter");
  await title.press("Enter");
  await expect(page.locator(".task-content")).toContainText("收起测试");
  expect(app.requests("save_task")).toHaveLength(1);
  await app.restart();
  const data = await app.call("snapshot");
  expect(data.tasks).toMatchObject([
    {
      list_id: data.lists.find((x) => x.name === "未确认清单").id,
      tag_ids: [data.tags.find((x) => x.name === "未确认标签").id],
    },
  ]);
});

test("仅有未确认名称时不固定清单，取消后丢弃", async ({ app }) => {
  const { page } = app;
  const list = await app.call("create_list", { name: "另一个清单" });
  await page.reload();
  const form = quick(page);
  const title = form.getByLabel("添加待办");
  await title.focus();
  await (await candidate(form, false)).fill("仅供复制的候选名");
  await jump(page, "list/" + list.id);
  await title.focus();
  await expect(button(form, "所属清单")).toHaveText("另一个清单");
  await expect(await candidate(form, false)).toHaveValue("仅供复制的候选名");
  await title.click();
  await button(form, "取消").click();
  await title.click();
  await expect(await candidate(form, false)).toHaveValue("");
  expect((await app.call("snapshot")).tags).toHaveLength(0);
});

test("仅有未确认名称时工作区替换后只供复制", async ({ app }) => {
  const backup = path.join(app.directory, "source.lcb");
  await app.call("backup", { path: backup });
  await app.restart(true);
  const form = quick(app.page);
  const title = form.getByLabel("添加待办");
  await title.focus();
  await (await candidate(form, false)).fill("仅供复制的候选名");
  await title.focus();
  await app.call("restore_backup", { path: backup });
  await app.notify();
  await expect(form.getByText(/仅供复制的候选名/)).toBeVisible();
  await expect(title).not.toBeEditable();
  await button(form, "放弃旧草稿并新建").click();
  await title.focus();
  await expect(await candidate(form, false)).toHaveValue("");
  expect(app.requests("save_task")).toHaveLength(0);
  expect((await app.call("snapshot")).tags).toHaveLength(0);
});

for (const field of ["planned_date", "due", "reminder"]) {
  test(`仅填一段 ${field} 尚未失焦时切换工作区，保留旧草稿`, async ({
    app,
  }) => {
    const backup = path.join(app.directory, "source.lcb");
    await app.call("backup", { path: backup });
    await app.restart(true);
    const form = quick(app.page);
    const title = form.getByLabel("添加待办");
    const input = form.locator(`[data-time-field="${field}"]`);
    await title.focus();
    if (field === "reminder") await button(form, "更多").click();
    await input.press("ArrowUp");
    expect(await input.evaluate((el) => el.validity.badInput)).toBe(true);
    await app.call("restore_backup", { path: backup });
    await app.notify();
    await expect(button(form, "放弃旧草稿并新建")).toBeVisible();
    await expect(title).not.toBeEditable();
    expect(await input.evaluate((el) => el.validity.badInput)).toBe(true);
    expect(app.requests("save_task")).toHaveLength(0);
  });
}
