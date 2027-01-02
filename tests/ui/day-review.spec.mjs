import { test, expect, jump } from "./fixture.mjs";
import { useEnglish } from "./input-refresh.mjs";

for (const [width, height, english] of [
  [390, 660, false],
  [340, 360, true],
  [720, 615, false],
  [1040, 760, true],
]) {
  test(`选日带出首项，刷新不抢滚动 · ${width}`, async ({ app }) => {
    const { page, call } = app;
    await page.clock.setFixedTime(new Date("2027-01-02T13:00:00Z"));
    await call("save_task", {
      task: { title: "Day A", planned_date: "2027-01-04" },
    });
    if (english) await useEnglish(page);
    await page.reload();
    await jump(page, "calendar");
    await page.setViewportSize({ width, height });
    const panel = page.locator(".calendar .panel");
    const day = page.locator("#day-2027-01-04");
    const first = panel.locator(".calendar-task");
    await expect(day).toHaveAccessibleName(/ · 1$/);
    const requests = app.requests("search_tasks").length;
    await day.click();
    await expect(first).toHaveText("Day A");
    await expect(panel.locator("h2")).toBeInViewport({ ratio: 1 });
    await expect(first).toBeInViewport({ ratio: 1 });
    expect(app.requests("search_tasks")).toHaveLength(requests);
    await page.locator("main").evaluate((e) => (e.scrollTop = 0));
    await app.notify();
    await expect(first).toBeEnabled();
    await expect(page.locator("main")).toHaveJSProperty("scrollTop", 0);
    await day.click();
    await expect(first).toBeInViewport({ ratio: 1 });
    await first.click();
    await expect(page.locator("#detail-title")).toHaveValue("Day A");
    await page.keyboard.press("Escape");
    await expect(first).toBeFocused();
    if (width <= 720) {
      await panel
        .getByRole("button", {
          name: english ? "Back to selected date" : "返回所选日期",
        })
        .click();
      await expect(day).toBeFocused();
      await expect(day).toBeInViewport({ ratio: 1 });
    }
  });
}
test("历史并列当前值和原提醒，按本机时区显示，恢复后只改提醒", async ({
  app,
}) => {
  const { page, call } = app;
  const original = { at: "2027-01-05T03:30:00Z", timezone: "Asia/Hong_Kong" };
  const { id } = await call("save_task", {
    task: { title: "时刻", reminder: original },
  });
  const initial = (await call("history", { id })).events[0];
  await call("update_task", {
    id,
    notes: "保留",
    reminder: { ...original, at: "2027-01-05T05:30:00Z" },
  });
  await page.reload();
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog");
  await d.getByText("历史与字段恢复", { exact: true }).click();
  await d
    .getByRole("combobox", { name: "变更记录", exact: true })
    .selectOption(initial.id);
  await d
    .getByRole("combobox", { name: "字段", exact: true })
    .selectOption("reminder");
  await expect(d.locator("pre")).toContainText("11:30");
  await expect(d.locator(".history-current")).toContainText("13:30");
  await d.getByText("原始记录", { exact: true }).click();
  await expect(d.locator(".history-facts")).toContainText(original.at);
  await d.getByRole("button", { name: "恢复此字段", exact: true }).click();
  await expect(d).toHaveCount(0);
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject({
    reminder: original,
    notes: "保留",
  });
});

test("短窗键盘选月初时焦点随已滚出视口的日期进入当天，Tab 可继续新增", async ({
  app,
}) => {
  const { page } = app;
  await page.clock.setFixedTime(new Date("2027-01-02T13:00:00Z"));
  await page.reload();
  await jump(page, "calendar");
  await page.setViewportSize({ width: 340, height: 360 });
  const day = page.locator("#day-2027-01-01");
  await expect(day).toHaveAccessibleName(/ · 0$/);
  await day.press("Enter");
  const heading = page.locator(".calendar .panel h2");
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Tab");
  const add = page.locator(".calendar .panel .section-heading button");
  await expect(add).toBeFocused();
  await add.press("Enter");
  await expect(
    page.getByRole("dialog").getByLabel("计划日期", { exact: true }),
  ).toHaveValue("2027-01-01");
  await page.keyboard.press("Escape");
  await expect(add).toBeFocused();
  const bar = page.locator(".calendar-bar");
  await bar.getByRole("button", { name: "下个月" }).click();
  await bar.getByRole("button", { name: "今天" }).press("Enter");
  await expect(heading).toHaveText("2027年1月2日");
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport({ ratio: 1 });
});
