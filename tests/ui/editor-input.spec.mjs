import { test, expect, quick } from "./fixture.mjs";

async function refreshDuringInput(app, field, op) {
  await field.focus();
  await app.call("save_task", { task: { title: "后台新增" } });
  // Hold a real reply in the WebView. Releasing from the test process
  // cannot reliably place it between native input and React's onChange.
  await field.evaluate(async (target, op) => {
    const shell = window.__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    const ready = Promise.withResolvers();
    shell.invoke = async (command, args) => {
      const reply = await invoke(command, args);
      if (command !== "dispatch" || args.op !== op) return reply;
      shell.invoke = invoke;
      const held = Promise.withResolvers();
      document.addEventListener(
        target.type === "checkbox" ? "click" : "input",
        (event) => {
          if (event.target === target) {
            target.dataset.nativeInput = target.value;
            held.resolve(reply);
          } else held.reject(Error("Unexpected input target"));
        },
        { capture: true, once: true },
      );
      ready.resolve();
      return held.promise;
    };
    window.listcoveNotify();
    await ready.promise;
  }, op);
}

for (const op of ["workspace_meta", "search_tasks"]) {
  test(`快速新增输入期间收到 ${op} 回执，保留原文且仅提交一次`, async ({
    app,
  }) => {
    const { page, call } = app;
    await expect(page.locator(".tasks")).toHaveAttribute("aria-busy", "false");
    const title = quick(page).getByLabel("添加待办");
    await title.fill("第二项");
    const notes = quick(page).getByLabel("备注");
    const field = op === "workspace_meta" ? title : notes;
    await refreshDuringInput(app, field, op);
    await page.keyboard.insertText("完整输入");
    const expected = {
      title: op === "workspace_meta" ? "第二项完整输入" : "第二项",
      notes: op === "workspace_meta" ? "" : "完整输入",
    };
    await expect(page.locator(".task-content")).toContainText("后台新增");
    await expect(field).toHaveAttribute("data-native-input", /完整输入/);
    await expect(title).toHaveValue(expected.title);
    await expect(notes).toHaveValue(expected.notes);
    await title.press("Enter");
    await expect(page.locator(".task-content")).toHaveCount(2);
    expect(app.requests("save_task")).toHaveLength(1);
    await app.restart();
    expect((await call("snapshot")).tasks).toContainEqual(
      expect.objectContaining(expected),
    );
  });
}

for (const label of ["任务标题", "备注", "计划日期", "截止要求", "提醒时间"]) {
  test(`详情输入期间收到查询回执，保留${label}并写入原任务`, async ({
    app,
  }) => {
    const { page, call } = app;
    const task = await call("save_task", { task: { title: "修改前" } });
    await page.reload();
    await page.locator(".task-content").click();
    const dialog = page.getByRole("dialog");
    const text = label === "任务标题" || label === "备注";
    const field = text
      ? dialog.getByRole("textbox", { name: label, exact: true })
      : dialog.getByLabel(label, { exact: true });
    if (!text)
      await field.fill(
        label === "提醒时间" ? "2027-03-15T09:00" : "2027-03-15",
      );
    const before = await field.inputValue();
    await refreshDuringInput(app, field, "workspace_meta");
    if (text) await page.keyboard.insertText("完整输入");
    else await page.keyboard.press("ArrowUp");
    const native = await field.getAttribute("data-native-input");
    expect(native).toBeTruthy();
    expect(native).not.toBe(before);
    await expect(
      page.locator(".task-content").filter({ hasText: "后台新增" }),
    ).toHaveCount(1);
    await expect(field).toHaveValue(native);
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(app.requests("save_task")).toHaveLength(1);
    await app.restart();
    const saved = await call("get_task", {
      id: task.id,
      timezone: "Asia/Hong_Kong",
    });
    expect(
      {
        任务标题: saved.title,
        备注: saved.notes,
        计划日期: saved.planned_date,
        截止要求: saved.due?.date,
        提醒时间: saved.editor_times.reminder?.local,
      }[label],
    ).toBe(native);
  });
}

for (const label of ["步骤名称", "间隔", "标记重要"]) {
  test(`详情刷新时保留${label}的原生输入及对应提交`, async ({ app }) => {
    const { page, call } = app;
    const { id } = await call("save_task", { task: { title: "任务" } });
    await page.reload();
    await page.locator(".task-content").click();
    const dialog = page.getByRole("dialog");
    const step = label === "步骤名称",
      rule = label === "间隔";
    if (step || rule)
      await dialog
        .locator("summary")
        .filter({ hasText: step ? "任务步骤" : "重复任务" })
        .click();
    const field = dialog.getByLabel(label, { exact: true });
    await refreshDuringInput(app, field, "workspace_meta");
    if (step) await page.keyboard.insertText("核对");
    else if (rule) await page.keyboard.press("ArrowUp");
    else await field.click();
    await expect(field).toHaveAttribute("data-native-input", /.+/);
    await expect(
      page.locator(".task-content").filter({ hasText: "后台新增" }),
    ).toHaveCount(1);
    if (step || rule) await expect(field).toHaveValue(step ? "核对" : "2");
    else await expect(field).toBeChecked();
    await dialog
      .getByRole("button", {
        name: step ? "添加" : rule ? "保存重复规则" : "保存",
        exact: true,
      })
      .click();
    if (step) await expect(field).toHaveValue("");
    else if (rule)
      await expect(dialog.getByRole("status")).toContainText("本机已保存");
    else await expect(dialog).toHaveCount(0);
    expect(
      app.requests(step ? "add_step" : rule ? "set_recurrence" : "save_task"),
    ).toHaveLength(1);
    await app.restart();
    const task = await call("get_task", { id });
    if (step) expect(task.steps).toMatchObject([{ title: "核对" }]);
    else if (rule) expect(task.recurrence.interval).toBe(2);
    else expect(task.priority).toBe("important");
  });
}

test("快速新增用键盘补完半填日期后保留完整日期并保存", async ({ app }) => {
  const { page } = app;
  const form = quick(page),
    title = form.getByLabel("添加待办");
  await title.fill("键盘补日期");
  const date = form.getByLabel("计划日期");
  await date.focus();
  await page.keyboard.press("ArrowUp");
  await title.focus();
  expect(await date.evaluate((el) => el.validity.badInput)).toBe(true);
  await date.focus();
  for (const key of ["ArrowRight", "ArrowUp", "ArrowRight", "ArrowUp"])
    await page.keyboard.press(key);
  const completed = await date.inputValue();
  expect(completed).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  await title.press("Enter");
  await expect(page.locator(".task-content")).toHaveText(/键盘补日期/);
  await app.restart();
  expect((await app.call("snapshot")).tasks).toMatchObject([
    { planned_date: completed },
  ]);
});
