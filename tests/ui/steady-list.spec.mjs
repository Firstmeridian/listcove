import { test, expect, jump } from "./fixture.mjs";
import { useEnglish } from "./input-refresh.mjs";
const button = (p, name) => p.getByRole("button", { name, exact: true });
async function setup(app, n = 12) {
  const { page, call } = app;
  const { tasks } = await call("create_tasks", {
    tasks: Array.from({ length: n }, (_, i) => ({
      title: "点选 " + i,
      priority: "important",
    })),
  });
  await page.reload();
  await expect(page.locator(".task-content")).toHaveCount(n);
  return tasks;
}
for (const [width, height, en] of [
  [1150, 780, false],
  [390, 660, false],
  [340, 360, true],
  [721, 615, true],
]) {
  test(`勾选时固定原始位置和身份 · ${width}`, async ({ app }) => {
    const { page } = app;
    await setup(app);
    if (en) {
      await useEnglish(page);
      await page.reload();
    }
    await page.setViewportSize({ width, height });
    await button(page, en ? "Select" : "选择").click();
    const rows = page.locator(".task-row");
    await rows.nth(4).scrollIntoViewIfNeeded();
    const [a, b] = await rows.evaluateAll((els) =>
      els
        .map((row) => {
          const box = row.querySelector("input").getBoundingClientRect();
          return {
            id: row
              .querySelector(".task-content")
              .id.slice("task-entry-".length),
            x: box.left + box.width / 2,
            y: box.top + box.height / 2,
          };
        })
        .filter((row) => row.y > 70 && row.y < innerHeight - 12),
    );
    expect(b).toBeDefined();
    const hit = ({ x, y }) => page.mouse.click(x, y);
    const held = app.holdNextReply("check_task_selection");
    try {
      await hit(a);
      await held.received;
      await hit(b);
    } finally {
      held.release();
    }
    await expect(page.locator(".task-row input:checked:enabled")).toHaveCount(
      2,
    );
    expect(app.requests("check_task_selection").map((r) => r.id)).toEqual([
      a.id,
      b.id,
    ]);
    await hit(a);
    await hit(b);
    await expect(page.locator(".task-row input:checked")).toHaveCount(0);
    expect(app.requests("set_task_completed")).toEqual([]);
    expect(app.requests("update_task")).toEqual([]);
    await expect(
      button(page, en ? "Export selected…" : "导出已选…"),
    ).toBeDisabled();
  });
}
test("从重要视图解除冲突只移除完成状态，重开后搜索仍然生效", async ({
  app,
}) => {
  const { page } = app;
  await setup(app, 3);
  await jump(page, "important");
  await page.getByLabel("搜索任务").fill("点选 2");
  await button(page, "筛选").click();
  await page.getByLabel("完成状态").selectOption("completed");
  await button(page, "筛选").click();
  await expect(page.locator(".task-content")).toHaveCount(0);
  await expect(page.locator(".filters")).toContainText("只显示待完成");
  await app.restart();
  await button(page, "移除完成状态条件").click();
  await expect(page.locator(".task-content")).toHaveCount(1);
  await expect(page.locator(".task-content")).toContainText("点选 2");
  await expect(page.getByLabel("搜索任务")).toHaveValue("点选 2");
  await button(page, "筛选").click();
  await expect(page.getByLabel("完成状态")).toHaveValue("all");
});

test("展开后清空再选，不在折叠时读取旧选择，重新展开只读新清单", async ({
  app,
}) => {
  const { page } = app;
  await setup(app, 2);
  const [a, b] = await page
    .locator(".task-content")
    .evaluateAll((els) =>
      els.map((el) => ({ id: el.id.slice("task-entry-".length) })),
    );
  await button(page, "选择").click();
  const choices = page.locator(".task-row input");
  const summary = page.locator(".selection-strip summary");
  await choices.first().check();
  await expect(summary).toContainText("查看选择");
  const first = app.observeReply("preview_export");
  await summary.click();
  await first;
  await button(page, "清空选择").click();
  await expect(summary).toHaveAttribute("aria-disabled", "true");
  await choices.last().check();
  await expect(summary).toContainText("查看选择");
  await expect(page.locator(".selection-strip details")).toHaveJSProperty(
    "open",
    false,
  );
  await expect(page.locator(".selection-strip .section-body")).toHaveCount(0);
  expect(app.requests("preview_export").map((r) => r.ids)).toEqual([[a.id]]);
  const next = app.observeReply("preview_export");
  await summary.click();
  await next;
  expect(app.requests("preview_export").map((r) => r.ids)).toEqual([
    [a.id],
    [b.id],
  ]);
});

for (const [width, height] of [
  [1040, 760],
  [340, 360],
])
  test("勾选被拒也不挤动下一项 · " + width, async ({ app }) => {
    const { page, call } = app;
    await setup(app, 8);
    await page.setViewportSize({ width, height });
    await button(page, "选择").click();
    const choices = page.locator(".task-row input");
    await choices.nth(3).scrollIntoViewIfNeeded();
    const points = () =>
      choices.evaluateAll((elements) =>
        elements
          .map((e) => {
            const rect = e.getBoundingClientRect();
            return {
              x: rect.x + rect.width / 2,
              y: rect.y + rect.height / 2,
              id: e
                .closest(".task-row")
                .querySelector(".task-content")
                .id.slice("task-entry-".length),
            };
          })
          .filter((e) => e.y > 70 && e.y < innerHeight - 15),
      );
    const [a, b] = await points();
    expect(b).toBeDefined();
    await call("update_task", { id: a.id, notes: "仅备注" });
    const refreshed = app.observeReply("search_tasks");
    await page.mouse.click(a.x, a.y);
    await expect(page.getByRole("alert")).toContainText("未选中该任务");
    await refreshed;
    await expect(page.locator(".tasks")).toHaveAttribute("aria-busy", "false");
    const accepted = app.observeReply("check_task_selection");
    await page.mouse.click(b.x, b.y);
    await accepted;
    expect(app.requests("check_task_selection").map((r) => r.id)).toEqual([
      a.id,
      b.id,
    ]);
    await expect(page.locator(".task-row input:checked")).toHaveCount(1);
    const repeat = app.observeReply("check_task_selection");
    await page.mouse.click(a.x, a.y);
    await repeat;
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.locator(".task-row input:checked")).toHaveCount(2);
  });
