import { join } from "node:path";
import { test, expect, jump, hold } from "./fixture.mjs";

const before = "2026-11-30",
  after = "2026-12-01";
const active = (page) => page.locator(".day[aria-pressed=true]");
const add = (page) =>
  page.getByRole("button", { name: "添加任务", exact: true });

async function begin(page, dim) {
  await page.clock.setFixedTime(new Date("2026-11-30T15:59:57Z"));
  await page.reload();
  await jump(page, "calendar");
  if (dim === "due")
    await page.getByLabel("日期维度", { exact: true }).selectOption("due");
  await expect(active(page)).toHaveAttribute("id", "day-" + before);
}
async function midnight(page) {
  await page.clock.setFixedTime(new Date("2026-11-30T16:00:02Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(".eyeline")).toHaveText("2026年12月1日");
}
async function checkAndSave(app, dim, day) {
  const { page, call } = app;
  const dlg = page.getByRole("dialog");
  await expect(dlg).toBeVisible();
  const field = dlg.locator(
    dim === "due" ? "#detail-due" : "[data-time-field=planned_date]",
  );
  expect(await field.inputValue()).toBe(day);
  await dlg.locator("#detail-title").fill("按下时选日");
  const saved = app.observeReply("save_task");
  await dlg.getByRole("button", { name: "保存", exact: true }).click();
  await saved;
  expect(app.requests("save_task")).toHaveLength(1);
  await expect(dlg).toHaveCount(0);
  await expect(active(page)).toHaveAttribute("id", "day-" + day);
  await app.restart();
  const result = (await call("snapshot")).tasks.filter(
    (row) => row.title === "按下时选日",
  );
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject(
    dim === "due"
      ? { due: { date: day }, planned_date: null }
      : { planned_date: day, due: null },
  );
}

for (const dim of ["planned", "due"])
  for (const mode of ["空格", "鼠标", "手选", "打开后", "跨月后按下"]) {
    test("日历新增按下时所见日期 · " + dim + " · " + mode, async ({ app }) => {
      const { page } = app;
      await begin(page, dim);
      if (mode === "手选") await active(page).click();
      if (mode === "跨月后按下") await midnight(page);
      const release = await hold(page, add(page), mode !== "鼠标");
      if (mode === "打开后") {
        await release();
        await expect(page.getByRole("dialog")).toBeVisible();
      }
      if (mode !== "跨月后按下") await midnight(page);
      if (mode === "空格" || mode === "鼠标") {
        // A gesture alone does not pin the calendar's automatic filter.
        await expect(active(page)).toHaveAttribute("id", "day-" + after);
        expect(await page.getByRole("dialog").count()).toBe(0);
      }
      if (mode !== "打开后") await release();
      await checkAndSave(app, dim, mode === "跨月后按下" ? after : before);
    });
  }

for (const mode of [
  "移出",
  "失焦",
  "鼠标失焦",
  "指针取消",
  "Escape",
  "维度往返",
  "换库",
]) {
  test("取消日历新增不固定日期 · " + mode, async ({ app }) => {
    const { page, call } = app;
    const backup = { path: join(app.directory, "fresh.lcb") };
    if (mode === "换库") {
      await call("create_list", { name: "恢复的清单" });
      await call("backup", backup);
      await app.restart(true);
    }
    await begin(page, "planned");
    const mouse = ["移出", "鼠标失焦", "指针取消"].includes(mode);
    const release = await hold(page, add(page), !mouse);
    if (mode === "移出") await page.mouse.move(5, 5);
    if (mode === "失焦")
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    if (mode === "鼠标失焦") await page.locator("#day-undated").focus();
    if (mode === "指针取消") {
      // A synthetic cancellation with a trailing physical release is
      // stronger than relying on the browser to suppress the click.
      await add(page).dispatchEvent("pointercancel");
    }
    if (mode === "Escape") await page.keyboard.press("Escape");
    if (mode === "维度往返") {
      for (const next of ["due", "planned"]) {
        await page.getByLabel("日期维度", { exact: true }).selectOption(next);
        await expect(page.getByLabel("日期维度", { exact: true })).toHaveValue(
          next,
        );
      }
    }
    if (mode === "换库") {
      await call("restore_backup", backup);
      await app.notify();
      await expect(
        page.locator("[data-nav]").filter({ hasText: "恢复的清单" }),
      ).toBeVisible();
    }
    await release();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(await page.getByRole("dialog").count()).toBe(0);
    if (mode === "维度往返" || mode === "换库") {
      await expect(
        page.getByRole("status").filter({ hasText: "操作期间内容已更新" }),
      ).toBeVisible();
    }
    await midnight(page);
    await expect(active(page)).toHaveAttribute("id", "day-" + after);
    expect(await page.getByRole("dialog").count()).toBe(0);
    expect(app.requests("save_task")).toHaveLength(0);
    // Assistive technologies can activate a button without a prior press.
    if (mouse) await add(page).evaluate((button) => button.click());
    else await add(page).press("Enter");
    await checkAndSave(app, "planned", after);
  });
}
