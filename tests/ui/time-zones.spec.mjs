import { test, expect, jump } from "./fixture.mjs";
import { saveCalendarNote } from "./calendar-return.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";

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
    await page.clock.setFixedTime(new Date("2026-12-10T20:30:00Z"));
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
    await expect(dialog(page)).toContainText("仍按纽约时间保存");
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
    await expect(page.locator(".eyeline")).toHaveText("2026年12月11日");
    await expect(alarm).toHaveAccessibleName("提醒时间");
    await switchZone("America/New_York");
    await expect(page.locator(".eyeline")).toHaveText("2026年12月10日");
    await expect(dialog(page)).not.toContainText("时区已改变");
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
    await expect(
      dialog(page).getByRole("button", { name: "重试" }),
    ).toHaveCount(0);
    expect((await call("get_task", { id: task.id })).version).toBe(
      task.version,
    );
    await alarm.fill("2026-11-01T01:45");
    await expect(dialog(page).getByRole("alert")).toHaveCount(0);
    await expect(deadline.locator("../..")).toContainText("UTC-05:00");
    await expect(alarm.locator("../..")).toContainText("UTC-04:00");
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
    await expect(page.locator(".calendar-task")).toHaveText(
      task.title + " · 00:30",
    );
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

async function setZone(page, zone, label = zone) {
  await jump(page, "settings");
  const picker = page.getByRole("button", { name: "显示时区" });
  await picker.click();
  const search = page.getByRole("textbox", { name: "搜索选项" });
  await search.fill(zone);
  await page.getByRole("radio", { name: label, exact: true }).click();
  await expect(picker).toHaveText(label);
}

test("切换本机时区后今天、日历、统计和编辑器一致，重启不改原始时刻", async ({
  app,
}) => {
  const { page, call } = app;
  await page.clock.setFixedTime(new Date("2026-11-30T23:30:00Z"));
  const stamp = { at: "2026-11-30T23:30:31Z", timezone: "UTC" };
  const {
    tasks: [task],
  } = await call("create_tasks", {
    tasks: [
      { title: "时区边界", due: stamp, reminder: stamp },
      { title: "明日", planned_date: "2026-12-01" },
    ],
  });
  await page.reload();
  await jump(page, "today");
  await expect(row(page, "明日")).toBeVisible();
  await setZone(page, "Africa/Casablanca", "卡萨布兰卡");
  await expect(page.locator(".eyeline")).toContainText("2026年11月30日");
  await jump(page, "stats");
  await page.getByLabel("统计范围").selectOption("true");
  await expect(page.locator(".metrics strong").first()).toHaveText("1");
  await expect(page.locator("main")).not.toContainText("Africa/Casablanca");
  const help = page.getByRole("button", { name: "这些数字如何统计？" });
  await help.hover();
  await expect(page.getByRole("tooltip")).toContainText("按卡萨布兰卡时间统计");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await jump(page, "today");
  await expect(row(page, "时区边界")).toContainText("11月30日 23:30");
  await expect(row(page, "明日")).toHaveCount(0);
  await calendar(page, "2026-11-30");
  await expect(page.locator(".calendar-task")).toHaveText("时区边界 · 23:30");
  await page.locator(".calendar-task").click();
  const d = dialog(page);
  await expect(d.getByLabel("提醒时间", { exact: true })).toHaveValue(
    "2026-11-30T23:30",
  );
  await d.getByLabel("备注").fill("仅编辑备注");
  await save(page);
  await expect(d).toHaveCount(0);
  await app.restart();
  await expect(page.locator(".calendar-task")).toHaveText("时区边界 · 23:30");
  expect(await call("get_task", { id: task.id })).toMatchObject({
    notes: "仅编辑备注",
    due: stamp,
    reminder: stamp,
  });
  await jump(page, "settings");
  await page.getByRole("button", { name: "显示时区" }).click();
  await page.getByRole("radio", { name: /跟随系统/ }).click();
  await expect(page.locator(".eyeline")).toHaveText("2026年12月1日");
  await jump(page, "today");
  await expect(row(page, "明日")).toBeVisible();
});

test("快速新增和日历均可指定具体截止与提醒，切换设置保留已有时刻草稿", async ({
  app,
}) => {
  const { page, call } = app;
  const q = page.locator(".composer");
  await setZone(page, "New York", "纽约");
  await jump(page, "all");
  await q.locator("#quick-title").fill("快速时刻");
  await q.getByRole("button", { name: "更多", exact: true }).click();
  await q.getByLabel("截止类型").selectOption("time");
  await q.locator("#quick-due").fill("2026-12-10T15:00");
  await q.getByLabel("提醒时间", { exact: true }).fill("2026-12-10T14:30");
  await setZone(page, "UTC");
  await expect(page.locator(".eyeline")).not.toContainText("UTC");
  await jump(page, "all");
  await q.locator("#quick-title").click();
  await expect(q.getByLabel("提醒时间", { exact: true })).toHaveValue(
    "2026-12-10T14:30",
  );
  await expect(q).toContainText("显示时区已改变");
  await expect(q).toContainText("仍按纽约时间保存");
  await q.getByRole("button", { name: "保存", exact: true }).click();
  await expect(row(page, "快速时刻")).toContainText("20:00");
  const task = (await call("snapshot")).tasks[0];
  expect(task).toMatchObject({
    due: { at: "2026-12-10T20:00:00.000Z", timezone: "America/New_York" },
    reminder: { at: "2026-12-10T19:30:00.000Z", timezone: "America/New_York" },
  });
  await calendar(page, "2026-12-10");
  await page.getByRole("button", { name: "添加任务", exact: true }).click();
  const d = dialog(page);
  await d.locator("#detail-title").fill("日历时刻");
  await expect(d.locator("#detail-due")).toHaveValue("2026-12-10");
  await d.getByLabel("截止类型").selectOption("time");
  await save(page);
  await expect(d.getByRole("alert")).toContainText("截止时刻");
  await d.locator("#detail-due").fill("2026-12-10T16:00");
  await d.getByLabel("提醒时间", { exact: true }).fill("2026-12-10T15:30");
  await save(page);
  await expect(d).toHaveCount(0);
  await app.restart();
  await expect(page.locator(".calendar-task")).toHaveCount(2);
  expect(
    (await call("snapshot")).tasks.find((t) => t.title === "日历时刻"),
  ).toMatchObject({
    due: { at: "2026-12-10T16:00:00.000Z", timezone: "UTC" },
    reminder: { at: "2026-12-10T15:30:00.000Z", timezone: "UTC" },
  });
});

test("截止类型来回切换保留改过的日期与时分，清空不恢复旧值", async ({
  app,
}) => {
  const { page, call } = app;
  const task = await call("save_task", {
    task: {
      title: "改期",
      due: { at: "2026-11-30T05:30:00Z", timezone: "UTC" },
    },
  });
  await page.reload();
  await row(page, task.title).click();
  const d = dialog(page),
    type = d.getByLabel("截止类型"),
    due = d.locator("#detail-due");
  await type.selectOption("date");
  await expect(due).toHaveValue("2026-11-30");
  await due.fill("2026-12-01");
  await type.selectOption("time");
  await expect(due).toHaveValue("2026-12-01T13:30");
  await save(page);
  await expect(d).toHaveCount(0);
  expect((await call("get_task", { id: task.id })).due.at).toBe(
    "2026-12-01T05:30:00.000Z",
  );
  await row(page, task.title).click();
  await due.fill("");
  await type.selectOption("date");
  await expect(due).toHaveValue("");
  await type.selectOption("time");
  await expect(due).toHaveValue("");
});

test("快速新增切回日期并清空后，隐藏的时分不再锁定旧清单", async ({ app }) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "新清单" });
  await page.reload();
  const title = page.locator("#quick-title");
  await title.focus();
  const mode = page.locator(".composer").getByLabel("截止类型");
  await mode.selectOption("time");
  const due = page.locator("#quick-due");
  await due.fill("2026-11-30T23:00");
  await mode.selectOption("date");
  await due.fill("");
  await jump(page, "list/" + list.id);
  await title.fill("新计划");
  await expect(
    page.locator(".composer").getByRole("button", { name: "所属清单" }),
  ).toHaveText("新清单");
  await title.press("Enter");
  await expect(row(page, "新计划")).toHaveCount(1);
  expect((await call("snapshot")).tasks[0]).toMatchObject({
    list_id: list.id,
    due: null,
  });
});

test("常用城市可扩展和跨语言搜索，旧别名仍可精确选择且不重复加载", async ({
  app,
}) => {
  const { page } = app;
  await page.evaluate(() => {
    const native = window.__TAURI_INTERNALS__.invoke;
    window.zoneLoads = 0;
    window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      if (args?.op === "list_timezones") window.zoneLoads++;
      return native(cmd, args);
    };
  });
  await jump(page, "settings");
  const picker = page.getByRole("button", { name: "显示时区" });
  await expect(picker).toHaveText("跟随系统（香港）");
  await picker.click();
  const all = page.getByRole("button", { name: "查看全部城市" });
  await expect(all).toBeVisible();
  const options = page.getByRole("radio");
  expect(await options.count()).toBeLessThan(40);
  await expect(page.locator(".pick-options")).not.toContainText("Asia/");
  await all.click();
  expect(await options.count()).toBeGreaterThan(350);
  await expect(
    page.getByRole("radio", { name: "利马", exact: true }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("radio", { name: "纽约", exact: true }),
  ).toHaveCount(1);
  const search = page.getByRole("textbox", { name: "搜索选项" });
  await search.fill("加德满都");
  await page.getByRole("radio", { name: "加德满都", exact: true }).click();
  const selected = () =>
    page.evaluate(
      () => JSON.parse(localStorage.getItem("listcove.preferences")).timezone,
    );
  await expect.poll(selected).toBe("Asia/Kathmandu");
  await expect(page.locator(".eyeline")).not.toContainText("Asia/");
  await picker.click();
  await search.fill("Asia/Katmandu");
  await expect(options).toHaveCount(1);
  await options.click();
  await expect.poll(selected).toBe("Asia/Katmandu");
  await expect(picker).toHaveText("加德满都");
  await picker.click();
  await expect(
    page.getByRole("radio", { name: "加德满都", exact: true }),
  ).toBeChecked();
  expect(await selected()).toBe("Asia/Katmandu");
  await search.fill("Beijing");
  await page.getByRole("radio", { name: "北京 / 上海", exact: true }).click();
  await expect.poll(selected).toBe("Asia/Shanghai");
  await page.getByLabel("界面语言").selectOption("en");
  await expect(
    page.getByRole("button", { name: "Display time zone" }),
  ).toHaveText("Beijing / Shanghai");
  expect(await page.evaluate(() => window.zoneLoads)).toBe(1);
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Display time zone" }),
  ).toHaveText("Beijing / Shanghai");
  expect(await selected()).toBe("Asia/Shanghai");
});

test("规则使用固定城市，重启和修改显示时区不改变已存规则", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "出差报告" } });
  await page.reload();
  const open = async () => {
    await row(page, "出差报告").click();
    await dialog(page).getByText("重复任务", { exact: true }).click();
  };
  await open();
  const button = dialog(page).getByRole("button", { name: "规则时区" });
  await expect(button).toHaveText("香港");
  await button.click();
  await expect(
    dialog(page).getByRole("radio", { name: /跟随系统/ }),
  ).toHaveCount(0);
  await dialog(page).getByRole("textbox", { name: "搜索选项" }).fill("伦敦");
  await dialog(page).getByRole("radio", { name: "伦敦", exact: true }).click();
  const saving = app.holdNextReply("set_recurrence");
  try {
    await dialog(page)
      .getByRole("button", { name: "保存重复规则", exact: true })
      .click();
    await saving.received;
    expect((await call("get_task", { id })).recurrence.timezone).toBe(
      "Europe/London",
    );
    // Rust has committed, but the editor still owns an in-flight save.
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toBeVisible();
  } finally {
    saving.release();
  }
  await expect(dialog(page)).toContainText("本机已保存");
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await setZone(page, "东京", "东京");
  await app.restart();
  await jump(page, "all");
  await open();
  await expect(button).toHaveText("伦敦");
  expect((await call("get_task", { id })).recurrence.timezone).toBe(
    "Europe/London",
  );
});

test("旧 WebView 不支持列举时区时仍能选择城市，目录读取失败可重试", async ({
  app,
}) => {
  const { page } = app;
  await page.evaluate(() => {
    Object.defineProperty(Intl, "supportedValuesOf", { value: undefined });
    const native = window.__TAURI_INTERNALS__.invoke;
    let fail = true;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (args?.op === "list_timezones" && fail) {
        fail = false;
        throw Error("temporary failure");
      }
      return native(cmd, args);
    };
  });
  await jump(page, "settings");
  const picker = page.getByRole("button", { name: "显示时区" });
  await picker.click();
  await expect(page.getByRole("alert")).toContainText("时区列表加载失败");
  await page.keyboard.press("Escape");
  await picker.click();
  await page.getByRole("radio", { name: "东京", exact: true }).click();
  await expect(picker).toHaveText("东京");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("切换时区在途时保留新标题，收到回执后才可输入截止时刻、提醒和保存", async ({
  app,
}) => {
  const { page, call } = app;
  const q = page.locator(".composer");
  const hold = app.holdNextReply(
    "desktop_clock",
    (input) => input.timezone === "UTC",
  );
  const alarm = q.locator("#quick-reminder");
  const title = q.locator("#quick-title");
  const mode = q.getByLabel("截止类型");
  const submit = q.getByRole("button", { name: "保存", exact: true });
  try {
    await setZone(page, "UTC");
    await hold.received;
    await jump(page, "calendar");
    await expect(page.locator(".calendar")).toHaveAttribute("inert", "");
    await jump(page, "stats");
    await page.getByLabel("统计范围").selectOption("true");
    await expect(page.getByText("当前筛选没有匹配的任务")).toHaveCount(0);
    await expect(page.locator(".metrics")).toHaveCount(0);
    await jump(page, "data");
    await page
      .getByRole("combobox", { name: "范围", exact: true })
      .selectOption("filter");
    await expect(page.getByText("当前筛选没有匹配的任务")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "预览范围" })).toBeDisabled();
    await jump(page, "all");
    await expect(page.locator(".tasks")).toHaveAttribute("inert", "");
    await title.fill("切换时区中的任务");
    await q.getByRole("button", { name: "更多", exact: true }).click();
    await expect(alarm).toBeDisabled();
    await expect(mode).toBeDisabled();
    await expect(submit).toBeDisabled();
    await title.press("Enter");
    expect((await call("snapshot")).tasks).toEqual([]);
  } finally {
    hold.release();
  }
  await expect(title).toHaveValue("切换时区中的任务");
  await mode.selectOption("time");
  await q.locator("#quick-due").fill("2027-01-19T17:00");
  await alarm.fill("2027-01-19T16:30");
  await submit.click();
  await expect(row(page, "切换时区中的任务")).toBeVisible();
  await app.restart();
  expect((await call("snapshot")).tasks[0]).toMatchObject({
    reminder: { at: "2027-01-19T16:30:00.000Z", timezone: "UTC" },
    due: { at: "2027-01-19T17:00:00.000Z", timezone: "UTC" },
  });
});

test("切换时区失败可重试，保留原有草稿的值和输入时区", async ({ app }) => {
  const { page, call } = app;
  const q = page.locator(".composer");
  const title = q.locator("#quick-title");
  const alarm = q.locator("#quick-reminder");
  await title.fill("已有提醒草稿");
  await q.getByRole("button", { name: "更多", exact: true }).click();
  await alarm.fill("2027-01-19T16:30");
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    let fail = true;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (
        fail &&
        args?.op === "desktop_clock" &&
        args.input.timezone === "UTC"
      ) {
        fail = false;
        throw Error("test-clock");
      }
      return invoke(cmd, args);
    };
  });
  await setZone(page, "UTC");
  await expect(page.getByRole("alert")).toContainText("无法切换时区");
  await jump(page, "all");
  await title.click();
  await expect(alarm).toHaveValue("2027-01-19T16:30");
  await expect(alarm).toBeDisabled();
  const hold = app.holdNextReply(
    "desktop_clock",
    (input) => input.timezone === "UTC",
  );
  try {
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await hold.received;
    await title.click();
    await expect(alarm).toBeDisabled();
    await expect(page.getByText(/正在切换时区/)).toHaveCount(1);
  } finally {
    hold.release();
  }
  await title.click();
  await expect(q).toContainText("仍按香港时间保存");
  await expect(alarm).toHaveValue("2027-01-19T16:30");
  await q.getByRole("button", { name: "保存", exact: true }).click();
  await expect(row(page, "已有提醒草稿")).toBeVisible();
  expect((await call("snapshot")).tasks[0].reminder).toEqual({
    at: "2027-01-19T08:30:00.000Z",
    timezone: "Asia/Hong_Kong",
  });
});

test("连续切换时区时迟到的旧回执不会解锁新输入", async ({ app }) => {
  const { page, call } = app;
  const first = app.holdNextReply(
    "desktop_clock",
    (input) => input.timezone === "UTC",
  );
  let second;
  try {
    await setZone(page, "UTC");
    await first.received;
    second = app.holdNextReply(
      "desktop_clock",
      (input) => input.timezone === "Asia/Tokyo",
    );
    await setZone(page, "东京");
    await second.received;
    first.release();
    await jump(page, "all");
    await page.locator("#quick-title").fill("东京任务");
    await page
      .locator(".composer")
      .getByRole("button", { name: "更多", exact: true })
      .click();
    await expect(page.locator("#quick-reminder")).toBeDisabled();
  } finally {
    first.release();
    second?.release();
  }
  await page.locator("#quick-reminder").fill("2027-01-19T16:30");
  await page
    .locator(".composer")
    .getByRole("button", { name: "保存", exact: true })
    .click();
  await expect(row(page, "东京任务")).toBeVisible();
  expect((await call("snapshot")).tasks[0].reminder).toEqual({
    at: "2027-01-19T07:30:00.000Z",
    timezone: "Asia/Tokyo",
  });
});

test.describe("System time zone changes in a detail dialog", () => {
  test.use({ timezoneId: "" });
  test("详情首读未返回就切换时区，旧的今天范围不得打开已移出的任务", async ({
    app,
  }) => {
    const { page, call } = app;
    await page.clock.setFixedTime(new Date("2026-11-30T23:30:00Z"));
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setTimezoneOverride", {
      timezoneId: "Asia/Hong_Kong",
    });
    await call("save_task", {
      task: { title: "跨日", planned_date: "2026-12-01" },
    });
    await page.reload();
    await jump(page, "today");
    const detail = app.holdNextReply("get_task");
    const clock = app.holdNextReply(
      "desktop_clock",
      (input) => input.timezone === "UTC",
    );
    try {
      await row(page, "跨日").click();
      await detail.received;
      await session.send("Emulation.setTimezoneOverride", {
        timezoneId: "UTC",
      });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await clock.received;
      await expect(dialog(page).getByText(/正在切换时区/)).toBeVisible();
      detail.release();
    } finally {
      detail.release();
      clock.release();
    }
    await expect(page.getByRole("alert")).toContainText("任务已移出当前范围");
    await expect(dialog(page)).toHaveCount(0);
    await expect(row(page, "跨日")).toHaveCount(0);
  });

  test("系统切换时区在途时详情保留输入，重复规则的默认日期和城市在生效后更新", async ({
    app,
  }) => {
    const { page, call } = app;
    await page.clock.setFixedTime(new Date("2026-11-30T23:30:00Z"));
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setTimezoneOverride", {
      timezoneId: "Asia/Hong_Kong",
    });
    const { id } = await call("save_task", { task: { title: "时钟切换" } });
    await page.reload();
    await row(page, "时钟切换").click();
    const d = dialog(page);
    await d.getByLabel("备注").fill("保留输入");
    await d.getByText("重复任务", { exact: true }).click();
    const through = d.getByLabel("生成实例至");
    await expect(through).toHaveValue("2026-12-01");
    const hold = app.holdNextReply(
      "desktop_clock",
      (input) => input.timezone === "UTC",
    );
    try {
      await session.send("Emulation.setTimezoneOverride", {
        timezoneId: "UTC",
      });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await hold.received;
      await expect(d.getByLabel("提醒时间")).toBeDisabled();
      await expect(d.getByLabel("间隔")).toBeDisabled();
      await expect(d.getByText(/正在切换时区/)).toBeVisible();
    } finally {
      hold.release();
    }
    await expect(d.getByLabel("备注")).toHaveValue("保留输入");
    await expect(d.getByRole("button", { name: "规则时区" })).toHaveText("UTC");
    await expect(through).toHaveValue("2026-11-30");
    await d.getByLabel("提醒时间").fill("2027-01-19T16:30");
    await save(page);
    await expect(d).toHaveCount(0);
    expect(await call("get_task", { id })).toMatchObject({
      notes: "保留输入",
      reminder: { at: "2027-01-19T16:30:00.000Z", timezone: "UTC" },
    });
  });
});

test("截止和提醒换算失败可分别原位重试，不重放写入或沿用迟到结果", async ({
  app,
}) => {
  const { page, call } = app;
  const q = page.locator(".composer"),
    title = q.locator("#quick-title"),
    due = q.locator("#quick-due"),
    reminder = q.locator("#quick-reminder");
  const submit = q.getByRole("button", { name: "保存", exact: true });
  await title.fill("换算重试");
  await q.getByRole("button", { name: "更多", exact: true }).click();
  await q.getByLabel("截止类型").selectOption("time");
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.timeReads = [];
    window.writes = 0;
    window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      if (args?.op === "resolve_editor_time")
        window.timeReads.push(args.input.local);
      if (args?.op === "save_task") window.writes++;
      return invoke(cmd, args);
    };
  });
  const dueTime = "2027-01-19T17:30",
    reminderTime = "2027-01-19T16:30";
  const retry = (input) =>
    input.locator("../..").getByRole("button", { name: "重试", exact: true });
  app.failNextRead("resolve_editor_time");
  await due.fill(dueTime);
  await expect(retry(due)).toBeVisible();
  app.failNextRead("resolve_editor_time");
  await reminder.fill(reminderTime);
  await expect(retry(reminder)).toBeVisible();
  await title.press("Enter");
  await expect(submit).toBeDisabled();
  await retry(reminder).click();
  await expect(retry(reminder)).toHaveCount(0);
  await expect(retry(due)).toBeVisible();
  await expect(reminder).toHaveValue(reminderTime);
  const held = app.holdNextReply(
    "resolve_editor_time",
    (i) => i.local === dueTime,
  );
  try {
    await retry(due).click();
    await held.received;
    await expect(submit).toBeDisabled();
    await expect(due).toHaveValue(dueTime);
    await due.fill("2027-01-19T18:00");
    await expect(submit).toBeEnabled();
  } finally {
    held.release();
  }
  await expect(q.getByRole("alert")).toHaveCount(0);
  expect(await page.evaluate(() => [window.timeReads, window.writes])).toEqual([
    [dueTime, reminderTime, reminderTime, dueTime, "2027-01-19T18:00"],
    0,
  ]);
  expect((await call("snapshot")).tasks).toHaveLength(0);
  await submit.click();
  await expect(row(page, "换算重试")).toBeVisible();
  expect(await page.evaluate(() => window.writes)).toBe(1);
  await app.restart();
  expect((await call("snapshot")).tasks[0]).toMatchObject({
    due: { at: "2027-01-19T10:00:00.000Z", timezone: "Asia/Hong_Kong" },
    reminder: { at: "2027-01-19T08:30:00.000Z", timezone: "Asia/Hong_Kong" },
  });
});

test("跨月换区在途首次进入日历，确认后按新日期查询、预填和保存", async ({
  app,
}) => {
  const { page, call } = app;
  await page.clock.setFixedTime(new Date("2026-11-30T23:30:00Z"));
  await call("save_task", {
    task: { title: "月末", planned_date: "2026-11-30" },
  });
  await page.reload();
  await expect(page.locator(".eyeline")).toHaveText("2026年12月1日");
  const held = app.holdNextReply("desktop_clock", (i) => i.timezone === "UTC");
  try {
    await setZone(page, "UTC");
    await held.received;
    await jump(page, "calendar");
    await expect(page.locator(".calendar")).toHaveAttribute("inert", "");
    expect(
      await page.evaluate(() => [
        localStorage.getItem("listcove.month"),
        localStorage.getItem("listcove.calendar.day"),
      ]),
    ).toEqual([null, null]);
  } finally {
    held.release();
  }
  await expect(page.locator(".eyeline")).toHaveText("2026年11月30日");
  const selected = page.locator(".day[aria-pressed=true]");
  await expect(selected).toHaveAttribute("id", "day-2026-11-30");
  await expect(page.locator(".calendar-task")).toHaveText("月末");
  await page.getByRole("button", { name: "添加任务", exact: true }).click();
  await expect(dialog(page).getByLabel("计划日期")).toHaveValue("2026-11-30");
  await dialog(page).locator("#detail-title").fill("换区后新增");
  await save(page);
  await expect(dialog(page)).toHaveCount(0);
  await app.restart();
  await expect(selected).toHaveAttribute("id", "day-2026-11-30");
  expect(
    (await call("snapshot")).tasks.find((t) => t.title === "换区后新增")
      .planned_date,
  ).toBe("2026-11-30");
});

test("日历自动日期在换区途中切走仍约束当前筛选，手选日和无日期保持不变", async ({
  app,
}) => {
  const { page, call } = app;
  await page.clock.setFixedTime(new Date("2026-11-30T23:30:00Z"));
  await call("create_tasks", {
    tasks: [
      { title: "UTC 当天", planned_date: "2026-11-30" },
      { title: "香港当天", planned_date: "2026-12-01" },
      { title: "香港另一条", planned_date: "2026-12-01" },
    ],
  });
  await page.reload();
  await jump(page, "calendar");
  await expect(page.locator(".calendar-task")).toHaveCount(2);
  const held = app.holdNextReply("desktop_clock", (i) => i.timezone === "UTC");
  try {
    await setZone(page, "UTC");
    await held.received;
    await jump(page, "calendar");
    await expect(page.locator(".calendar")).toHaveAttribute("inert", "");
    await jump(page, "stats");
    await page.getByLabel("统计范围").selectOption("true");
    await expect(page.locator(".metrics")).toHaveCount(0);
  } finally {
    held.release();
  }
  await expect(page.locator(".metrics strong").first()).toHaveText("1");
  await jump(page, "data");
  await app.restart();
  await page
    .getByRole("combobox", { name: "范围", exact: true })
    .selectOption("filter");
  await page.getByRole("button", { name: "预览范围" }).click();
  app.files.save = path.join(app.directory, "today.json");
  await page.getByRole("button", { name: "保存 JSON…" }).click();
  await expect(page.locator("main").getByRole("status")).toContainText(
    "today.json",
  );
  const exported = JSON.parse(await readFile(app.files.save, "utf8"));
  expect(exported.tasks.map((t) => t.title)).toEqual(["UTC 当天"]);
  await jump(page, "calendar");
  await expect(page.locator(".calendar-task")).toHaveText("UTC 当天");
  await page.locator("#day-2026-11-30").click();
  await setZone(page, "香港");
  await jump(page, "calendar");
  await expect(page.locator(".eyeline")).toHaveText("2026年12月1日");
  await expect(page.locator("#day-2026-11-30")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.locator("#day-undated").click();
  await setZone(page, "UTC");
  await app.restart();
  await jump(page, "calendar");
  await expect(page.locator("#day-undated")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("日历中跨午夜只改备注，刷新结束后仍选原日并聚焦原任务", async ({
  app,
}) => {
  await saveCalendarNote(app, { midnight: true });
});

for (const existing of [true, false]) {
  test(`日历自动日期跨午夜后随时钟更新，${existing ? "打开任务再取消" : "当天新增再保存"}时保留操作日`, async ({
    app,
  }) => {
    const { page, call } = app;
    const refocusAt = async (utc) => {
      await page.clock.setFixedTime(new Date(utc));
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    };
    await page.clock.setFixedTime(new Date("2026-11-29T15:59:00Z"));
    if (existing) {
      await call("save_task", {
        task: { title: "月末安排", planned_date: "2026-11-30" },
      });
    }
    await page.reload();
    await jump(page, "calendar");
    const selected = page.locator(".day[aria-pressed=true]");
    await expect(selected).toHaveAttribute("id", "day-2026-11-29");
    await refocusAt("2026-11-30T15:59:00Z");
    await expect(selected).toHaveAttribute("id", "day-2026-11-30");

    const entry = existing
      ? page.locator(".calendar-task")
      : page.getByRole("button", { name: "添加任务", exact: true });
    await entry.click();
    await expect(dialog(page).getByLabel("计划日期")).toHaveValue("2026-11-30");
    if (!existing) await dialog(page).locator("#detail-title").fill("月末安排");
    await refocusAt("2026-11-30T16:01:00Z");
    await expect(page.locator(".eyeline")).toHaveText("2026年12月1日");
    if (existing) {
      await dialog(page)
        .getByRole("button", { name: "取消", exact: true })
        .click();
    } else {
      await save(page);
    }
    await expect(dialog(page)).toHaveCount(0);
    await expect(selected).toHaveAttribute("id", "day-2026-11-30");
    await expect(page.locator(".calendar-task")).toHaveText("月末安排");
    await expect(entry).toBeFocused();
  });
}

for (const local of [true, false]) {
  test(
    "跨日读时钟失败再" + (local ? "原位重试" : "窗口刷新") + "时不回填旧日期",
    async ({ app }) => {
      const { page, call } = app;
      const title = page.locator("#quick-title");
      const plan = page.locator(".composer").getByLabel("计划日期");
      const focus = () =>
        page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.clock.setFixedTime(new Date("2027-01-02T04:00:00Z"));
      await page.reload();
      await jump(page, "today");
      await title.focus();
      await expect(plan).toHaveValue("2027-01-02");
      await page.clock.setFixedTime(new Date("2027-01-03T04:00:00Z"));
      app.failNextRead("desktop_clock");
      await focus();
      const error = page
        .getByRole("alert")
        .filter({ hasText: "无法更新本机日期" });
      await expect(error).toBeVisible();
      await expect(plan).toHaveValue("");
      const held = app.holdNextReply("desktop_clock");
      try {
        if (local) await error.getByRole("button", { name: "重试" }).click();
        else await focus();
        await held.received;
        await title.fill("核对中录入");
        expect.soft(await plan.inputValue()).toBe("");
        expect(app.requests("save_task")).toEqual([]);
      } finally {
        held.release();
      }
      await expect(page.locator(".eyeline")).toHaveText("2027年1月3日");
      await expect(error).toHaveCount(0);
      expect.soft(await plan.inputValue()).toBe("");
      if (!local) await page.getByRole("button", { name: /使用今天/ }).click();
      const first = app.observeReply("save_task");
      await title.press("Enter");
      const saved = await first;
      const expected = local ? null : "2027-01-03";
      expect.soft(saved.planned_date).toBe(expected);
      await expect(title).toHaveValue("");
      await expect(plan).toHaveValue("2027-01-03");
      await title.fill("核对后录入");
      await title.press("Enter");
      await expect(title).toHaveValue("");
      expect
        .soft(app.requests("save_task").map((x) => x.task.planned_date))
        .toEqual([expected, "2027-01-03"]);
      await app.restart();
      expect((await call("get_task", { id: saved.id })).planned_date).toBe(
        expected,
      );
      const tasks = (await call("snapshot")).tasks;
      expect(tasks).toHaveLength(2);
      expect(tasks.find((x) => x.id !== saved.id)).toMatchObject({
        title: "核对后录入",
        planned_date: "2027-01-03",
      });
    },
  );
}

test("时钟回执中的不存在日期不进入页眉、计划预填或提交", async ({ app }) => {
  const { page, call } = app;
  await page.clock.setFixedTime(new Date("2028-02-29T04:00:00Z"));
  await page.reload();
  await jump(page, "today");
  const title = page.locator("#quick-title");
  const plan = page.locator(".composer").getByLabel("计划日期");
  await title.focus();
  await expect(plan).toHaveValue("2028-02-29");
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      const reply = await invoke(cmd, args);
      if (args?.op !== "desktop_clock") return reply;
      window.__TAURI_INTERNALS__.invoke = invoke;
      return { ...reply, day: "2027-02-29" };
    };
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.locator(".eyeline, [role=alert]")).toHaveText([
    "2028年2月29日",
    /无法更新本机日期/,
  ]);
  await expect(plan).toHaveValue("");
  await title.fill("不猜日期");
  const saved = app.observeReply("save_task");
  await title.press("Enter");
  const task = await saved;
  expect(task.planned_date).toBeNull();
  expect(app.requests("save_task").map((x) => x.task.planned_date)).toEqual([
    null,
  ]);
  await page.getByRole("alert").getByRole("button", { name: "重试" }).click();
  await title.focus();
  await expect(plan).toHaveValue("2028-02-29");
  expect((await call("get_task", { id: task.id })).planned_date).toBeNull();
});
