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

for (const [width, en, reverse] of [
  [1040, false, false],
  [340, true, false],
  [340, false, true],
  [721, true, true],
]) {
  test(
    "勾选拒绝与筛选外新增均可见 · " +
      width +
      " · " +
      (reverse ? "先新增" : "先拒绝"),
    async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("save_task", {
        task: { title: "待核对".repeat(30), planned_date: "2027-01-02" },
      });
      if (en) await useEnglish(page);
      await page.reload();
      await jump(page, "planned");
      await page.setViewportSize({ width, height: width > 720 ? 615 : 360 });
      if (width === 340 && en)
        await page.evaluate(
          () => (document.documentElement.style.zoom = "125%"),
        );
      await button(page, en ? "Select" : "选择").click();
      const checkbox = page.locator(".task-row input");
      await expect(checkbox).toHaveCount(1);
      const height = await page
        .locator(".top-bar")
        .evaluate((e) => e.offsetHeight);
      const fail = async () => {
        const held = app.holdNextRequest("check_task_selection");
        try {
          await checkbox.click();
          expect((await held.received).id).toBe(id);
          await call("update_task", { id, notes: "后台变更" });
        } finally {
          held.release();
        }
        await expect(held.delivered).rejects.toThrow("stale_version");
        await expect(page.getByRole("alert")).toBeVisible();
      };
      if (!reverse) await fail();
      const done = app.observeReply("save_task");
      const title = page.locator("#quick-title");
      await title.fill("筛选之外");
      await title.press("Enter");
      const created = await done;
      await expect(title).toHaveValue("");
      await expect(page.locator(".tasks")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      if (reverse) await fail();
      const show = button(page, en ? "View task" : "查看任务");
      await expect(show).toBeInViewport({ ratio: 1 });
      if (width <= 720)
        await expect(
          button(page, en ? "Open navigation" : "打开导航"),
        ).toBeInViewport({ ratio: 1 });
      await expect(
        button(page, en ? "Dismiss saved notice" : "关闭保存提示"),
      ).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
      await expect(page.locator("#task-entry-" + created.id)).toHaveCount(0);
      expect(
        await page
          .locator(".top-bar")
          .evaluate((e) => [e.offsetHeight, e.scrollWidth - e.clientWidth]),
      ).toEqual([height, 0]);
      await show.click();
      await expect(page.locator("#detail-title")).toHaveValue("筛选之外");
      expect(app.requests("get_task").at(-1).id).toEqual(created.id);
      await page.keyboard.press("Escape");
      await button(page, en ? "Dismiss error" : "关闭错误").click();
      await expect(show).toBeVisible();
    },
  );
}

for (const draft of [false, true])
  test(
    "新增已展开时两次勾选不改变下一个坐标 · " + (draft ? "有草稿" : "空白"),
    async ({ app }) => {
      const { page } = app;
      await setup(app, 10);
      await button(page, "选择").click();
      const title = page.locator("#quick-title");
      if (draft) await title.fill("稍后保存");
      else await title.focus();
      const choices = page.locator(".task-row input");
      await expect(choices).toHaveCount(10);
      const points = await choices.evaluateAll((els) =>
        els.slice(0, 2).map((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return {
            x: x + width / 2,
            y: y + height / 2,
            id: el
              .closest(".task-row")
              .querySelector(".task-content")
              .id.slice(11),
          };
        }),
      );
      for (const [i, p] of points.entries()) {
        await page.mouse.click(p.x, p.y);
        await expect(
          page.locator(".task-row input:checked:enabled"),
        ).toHaveCount(i + 1);
      }
      expect(app.requests("check_task_selection").map((r) => r.id)).toEqual(
        points.map((p) => p.id),
      );
      expect(app.requests("save_task")).toEqual([]);
      await expect(title).toHaveValue(draft ? "稍后保存" : "");
      await expect(page.locator(".composer .primary")).toBeVisible();
    },
  );
for (const [selector, op] of [
  [".star", "update_task"],
  [".toggle-complete", "set_task_completed"],
])
  for (const draft of [true, false])
    test(
      "新增展开后连续写入前两行 · " + op + (draft ? " 有草稿" : " 空白"),
      async ({ app }) => {
        const { page, call } = app;
        await call("create_tasks", {
          tasks: Array.from({ length: 10 }, (_, i) => ({ title: "任务 " + i })),
        });
        await page.reload();
        const rows = page.locator(".task-row " + selector);
        await expect(rows).toHaveCount(10);
        const title = page.locator("#quick-title");
        if (draft) await title.fill("稍后处理");
        else await title.focus();
        const points = await rows.evaluateAll((els) =>
          els.slice(0, 2).map((el) => {
            const r = el.getBoundingClientRect();
            return {
              x: r.x + r.width / 2,
              y: r.y + r.height / 2,
              id: el
                .closest(".task-row")
                .querySelector(".task-content")
                .id.slice(11),
            };
          }),
        );
        const [a, b] = points;
        const refresh = app.observeReply("search_tasks");
        await page.mouse.click(a.x, a.y);
        await refresh;
        await expect(page.locator(".tasks")).toHaveAttribute(
          "aria-busy",
          "false",
        );
        await page.mouse.click(b.x, b.y);
        await expect.poll(() => app.requests(op).length).toBe(2);
        expect(app.requests(op).map((r) => r.id)).toEqual([a.id, b.id]);
        await expect(title).toHaveValue(draft ? "稍后处理" : "");
        await expect(page.locator(".tasks")).toHaveAttribute(
          "aria-busy",
          "false",
        );
        await app.restart();
        const tasks = (await call("snapshot")).tasks;
        expect(
          tasks
            .filter(
              (t) => t.state === "completed" || t.priority === "important",
            )
            .map((t) => t.id)
            .sort(),
        ).toEqual([a.id, b.id].sort());
        for (const t of tasks) {
          const chosen = t.id === a.id || t.id === b.id;
          expect(t.state).toBe(
            chosen && op === "set_task_completed" ? "completed" : "open",
          );
          expect(t.priority).toBe(
            chosen && op === "update_task" ? "important" : "normal",
          );
        }
      },
    );

test("另一项的星标回执晚到不撤下刚新增的筛选外入口", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", {
    task: { title: "原项", planned_date: "2027-01-02" },
  });
  await page.reload();
  await jump(page, "planned");
  const late = app.holdNextReply("update_task");
  const view = button(page, "查看任务");
  let created;
  try {
    await page.locator(".star").click();
    await late.received;
    const done = app.observeReply("save_task");
    const title = page.locator("#quick-title");
    await title.fill("刚建任务");
    await title.press("Enter");
    created = await done;
    await expect(view).toBeVisible();
    await expect(page.locator("#task-entry-" + created.id)).toHaveCount(0);
  } finally {
    late.release();
  }
  await late.delivered;
  await expect(
    page.getByRole("status").filter({ hasText: "本机已保存" }),
  ).toBeVisible();
  await view.click();
  await expect(page.locator("#detail-title")).toHaveValue("刚建任务");
  expect(app.requests("get_task").at(-1).id).toBe(created.id);
  await app.restart();
  expect((await call("get_task", { id })).priority).toBe("important");
  expect((await call("get_task", { id: created.id })).title).toBe("刚建任务");
});
