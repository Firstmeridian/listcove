import { test, expect, jump } from "./fixture.mjs";

const toggle = (page) => page.getByLabel("启用此设备提醒");
async function switchTo(page, enabled) {
  await toggle(page).click();
  await expect(toggle(page)).toBeChecked({ checked: enabled });
  await expect(toggle(page)).toBeEnabled();
}

for (const newer of [true, false]) {
  test(
    newer
      ? "切页后已启用再关闭提醒，早先发起的旧决定不能重新开启"
      : "切页后只改无关任务，迟到的启用提醒仍有效并更新当前设置",
    async ({ app }) => {
      const { page, call } = app;
      await jump(page, "settings");
      const pending = app.holdNextRequest("reminder_set");
      try {
        await toggle(page).click();
        await pending.received;
        await jump(page, "all");
        await jump(page, "settings");
        await expect(toggle(page)).toBeEnabled();
        if (newer) {
          await switchTo(page, true);
          await switchTo(page, false);
        } else {
          await call("save_task", { task: { title: "无关编辑" } });
        }
        expect((await call("reminder_state")).enabled).toBe(false);
      } finally {
        pending.release();
      }
      if (newer)
        await expect(pending.delivered).rejects.toThrow("reminder_changed");
      else expect((await pending.delivered).enabled).toBe(true);
      await expect(toggle(page)).toBeChecked({ checked: !newer });
      expect((await call("reminder_state")).enabled).toBe(!newer);
      expect(app.requests("reminder_set")).toHaveLength(newer ? 3 : 1);
      await app.restart();
      expect((await call("reminder_state")).enabled).toBe(!newer);
    },
  );
}

test("并发开关决定使旧测试通知失效，核对后才接受新的操作", async ({ app }) => {
  const { page, call } = app;
  await call("test_enable_local_reminders");
  const other = await app.openWindow();
  await jump(page, "settings");
  await jump(other, "settings");
  const testButton = page.getByRole("button", { name: "测试通知" });
  const held = app.holdNextRequest("reminder_test");
  try {
    await testButton.click();
    await held.received;
    await switchTo(other, false);
    await expect(toggle(page)).not.toBeChecked();
    await switchTo(other, true);
    await expect(toggle(page)).toBeChecked();
  } finally {
    held.release();
  }
  await expect(held.delivered).rejects.toThrow("reminder_changed");
  await expect(page.getByRole("alert")).toContainText("提醒设置已更改");
  await expect(testButton).toBeEnabled();
  await switchTo(page, false);
  await expect(toggle(other)).not.toBeChecked();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(app.requests("reminder_test")).toHaveLength(1);
});
