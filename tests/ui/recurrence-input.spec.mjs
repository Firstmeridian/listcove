import { test, expect } from "./fixture.mjs";
import { refreshDuringInput, useEnglish } from "./input-refresh.mjs";

const rule = {
  frequency: "daily",
  interval: 1,
  start: "2027-01-01",
  until: "2027-01-02",
  timezone: "Asia/Hong_Kong",
};

async function openRule(app, { english = false, until = rule.until } = {}) {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "系列" } });
  await call("set_recurrence", { id, ...rule, until });
  if (english) await useEnglish(page);
  await page.reload();
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByText(english ? "Recurrence" : "重复任务", { exact: true })
    .click();
  const save = dialog.getByRole("button", {
    name: english ? "Save recurrence rule" : "保存重复规则",
  });
  const generate = dialog.getByRole("button", {
    name: "生成实例",
    exact: true,
  });
  const commit = async (changes) => {
    const receipt = app.observeReply(
      "set_recurrence",
      (input) => input.id === id,
    );
    await save.click();
    await receipt;
    expect(app.requests("set_recurrence")).toMatchObject([
      { id, ...rule, until, ...changes },
    ]);
    await app.restart();
    expect((await call("get_task", { id })).recurrence).toMatchObject({
      ...rule,
      until,
      ...changes,
    });
  };
  return { dialog, id, save, generate, commit };
}

test("逐键输入重复间隔与整段插入相同，越界值或非整数不会变成合法整数", async ({
  app,
}) => {
  const { dialog, save, generate, commit } = await openRule(app);
  const interval = dialog.getByLabel("间隔");
  for (const text of ["1e03", "1e-02", "1e02"]) {
    await interval.selectText();
    await app.page.keyboard.insertText(text);
    const valid = text === "1e02";
    expect(Number(await interval.inputValue())).toBe(Number(text));
    expect(await save.isEnabled()).toBe(valid);
    await interval.selectText();
    await app.page.keyboard.type(text);
    expect(Number(await interval.inputValue())).toBe(Number(text));
    expect(await save.isEnabled()).toBe(valid);
    await expect(generate).toBeDisabled();
  }
  await commit({ interval: 100 });
});

test("重复间隔不能靠浮点舍入通过整数校验，允许前导零与末尾零", async ({
  app,
}) => {
  const { dialog, save, commit } = await openRule(app);
  const field = dialog.getByLabel("间隔");
  for (const text of [
    "365.0000000000000001",
    "1.0000000000000001",
    "001.200e1",
  ]) {
    await field.selectText();
    await app.page.keyboard.insertText(text);
    expect(await save.isEnabled()).toBe(text === "001.200e1");
  }
  await commit({ interval: 12 });
});

test("半填的起止日与生成截止日不能提交，补全或明确清空后按原意保存", async ({
  app,
}) => {
  const { dialog, save, generate, commit } = await openRule(app);
  for (const [label, button, complete] of [
    ["结束日期（可选）", save, rule.until],
    ["起始日期", save, rule.start],
    ["生成实例至", generate, "2027-01-04"],
  ]) {
    const field = dialog.getByLabel(label);
    await field.press("Backspace");
    expect(await field.evaluate((f) => f.validity.badInput)).toBe(true);
    await expect(button).toBeDisabled();
    await expect(generate).toBeDisabled();
    await field.fill(complete);
    await expect(generate).toBeEnabled();
  }
  expect(app.requests("generate_occurrences")).toHaveLength(0);
  const end = dialog.getByLabel("结束日期（可选）");
  await end.fill("");
  await end.press("1");
  await expect(save).toBeDisabled();
  await end.press("Backspace");
  await expect(save).toBeEnabled();
  await commit({ until: null });
});

test("空白结束日输入一段后，普通保存保留草稿，放弃规则时清空残留片段", async ({
  app,
}) => {
  const { dialog, save, id } = await openRule(app, { until: null });
  const end = dialog.getByLabel("结束日期（可选）");
  await dialog.getByLabel("备注").fill("保留");
  await end.press("1");
  await expect(save).toBeDisabled();
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog.getByText(/任务已保存。重复规则尚未保存/)).toBeVisible();
  expect(await end.evaluate((f) => f.validity.badInput)).toBe(true);
  await app.call("set_recurrence", {
    id,
    ...rule,
    frequency: "monthly",
    until: null,
  });
  await app.page.evaluate(() => window.listcoveNotify());
  await dialog.getByRole("button", { name: "放弃草稿并载入最新规则" }).click();
  await expect(dialog.getByLabel("频率")).toHaveValue("monthly");
  await expect(end).toHaveValue("");
  expect(await end.evaluate((f) => f.validity.badInput)).toBe(false);
  await expect(save).toBeEnabled();
  expect(app.requests("set_recurrence")).toHaveLength(0);
});

test("键盘切换重复频率时收到回执，保留原生选择并按该频率保存", async ({
  app,
}) => {
  const { dialog, commit } = await openRule(app, { english: true });
  const field = dialog.getByRole("combobox", { name: "Frequency" });
  await refreshDuringInput(app, field);
  await app.page.keyboard.press("w");
  await expect(field).toHaveAttribute("data-native-input", "weekly");
  await expect(
    app.page.locator(".task-content").filter({ hasText: "后台新增" }),
  ).toHaveCount(1);
  expect(await field.inputValue()).toBe("weekly");
  await commit({ frequency: "weekly" });
});

test("勾选已有步骤时收到回执，按原目标仅提交一次", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "核对" } });
  const {
    steps: [{ id: step_id }],
  } = await call("add_step", { id, title: "清点" });
  await page.reload();
  await page.locator(".task-content").click();
  await page.locator("summary").filter({ hasText: "任务步骤" }).click();
  const field = page.getByRole("checkbox", { name: "清点" });
  await refreshDuringInput(app, field);
  await field.click();
  await expect(field).toHaveAttribute("data-native-checked", "true");
  await expect(
    page.locator(".task-content").filter({ hasText: "后台新增" }),
  ).toHaveCount(1);
  await expect(field).toBeChecked();
  expect(app.requests("set_step")).toMatchObject([
    { id, step_id, completed: true },
  ]);
  await app.restart();
  expect((await call("get_task", { id })).steps).toMatchObject([
    { id: step_id, completed: true },
  ]);
});

for (const selected of ["frequency", "interval", "start", "until"]) {
  for (const phase of ["input", "keyup"]) {
    test(`重复规则第一次修改 ${selected} 时收到另一条规则 · ${phase}`, async ({
      app,
    }) => {
      const { dialog, id, save, generate } = await openRule(app, {
        english: true,
      });
      const fields = {
        frequency: dialog.getByRole("combobox", { name: "Frequency" }),
        interval: dialog.getByRole("spinbutton"),
        start: dialog.locator("details input[type=date]").nth(0),
        until: dialog.locator("details input[type=date]").nth(1),
      };
      const remote = {
        ...rule,
        start: "2027-05-10",
        until: "2027-10-01",
        frequency: "monthly",
        interval: 4,
      };
      await app.call("set_recurrence", { id, ...remote });
      const target = fields[selected];
      await refreshDuringInput(app, target, "get_task", phase);
      await target.press(selected === "frequency" ? "w" : "ArrowUp");
      const native = await target.getAttribute("data-native-input");
      expect(native).toBeTruthy();
      expect(native).not.toBe(String(rule[selected]));
      await expect(
        dialog.getByText(/The recurrence rule changed/),
      ).toBeVisible();
      await expect(save).toBeDisabled();
      for (const [name, field] of Object.entries(fields))
        await expect(field).toHaveValue(
          name === selected ? native : String(rule[name]),
        );
      await dialog
        .getByRole("button", { name: "Discard draft and load latest rule" })
        .click();
      for (const [name, field] of Object.entries(fields))
        await expect(field).toHaveValue(String(remote[name]));
      await expect(save).toBeEnabled();
      expect(app.requests("set_recurrence")).toHaveLength(0);
      await app.restart();
      expect((await app.call("get_task", { id })).recurrence).toMatchObject(
        remote,
      );
    });
  }
}

test("选择规则时区期间收到新规则，不把新时区拼入其他窗口的规则", async ({
  app,
}) => {
  const { page, call } = app;
  const { dialog, id, save } = await openRule(app);
  const zone = dialog.getByRole("button", { name: "规则时区" });
  await zone.click();
  await dialog.getByLabel("搜索选项").fill("UTC");
  const field = dialog.getByRole("radio", { name: "UTC", exact: true });
  await field.waitFor();
  await call("set_recurrence", {
    ...rule,
    id,
    interval: 4,
    timezone: "Asia/Tokyo",
  });
  await refreshDuringInput(app, field, "get_task");
  await field.press("Space");
  await expect(zone).toHaveText("UTC");
  await expect(dialog.getByText(/重复规则已更新/)).toBeVisible();
  await expect(dialog.getByLabel("间隔")).toHaveValue("1");
  await expect(save).toBeDisabled();
  await dialog.getByRole("button", { name: "放弃草稿并载入最新规则" }).click();
  await expect(dialog.getByLabel("间隔")).toHaveValue("4");
  await expect(save).toBeEnabled();
  expect(app.requests("set_recurrence")).toHaveLength(0);
});
