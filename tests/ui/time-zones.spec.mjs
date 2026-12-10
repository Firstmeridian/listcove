import { test, expect, jump } from "./fixture.mjs";

const dialog = (page) => page.getByRole("dialog");
const save = (page) =>
  dialog(page).getByRole("button", { name: "保存", exact: true }).click();
const row = (page, title) =>
  page.locator(".task-content").filter({ hasText: title });

async function calendar(page, date) {
  await page.evaluate((date) => {
    localStorage.setItem("listcove.month", JSON.stringify(date.slice(0, 7)));
    localStorage.setItem("listcove.calendar.day", JSON.stringify(date));
    localStorage.setItem("listcove.calendar.dimension", JSON.stringify("due"));
  }, date);
  await jump(page, "calendar");
}

test.describe("System time zone changes", () => {
  // This test owns the zone override so it can change during one session.
  test.use({ timezoneId: "" });

  test("跨时区保存仍按输入时的时区解释，空白时间随系统变化", async ({
    app,
  }) => {
    const { page, call } = app;
    const session = await page.context().newCDPSession(page);
    const switchZone = async (timezoneId) => {
      await session.send("Emulation.setTimezoneOverride", { timezoneId });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    };
    await switchZone("America/New_York");
    const stamp = { at: "2026-12-10T20:00:00Z", timezone: "UTC" };
    const {
      tasks: [timed, blank],
    } = await call("create_tasks", {
      tasks: [
        { title: "已设时间", due: stamp, reminder: stamp },
        { title: "空白时间" },
      ],
    });
    await page.reload();
    const alarm = dialog(page).getByLabel("提醒时间");
    await row(page, timed.title).click();
    await expect(alarm).toHaveValue("2026-12-10T15:00");
    const held = app.holdNextReply("resolve_editor_time");
    await alarm.fill("2026-12-10T15:15");
    await held.received;
    const submit = dialog(page).getByRole("button", {
      name: "保存",
      exact: true,
    });
    await expect(submit).toBeDisabled();
    await alarm.fill("2026-12-10T15:30");
    await expect(submit).toBeEnabled();
    held.release();
    await switchZone("Asia/Hong_Kong");
    await expect(dialog(page)).toContainText("系统时区已改变");
    await expect(alarm.locator("..")).toContainText("America/New_York");
    await save(page);
    await expect(dialog(page)).toHaveCount(0);
    await app.restart();
    await expect(row(page, timed.title)).toBeVisible();
    expect(await call("get_task", { id: timed.id })).toMatchObject({
      due: stamp,
      reminder: {
        at: "2026-12-10T20:30:00.000Z",
        timezone: "America/New_York",
      },
    });
    await row(page, timed.title).click();
    await expect(alarm).toHaveValue("2026-12-11T04:30");
    await dialog(page)
      .getByRole("button", { name: "取消", exact: true })
      .click();
    await row(page, blank.title).click();
    await expect(alarm.locator("..")).toContainText("Asia/Hong_Kong");
    await switchZone("America/New_York");
    await expect(alarm.locator("..")).toContainText("America/New_York");
    await alarm.fill("2026-12-10T15:30");
    await switchZone("Asia/Hong_Kong");
    await expect(dialog(page)).toContainText("系统时区已改变");
    await save(page);
    await expect(dialog(page)).toHaveCount(0);
    expect((await call("get_task", { id: blank.id })).reminder.at).toBe(
      "2026-12-10T20:30:00.000Z",
    );
  });
});
test.describe("America/New_York", () => {
  test.use({ timezoneId: "America/New_York" });

  test("夏令时缺口不写入，回拨时截止和提醒各自保留原偏移", async ({ app }) => {
    const { page, call } = app;
    const timezone = "America/New_York";
    const {
      tasks: [task],
    } = await call("create_tasks", {
      tasks: [
        {
          title: "重复小时",
          due: { at: "2026-11-01T06:30:00Z", timezone },
          reminder: { at: "2026-11-01T05:30:00Z", timezone },
        },
      ],
    });
    await page.reload();
    await row(page, task.title).click();
    const deadline = dialog(page).locator("#detail-due");
    const alarm = dialog(page).getByLabel("提醒时间");
    await expect(deadline).toHaveValue("2026-11-01T01:30");
    await expect(alarm).toHaveValue("2026-11-01T01:30");
    await deadline.fill("2026-11-01T01:45");
    await alarm.fill("2026-03-08T02:30");
    await save(page);
    await expect(dialog(page).getByRole("alert")).toContainText("不存在");
    expect((await call("get_task", { id: task.id })).version).toBe(
      task.version,
    );
    await alarm.fill("2026-11-01T01:45");
    await expect(deadline.locator("..")).toContainText("UTC-05:00");
    await expect(alarm.locator("..")).toContainText("UTC-04:00");
    await save(page);
    await expect(dialog(page)).toHaveCount(0);
    await app.restart();
    expect(await call("get_task", { id: task.id })).toMatchObject({
      due: { at: "2026-11-01T06:45:00.000Z", timezone },
      reminder: { at: "2026-11-01T05:45:00.000Z", timezone },
    });
  });
});

test.describe("Pacific/Apia", () => {
  test.use({ timezoneId: "Pacific/Apia" });
  test("跳过的纯日期仍有独立的列表、日历标题与读屏标签", async ({ app }) => {
    const { page, call } = app;
    const dates = ["2011-12-30", "2011-12-31"];
    await call("create_tasks", {
      tasks: dates.map((date) => ({
        title: date,
        planned_date: date,
        due: { date },
      })),
    });
    await page.reload();
    for (const date of dates)
      await expect(row(page, date)).toContainText(
        "截止 2011年12月" + date.slice(-2) + "日",
      );
    await calendar(page, dates[0]);
    for (const date of dates) {
      const day = page.locator("#day-" + date),
        label = "2011年12月" + date.slice(-2) + "日";
      await expect(day).toHaveAccessibleName(label + " · 1");
      await day.click();
      await expect(page.locator(".calendar .section-heading")).toContainText(
        label,
      );
      await expect(page.locator(".calendar-task")).toHaveText(date);
    }
  });
});

test.describe("Pacific/Kiritimati", () => {
  test.use({ timezoneId: "Pacific/Kiritimati" });
  test("跨年任务只按核心查询的当地日显示，即使 WebView 的时区规则不同", async ({
    app,
  }) => {
    const { page, call } = app;
    // Simulate the disagreement seen in WKWebView without depending on a
    // specific OS release or on a time-zone database remaining out of date.
    await page.addInitScript(() => {
      Intl.DateTimeFormat = new Proxy(Intl.DateTimeFormat, {
        construct(target, [locale, options]) {
          return new target(
            locale,
            options?.timeZone === "Pacific/Kiritimati"
              ? { ...options, timeZone: "UTC" }
              : options,
          );
        },
      });
    });
    const due = { at: "2026-12-31T10:30:00Z", timezone: "UTC" };
    const {
      tasks: [task],
    } = await call("create_tasks", { tasks: [{ title: "跨年时刻", due }] });
    await page.reload();
    await expect(row(page, task.title)).toContainText("截止 2027年1月1日");
    await calendar(page, "2026-12-31");
    await expect(
      page.locator(".calendar section[aria-busy=false]"),
    ).toBeVisible();
    await expect(page.locator(".calendar-task")).toHaveCount(0);
    await page.getByRole("button", { name: "下个月" }).click();
    await expect(page.locator("#day-2027-01-01 small")).toHaveText("1");
    await expect(page.locator(".calendar-task")).toHaveText(task.title);
    await page.locator(".calendar-task").click();
    await expect(dialog(page).locator("#detail-due")).toHaveValue(
      "2027-01-01T00:30",
    );
    expect((await call("get_task", { id: task.id })).due).toEqual(due);
    await expect(dialog(page)).toContainText(
      "按 UTC+14:00 保存，系统换算为 2026-12-31 10:30",
    );
    await dialog(page).getByLabel("提醒时间").fill("2027-01-01T00:45");
    await expect(dialog(page)).toContainText(
      "按 UTC+14:00 保存，系统换算为 2026-12-31 10:45",
    );
    await save(page);
    await expect(dialog(page)).toHaveCount(0);
    expect(await call("get_task", { id: task.id })).toMatchObject({
      due,
      reminder: {
        at: "2026-12-31T10:45:00.000Z",
        timezone: "Pacific/Kiritimati",
      },
    });
  });
});
