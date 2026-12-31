import { reviewedList, test, expect } from "./fixture.mjs";
import { refreshDuringInput, useEnglish } from "./input-refresh.mjs";

async function open(app, step, english = false) {
  const { page, call } = app;
  const list = await call("create_list", { name: "原清单" });
  const task = await call("save_task", {
    task: { title: "首次编辑", list_id: list.id },
  });
  if (english) await useEnglish(page);
  await page.reload();
  await page.locator(".task-content").filter({ hasText: task.title }).click();
  const dialog = page.getByRole("dialog");
  const button = (name) => dialog.getByRole("button", { name, exact: true });
  const choice = button(english ? "List" : "所属清单");
  await expect(choice).toHaveText(list.name);
  await dialog
    .locator("summary")
    .filter({
      hasText: step ? "任务步骤" : english ? "Recurrence" : "重复任务",
    })
    .click();
  const rename = (name = "新清单") =>
    call("rename_list", { id: list.id, name });
  return {
    task,
    dialog,
    rename,
    button,
    choice,
    review: button(english ? "Confirm current task" : "确认当前任务"),
    save: button(
      step ? "添加" : english ? "Save recurrence rule" : "保存重复规则",
    ),
    op: step ? "add_step" : "set_recurrence",
  };
}

async function reviewAndSave(app, view, list, expected) {
  const {
    task: { id, version },
    dialog,
    review,
    save,
    op,
  } = view;
  const before = await app.call("history", { id });
  // Try the actual command on an unprotected build, so an absent warning
  // alone cannot stand in for evidence of an unintended write.
  if (await save.isEnabled()) {
    const sent = app.observeReply(op, (input) => input.id === id);
    await save.click();
    await sent;
  } else await save.evaluate((button) => button.click());
  const stored = await app.call("get_task", { id });
  expect({
    writes: app.requests(op).length,
    steps: stored.steps.map((s) => s.title),
    interval: stored.recurrence?.interval,
  }).toEqual({ writes: 0, steps: [], interval: undefined });
  await expect(save).toBeDisabled();
  await expect(
    dialog.getByRole("status").filter({ hasText: /当前任务|Current task/ }),
  ).toContainText(list.name);
  await review.click();
  await expect(save).toBeEnabled();
  expect(app.requests(op)).toEqual([]);
  expect(app.requests("save_task")).toEqual([]);
  expect(await app.call("history", { id })).toEqual(before);
  const sent = app.observeReply(op, (input) => input.id === id);
  await save.click();
  await sent;
  expect(app.requests(op)).toMatchObject([
    { id, expected_version: version, expected_list_version: list.version },
  ]);
  await app.restart();
  expect(await app.call("get_task", { id })).toMatchObject(expected);
  expect((await app.call("history", { id })).events).toHaveLength(
    before.events.length + 1,
  );
}

for (const step of [true, false]) {
  for (const phase of ["input", "keyup"]) {
    test(`首次修改${step ? "步骤" : "重复间隔"}时收到清单改名 · ${phase}`, async ({
      app,
    }) => {
      const view = await open(app, step);
      const { dialog, button } = view;
      const field = step
        ? dialog.getByLabel("步骤名称")
        : dialog.getByRole("spinbutton");
      const list = await view.rename();
      await refreshDuringInput(app, field, "workspace_meta", phase);
      await field.press(step ? "k" : "ArrowUp");
      const entered = step ? "k" : "2";
      await expect(field).toHaveAttribute("data-native-input", entered);
      await expect(button("所属清单")).toHaveText(list.name);
      await expect(field).toHaveValue(entered);
      await reviewAndSave(
        app,
        view,
        list,
        step
          ? { steps: [{ title: entered }] }
          : { recurrence: { interval: 2 } },
      );
    });
  }
}

for (const composition of [false, true]) {
  test(`清单在${composition ? "组合输入" : "整段插入"}首个步骤时改名，其他独立入口也须核对`, async ({
    app,
  }) => {
    const view = await open(app, true);
    const { button, dialog } = view;
    await dialog.locator("summary").filter({ hasText: "附件" }).click();
    const field = dialog.getByLabel("步骤名称");
    const list = await view.rename();
    await refreshDuringInput(app, field);
    const text = "核对材料";
    if (composition) {
      const session = await app.page.context().newCDPSession(app.page);
      await session.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
      await session.send("Input.insertText", { text });
    } else await app.page.keyboard.insertText(text);
    await expect(field).toHaveAttribute("data-native-input", text);
    await expect(field).toHaveValue(text);
    await expect(button("所属清单")).toHaveText(list.name);
    await expect(button("选择文件…")).toBeDisabled();
    await button("选择文件…").evaluate((el) => el.click());
    expect(app.requests("add_attachment")).toHaveLength(0);
    await reviewAndSave(app, view, list, { steps: [{ title: text }] });
  });
}

for (const field of ["频率", "起始日期", "规则时区"]) {
  test(`首次选择${field}时收到清单改名，须按所见目标核对`, async ({ app }) => {
    const view = await open(app, false, field === "频率");
    const { dialog, button } = view;
    const list = await view.rename();
    let changed;
    if (field === "规则时区") {
      const zone = button(field);
      await zone.click();
      await dialog.getByLabel("搜索选项").fill("UTC");
      const utc = dialog.getByRole("radio", { name: "UTC", exact: true });
      await refreshDuringInput(app, utc);
      await utc.press("Space");
      await expect(zone).toHaveText("UTC");
      changed = { timezone: "UTC" };
    } else {
      const control = dialog.getByLabel(field === "频率" ? "Frequency" : field);
      const initial = await control.inputValue();
      await refreshDuringInput(app, control);
      await control.press(field === "频率" ? "d" : "ArrowUp");
      const entered = await control.getAttribute("data-native-input");
      expect(entered).toBeTruthy();
      expect(entered).not.toBe(initial);
      await expect(control).toHaveValue(entered);
      changed = field === "频率" ? { frequency: "daily" } : { start: entered };
    }
    await expect(view.choice).toHaveText(list.name);
    await reviewAndSave(app, view, list, { recurrence: changed });
  });
}

test("首次半填结束日时清单改名，补全后仍要核对，再改名须再确认", async ({
  app,
}) => {
  const view = await open(app, false);
  const end = view.dialog.getByLabel("结束日期（可选）");
  const list = await view.rename();
  await refreshDuringInput(app, end, "workspace_meta", "keyup");
  await end.press("1");
  expect(await end.evaluate((el) => el.validity.badInput)).toBe(true);
  await expect(view.button("所属清单")).toHaveText(list.name);
  await end.fill("2099-12-25");
  await expect(view.save).toBeDisabled();
  await view.review.click();
  await expect(view.save).toBeEnabled();
  const latest = await view.rename("另一个名字");
  await app.notify();
  await expect(view.button("所属清单")).toHaveText(latest.name);
  await expect(end).toHaveValue("2099-12-25");
  await reviewAndSave(app, view, latest, {
    recurrence: { until: "2099-12-25" },
  });
});

test("清空步骤后名称始终可见，改名后首次输入遇到无关刷新可以直接添加", async ({
  app,
}) => {
  const view = await open(app, true);
  const step = view.dialog.getByLabel("步骤名称");
  await step.fill("放弃内容");
  await step.clear();
  const list = await view.rename();
  await app.notify();
  await expect(view.button("所属清单")).toHaveText(list.name);
  await refreshDuringInput(app, step);
  await step.press("n");
  await expect(step).toHaveAttribute("data-native-input", "n");
  await expect(step).toHaveValue("n");
  await expect(view.review).toHaveCount(0);
  const saved = app.observeReply(view.op);
  await view.save.click();
  await saved;
  expect(app.requests(view.op)).toEqual([
    {
      id: view.task.id,
      title: "n",
      expected_version: view.task.version,
      ...(await app.owner()),
      ...reviewedList(list, true),
      expected_list_version: list.version,
    },
  ]);
  await app.restart();
  expect(
    (await app.call("get_task", { id: view.task.id })).steps,
  ).toMatchObject([{ title: "n" }]);
});

test("选择另一清单的原生单选期间收到改名，不能把被遮住的真实归属当作已核对", async ({
  app,
}) => {
  const other = await app.call("create_list", { name: "手选清单" });
  const view = await open(app, true);
  await view.choice.click();
  const field = view.dialog.getByRole("radio", { name: other.name });
  const list = await view.rename();
  await refreshDuringInput(app, field);
  await field.press("Space");
  await expect(view.choice).toHaveText(other.name);
  await expect(
    app.page.locator('[data-nav="list/' + list.id + '"]'),
  ).toHaveText(list.name);
  const title = "仍属于原任务";
  await view.dialog.getByLabel("步骤名称").fill(title);
  await reviewAndSave(app, view, list, {
    list_id: list.id,
    steps: [{ title }],
  });
});

for (const kind of [
  "新建清单",
  "新增标签",
  "完整日期",
  "半填日期",
  "搜索选项",
]) {
  test(`首笔独立输入与清单改名同时到达 · ${kind}`, async ({ app }) => {
    await app.page.clock.setFixedTime(new Date("2026-12-01T05:00:00Z"));
    const view = await open(app, false);
    const { dialog, button, choice } = view;
    const date = kind.endsWith("日期");
    const search = kind === "搜索选项";
    if (!date) {
      await button(kind === "新建清单" ? "所属清单" : "标签").click();
      if (!search) await button(kind).click();
    }
    const field = date
      ? dialog.getByLabel("生成实例至")
      : dialog.getByRole("textbox", { name: kind, exact: true });
    const list = await view.rename();
    await refreshDuringInput(app, field);
    await field.press(
      date ? (kind === "完整日期" ? "ArrowDown" : "Backspace") : "k",
    );
    const native = await field.getAttribute("data-native-input");
    if (kind === "完整日期") {
      expect(native).toMatch(/^\d{4}-\d\d-\d\d$/);
      expect(native).not.toBe("2026-12-01");
    } else expect(native).toBe(date ? "" : "k");
    await expect(choice).toHaveText(list.name);
    await expect(field).toHaveValue(native);
    expect(await field.evaluate((n) => n.validity.badInput)).toBe(
      kind === "半填日期",
    );
    if (!date) await field.press("Escape");
    if (search) {
      await expect(view.review).toHaveCount(0);
      const sent = app.observeReply(view.op);
      await view.save.click();
      await sent;
      expect(app.requests(view.op)).toMatchObject([
        { id: view.task.id, expected_list_version: list.version },
      ]);
      await app.restart();
      expect(
        (await app.call("get_task", { id: view.task.id })).recurrence.interval,
      ).toBe(1);
    } else {
      await reviewAndSave(app, view, list, {
        list_id: list.id,
        recurrence: { interval: 1 },
      });
    }
    const data = await app.call("snapshot");
    expect(data.lists.map((row) => row.id).sort()).toEqual(
      ["inbox", list.id].sort(),
    );
    expect(data.tags).toEqual([]);
  });
}
