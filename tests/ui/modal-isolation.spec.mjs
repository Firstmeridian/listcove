import { test, expect, hold, jump, quick } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });

for (const detail of [false, true]) {
  test(
    (detail ? "打开详情" : "快速新增") +
      "时从应用菜单打开关于，点击关闭或按 Esc 均可继续编辑未确认的标签",
    async ({ app }) => {
      const { page, call } = app;
      if (detail) {
        await call("save_task", { task: { title: "原任务" } });
        await page.reload();
        await page.locator(".task-content").click();
      } else {
        await page.locator("#quick-title").fill("草稿");
      }
      const form = detail ? page.getByRole("dialog") : quick(page);
      if (!detail) await button(form, "更多").click();
      const tags = button(form, "标签");
      await tags.click();
      await button(form, "新增标签").click();
      const name = form.getByRole("textbox", { name: "新增标签" });
      await name.fill("继续输入");
      const about = page.getByRole("dialog", { name: "关于 ListCove" });
      for (const click of [true, false]) {
        expect(
          await page.evaluate(() => window.listcoveNotify("show-about")),
        ).toBe(1);
        await expect(button(about, "关闭")).toBeFocused();
        if (click) await button(about, "关闭").click();
        else await page.keyboard.press("Escape");
        await expect(about).toHaveCount(0);
        await expect(name).toBeFocused();
        await expect(name).toHaveValue("继续输入");
      }
      await page.keyboard.type("123");
      await page.keyboard.press("Enter");
      await expect(tags).toHaveText("继续输入123");
      expect(app.requests("save_task")).toHaveLength(0);
      expect((await call("snapshot")).tags).toHaveLength(0);

      // Pointer events in the same layer still dismiss the appropriate UI.
      await tags.click();
      // The right-hand tags picker overlaps the centre at compact widths.
      await form.getByLabel("备注").click({ position: { x: 12, y: 12 } });
      await expect(tags).toHaveAttribute("aria-expanded", "false");
      if (!detail) {
        await page.locator("main h1").click();
        await expect(form.getByLabel("备注")).toBeHidden();
        await page.locator("#quick-title").click();
        await expect(tags).toHaveText("继续输入123");
      }
    },
  );
}

const regainFocus = (page) =>
  page.evaluate(() => window.dispatchEvent(new Event("focus")));

for (const revised of [false, true]) {
  test(
    "按住测试通知时跨过一次完整核对 · " +
      (revised ? "关后再开仍须取消" : "原版本保持可用"),
    async ({ app }) => {
      const { page, call } = app;
      await call("test_enable_local_reminders");
      await jump(page, "settings");
      const target = button(page, "测试通知");
      const original = await call("reminder_state");
      const release = await hold(page, target);
      const pending = app.holdNextReply("reminder_state");
      try {
        if (revised) {
          await call("test_enable_local_reminders", { enabled: false });
          await call("test_enable_local_reminders");
        }
        await regainFocus(page);
        const current = await pending.received;
        expect(current.enabled).toBe(true);
        expect(current.revision !== original.revision).toBe(revised);
        await expect(target).toHaveAttribute("aria-disabled", "true");
      } finally {
        pending.release();
      }
      await pending.delivered;
      await expect(target).toBeEnabled();
      await release();
      if (revised) {
        await expect(page.getByText(/本次操作未执行/)).toBeVisible();
        expect(app.requests("reminder_test")).toHaveLength(0);
      } else {
        // The driver has no OS notification service. This error confirms
        // that exactly one request reached the host with the right revision.
        await expect(page.getByRole("alert")).toContainText(
          "no notification service",
        );
        expect(app.requests("reminder_test")).toEqual([
          {
            ...(await app.owner()),
            expected_revision: original.revision,
          },
        ]);
      }
      expect(app.requests("reminder_set")).toHaveLength(0);
    },
  );
}

test("窗口重新聚焦后核对提醒，保留键盘焦点且只允许在核对后操作", async ({
  app,
}) => {
  const { page, call } = app;
  await call("test_enable_local_reminders");
  await jump(page, "settings");
  const toggle = page.getByLabel("启用此设备提醒");
  const notify = button(page, "测试通知");
  await expect(toggle).toBeChecked();
  await toggle.focus();
  const pending = app.holdNextReply("reminder_state");
  try {
    await regainFocus(page);
    await pending.received;
    await expect(toggle).toBeDisabled();
    await expect(toggle).toBeFocused();
    await page.keyboard.press("Space");
    await expect(toggle).toBeChecked();
    await expect(notify).toBeDisabled();
    await notify.evaluate((el) => el.click());
    expect(app.requests("reminder_set")).toHaveLength(0);
    expect(app.requests("reminder_test")).toHaveLength(0);
    await expect(page.getByText(/本次操作未执行/)).toHaveCount(0);
    await page.keyboard.down("Space");
  } finally {
    pending.release();
  }
  await pending.delivered;
  await expect(toggle).toBeEnabled();
  await expect(toggle).toBeFocused();
  // Releasing a press that began while unavailable cannot cause a write.
  await page.keyboard.up("Space");
  await expect(
    page.getByRole("status").filter({ hasText: "本次操作未执行" }),
  ).toBeVisible();
  expect(app.requests("reminder_set")).toHaveLength(0);
  // Unchanged settings on both sides of the press allow a normal action.
  await page.keyboard.down("Space");
  const read = app.observeReply("reminder_state");
  await regainFocus(page);
  await read;
  await expect(toggle).toBeEnabled();
  await page.keyboard.up("Space");
  await expect(toggle).not.toBeChecked();
  expect(app.requests("reminder_set")).toHaveLength(1);
  await app.restart();
  expect((await call("reminder_state")).enabled).toBe(false);
});

test("提醒核对期间移焦不被抢回，按下到松开间开关改变时不反向写入", async ({
  app,
}) => {
  const { page, call } = app;
  await call("test_enable_local_reminders");
  await jump(page, "settings");
  const toggle = page.getByLabel("启用此设备提醒");
  const notify = button(page, "测试通知");
  await expect(toggle).toBeChecked();
  await toggle.focus();
  const pending = app.holdNextReply("reminder_state");
  try {
    await regainFocus(page);
    await pending.received;
    await expect(toggle).toBeDisabled();
    await page.keyboard.press("Tab");
    await expect(notify).toBeFocused();
  } finally {
    pending.release();
  }
  await pending.delivered;
  await expect(notify).toBeEnabled();
  await expect(notify).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toBeFocused();
  await page.keyboard.down("Space");
  await call("test_enable_local_reminders", { enabled: false });
  await regainFocus(page);
  await expect(toggle).not.toBeChecked();
  await page.keyboard.up("Space");
  await expect(
    page.getByRole("status").filter({ hasText: "本次操作未执行" }),
  ).toBeVisible();
  await expect(toggle).not.toBeChecked();
  expect(app.requests("reminder_set")).toHaveLength(0);
  expect((await call("reminder_state")).enabled).toBe(false);
});
