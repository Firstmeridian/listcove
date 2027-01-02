import { test, expect, jump, hold } from "./fixture.mjs";
const point = async (button) => {
  const b = await button.boundingBox();
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
for (const mode of ["list", "calendar"])
  test("中断反馈出现与清除不改变其他行完成目标 · " + mode, async ({ app }) => {
    const { page, call } = app;
    await page.setViewportSize({ width: 340, height: 1220 });
    await page.clock.setFixedTime(new Date("2027-01-21T00:01Z"));
    const day = "2027-01-21";
    await call("create_tasks", {
      tasks: Array.from({ length: 6 }, (_, i) => ({
        title: "事项" + i,
        planned_date: day,
      })),
    });
    await page.reload();
    if (mode === "calendar") {
      await page.getByRole("button", { name: "打开导航" }).click();
      await jump(page, mode);
    }
    const rows = page.locator(
      mode === "calendar" ? ".calendar-entry" : ".task-row",
    );
    await expect(rows).toHaveCount(6);
    const names = await rows
      .locator(mode === "calendar" ? ".calendar-task" : "strong")
      .allTextContents();
    const { tasks } = await call("snapshot");
    const ordered = names.map((n) => tasks.find((t) => t.title === n).id);
    const toggles = rows.locator(".toggle-complete");
    const alert = page
      .getByRole("status")
      .filter({ hasText: "操作期间内容已更新" });
    const center = await point(toggles.nth(3));
    const release = await hold(page, toggles.first(), false);
    for (const title of ["已改", names[0]]) {
      await call("update_task", { id: ordered[0], title });
      await app.notify();
      await expect(rows.first()).toContainText(title);
    }
    await release();
    await expect(alert).toBeVisible();
    expect(app.requests("set_task_completed")).toHaveLength(0);
    const showing = await point(toggles.nth(3));
    const first = app.observeReply("set_task_completed");
    await toggles.nth(1).click();
    await first;
    await expect(toggles.nth(1)).toHaveAccessibleName(/重新打开/);
    await expect(alert).toHaveCount(0);
    const after = await point(toggles.nth(3));
    await page.mouse.click(showing.x, showing.y);
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    const sent = app.requests("set_task_completed").map((t) => t.id);
    expect({ center, showing, after, sent }).toEqual({
      center,
      showing: center,
      after: center,
      sent: [ordered[1], ordered[3]],
    });
    await expect(toggles.nth(3)).toHaveAccessibleName(/重新打开/);
    await app.restart();
    expect(
      (await call("snapshot")).tasks
        .filter((t) => t.state === "completed")
        .map((t) => t.id)
        .sort(),
    ).toEqual(sent.sort());
  });
