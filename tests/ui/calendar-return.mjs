import { expect, jump } from "./fixture.mjs";

export async function saveCalendarNote(app, { midnight = false } = {}) {
  const { page, call } = app;
  const day = "2026-11-30";
  const today = midnight ? "2026-12-01" : day;
  const todayLabel = midnight ? "2026年12月1日" : "2026年11月30日";
  await page.clock.setFixedTime(new Date("2026-11-30T15:59:00Z"));
  const list = await call("create_list", { name: "日历清单" });
  const task = { title: "月末安排", planned_date: day, list_id: list.id };
  const { id, version } = await call("save_task", { task });
  await page.reload();
  await expect(page.locator(".eyeline")).toHaveText("2026年11月30日");
  await jump(page, "calendar");
  const panel = page.locator(".calendar .panel");
  const entryId = `calendar-planned-${day}-${id}`;
  const entry = panel.locator("#" + entryId);
  const dialog = page.getByRole("dialog");
  await expect(entry).toHaveText(task.title);
  await entry.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel("计划日期")).toHaveValue(day);
  await expect(
    dialog.getByRole("button", { name: "所属清单", exact: true }),
  ).toContainText(list.name);
  const notes = "只改了备注";
  await dialog.getByLabel("备注").fill(notes);

  if (midnight) {
    // Refocusing refreshes both the clock and the workspace. Let this read
    // finish before intercepting the refresh caused by the save.
    const refocus = app.observeReply("workspace_meta");
    await page.clock.setFixedTime(new Date("2026-11-30T16:01:00Z"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await refocus;
    await expect(page.locator(".eyeline")).toHaveText(todayLabel);
    await expect(panel).toHaveAttribute("aria-busy", "false");
    await expect(entry).toBeVisible();
  }

  const save = app.holdNextReply(
    "save_task",
    (input) => input.id === id && input.task.notes === notes,
  );
  const refresh = app.holdNextReply("workspace_meta");
  const priorReads = app.requests("search_tasks").length;
  const month = app.holdNextReply(
    "search_tasks",
    (query) =>
      query.dimension === "planned" &&
      query.from === "2026-11-01" &&
      query.to === day &&
      query.today === today &&
      query.timezone === "Asia/Hong_Kong",
  );
  const expected = { ...task, id, notes };
  try {
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    const receipt = await save.received;
    expect(app.requests("save_task")).toMatchObject([
      { id, expected_version: version, task: { notes } },
    ]);
    expect(receipt).toMatchObject(expected);
    expect(receipt.version).toEqual(expect.any(String));
    expect(receipt.version).not.toBe(version);
    expected.version = receipt.version;
    save.release();

    // The original entry may briefly have focus before its query is invalidated.
    expect((await refresh.received).revision).toEqual(
      (await call("workspace_meta")).revision,
    );
    await expect(dialog).toHaveCount(0);
    await expect(entry).toBeFocused();
    refresh.release();

    const { tasks } = await month.received;
    expect(tasks).toMatchObject([expected]);
    await expect(panel).toHaveAttribute("aria-busy", "true");
    // Old rows can be absent, hidden, disabled or inside an inert container.
    await expect(
      panel.locator(".calendar-task:enabled:visible:not([inert], [inert] *)"),
    ).toHaveCount(0);
  } finally {
    save.release();
    refresh.release();
    month.release();
  }

  await expect(panel).toHaveAttribute("aria-busy", "false");
  await expect(page.locator(".eyeline")).toHaveText(todayLabel);
  await expect(page.locator(".day[aria-pressed=true]")).toHaveAttribute(
    "id",
    "day-" + day,
  );
  await expect(page.getByLabel("日期维度", { exact: true })).toHaveValue(
    "planned",
  );
  await expect(entry).toBeVisible();
  await expect(entry).toBeEnabled();
  const focused = await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => {
          const active = document.activeElement;
          resolve(active.id || active.tagName);
        }),
      ),
  );
  expect(app.requests("search_tasks").slice(priorReads)).toHaveLength(1);
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject(expected);
  expect(focused).toBe(entryId);
}
