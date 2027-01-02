import { expect, jump } from "./fixture.mjs";

export const day = "2026-11-30";
export const notes = "只改了备注";
export const activeControl = (page) =>
  page.evaluate(
    () => document.activeElement.id || document.activeElement.tagName,
  );

export const november =
  (dimension = "planned", today = day) =>
  (query) =>
    query.dimension === dimension &&
    query.from === "2026-11-01" &&
    query.to === day &&
    query.today === today &&
    query.timezone === "Asia/Hong_Kong";

export async function expectNoActiveRows(panel) {
  // Old rows can be absent, hidden, disabled or inside an inert container.
  await expect(
    panel.locator(".calendar-task:enabled:visible:not([inert], [inert] *)"),
  ).toHaveCount(0);
}

export async function openCalendarTask(
  app,
  { dimension = "planned", undated = false, duplicate = false } = {},
) {
  const { page, call } = app;
  await page.clock.setFixedTime(new Date("2026-11-30T15:59:00Z"));
  const list = await call("create_list", { name: "日历清单" });
  const task = {
    title: "月末安排",
    planned_date: undated && dimension === "planned" ? null : day,
    due: !undated && dimension === "due" ? { date: day } : null,
    list_id: list.id,
  };
  const first = await call("save_task", { task });
  const twin = duplicate && (await call("save_task", { task }));
  await page.reload();
  await expect(page.locator(".eyeline")).toHaveText("2026年11月30日");
  await jump(page, "calendar");
  if (dimension !== "planned")
    await page.getByLabel("日期维度", { exact: true }).selectOption(dimension);
  if (undated) await page.locator("#day-undated").click();
  const panel = page.locator(".calendar .panel");
  const date = undated ? "undated" : day;
  const selected = page.locator("#day-" + date);
  await expect(selected).toHaveAttribute("aria-pressed", "true");
  const prefix = `calendar-${dimension}-${date}-`;
  // Deliberately open the second of two identical titles, even on a timestamp tie.
  const rows = panel.locator(".calendar-task");
  await expect(rows).toHaveCount(duplicate ? 2 : 1);
  const { id, version } =
    twin && (await rows.first().getAttribute("id")) === prefix + first.id
      ? twin
      : first;
  const entryId = prefix + id;
  const entry = panel.locator("#" + entryId);
  const dialog = page.getByRole("dialog");
  await expect(entry).toHaveText(
    duplicate
      ? task.title + " · " + list.name + " · #" + id.slice(-8)
      : task.title,
  );
  await entry.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel("计划日期")).toHaveValue(
    task.planned_date ?? "",
  );
  await expect(dialog.locator("#detail-due")).toHaveValue(task.due?.date ?? "");
  await expect(
    dialog.getByRole("button", { name: "所属清单", exact: true }),
  ).toContainText(list.name);
  await dialog.getByLabel("备注").fill(notes);
  const saveButton = dialog.getByRole("button", { name: "保存", exact: true });
  const expected = { ...task, id, notes };
  return {
    id,
    version,
    panel,
    entry,
    entryId,
    dialog,
    selected,
    saveButton,
    expected,
  };
}

export async function saveCalendarNote(app, { midnight = false } = {}) {
  const { page, call } = app;
  const { id, version, panel, entry, entryId, dialog, saveButton, expected } =
    await openCalendarTask(app);
  const today = midnight ? "2026-12-01" : day;
  const todayLabel = midnight ? "2026年12月1日" : "2026年11月30日";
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
  const month = app.holdNextReply("search_tasks", november("planned", today));
  try {
    await saveButton.click();
    const receipt = await save.received;
    expect(app.requests("save_task")).toMatchObject([
      { id, expected_version: version, task: { notes } },
    ]);
    expect(receipt).toMatchObject(expected);
    expect(receipt.version).toEqual(expect.any(String));
    expect(receipt.version).not.toBe(version);
    expected.version = receipt.version;
    save.release();

    // The opener can briefly have focus here. Only check the final focus
    // after the reply for the committed revision has reached the calendar.
    expect((await refresh.received).revision).toEqual(
      (await call("workspace_meta")).revision,
    );
    await expect(dialog).toHaveCount(0);
    refresh.release();

    const { tasks } = await month.received;
    expect(tasks).toMatchObject([expected]);
    await expect(panel).toHaveAttribute("aria-busy", "true");
    await expectNoActiveRows(panel);
  } finally {
    save.release();
    refresh.release();
    month.release();
  }

  await month.delivered;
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
  const focused = await activeControl(page);
  expect(app.requests("search_tasks").slice(priorReads)).toHaveLength(1);
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject(expected);
  expect(focused).toBe(entryId);
}
