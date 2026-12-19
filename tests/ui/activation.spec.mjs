import { test, expect, jump } from "./fixture.mjs";

const start = "2026-12-01",
  through = "2026-12-15";
const weekly = [start, "2026-12-08", through];
const daily = Array.from(
  { length: 15 },
  (_, i) => "2026-12-" + String(i + 1).padStart(2, "0"),
);

async function hold(page, control, keyboard = false) {
  await expect(control).toBeEnabled();
  if (keyboard) {
    await control.focus();
    await expect(control).toBeFocused();
    await page.keyboard.down("Space");
    return () => page.keyboard.up("Space");
  }
  await control.hover();
  await page.mouse.down();
  return () => page.mouse.up();
}

// Exercise the interval *before* a command is sent. The peer is a real
// offline workspace and all assertions below use its merged projection.
const actions = [
  ["完成", "set_task_completed", { completed: true }],
  ["重要", "update_task", { priority: "important" }],
  ["步骤", "set_step", { completed: true }],
  [
    "生成",
    "generate_occurrences",
    { frequency: "daily", start, timezone: "UTC" },
  ],
];
for (const [action, op, fields] of actions) {
  const step = action === "步骤",
    generate = action === "生成";
  const detail = step || generate;
  for (const timing of [
    "无变化",
    "开始前",
    "按住时",
    "无关修改",
    ...(detail ? ["空格键按住时"] : []),
  ]) {
    test(action + " · 操作期间的离线更新 · " + timing, async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("save_task", { task: { title: "核对" } });
      let stepId;
      if (step)
        stepId = (await call("add_step", { id, title: "步骤一" })).steps[0].id;
      if (generate)
        await call("set_recurrence", {
          id,
          frequency: "weekly",
          start,
          timezone: "UTC",
        });
      const initial = await call("get_task", { id });
      const changed = timing === "开始前" || timing.endsWith("按住时");
      const blocked = timing.endsWith("按住时");
      const peer = changed
        ? {
            op: generate ? "set_recurrence" : op,
            input: { id, ...fields, ...(step ? { step_id: stepId } : {}) },
          }
        : generate
          ? { op: "add_step", input: { id, title: "另一端的步骤" } }
          : { op: "update_task", input: { id, notes: "另一端的备注" } };
      if (timing !== "无变化") await call("test_prepare_peer", [peer]);
      await page.reload();
      const dialog = page.getByRole("dialog");
      if (detail) {
        await page.locator(".task-content").click();
        await dialog
          .locator("summary")
          .filter({ hasText: step ? "任务步骤" : "重复任务" })
          .click();
        if (generate) await dialog.getByLabel("生成实例至").fill(through);
      }
      const control = step
        ? dialog.getByRole("checkbox", { name: "步骤一" })
        : generate
          ? dialog.getByRole("button", { name: "生成实例", exact: true })
          : page.locator(
              action === "完成" ? ".toggle-complete" : ".task-row button.star",
            );
      await expect(control).toBeEnabled();
      const release =
        timing !== "开始前"
          ? await hold(page, control, timing.startsWith("空格"))
          : null;
      if (timing !== "无变化") {
        const refresh = app.observeReply(detail ? "get_task" : "search_tasks");
        await call("test_merge_peer");
        await app.notify();
        const result = await refresh;
        expect((detail ? result : result.tasks[0]).version).not.toBe(
          initial.version,
        );
        if (changed) {
          if (step) await expect(control).toBeChecked();
          if (generate)
            await expect(dialog.getByLabel("频率")).toHaveValue("daily");
          if (action === "重要")
            await expect(control).toHaveAttribute("aria-pressed", "true");
          if (action === "完成")
            await expect(control).toHaveAttribute(
              "aria-label",
              "重新打开 核对",
            );
        }
        await expect(page.locator(".tasks")).toHaveAttribute(
          "aria-busy",
          "false",
        );
      }
      const before = await call("get_task", { id });
      const events = await call("history", { id });
      const done = !blocked && app.observeReply(op);
      if (release) await release();
      else await control.click();
      if (done) await done;
      if (blocked)
        await page.evaluate(() => new Promise(requestAnimationFrame));
      expect(app.requests(op)).toEqual(
        blocked
          ? []
          : [
              expect.objectContaining({
                id,
                expected_version: before.version,
              }),
            ],
      );
      if (blocked)
        await expect(
          page.getByRole("status").filter({ hasText: "未执行" }),
        ).toBeVisible();
      if (step)
        await expect(control).toBeChecked({ checked: timing !== "开始前" });
      await app.restart();
      const saved = await call("get_task", { id });
      if (blocked) {
        expect(saved).toEqual(before);
        expect(await call("history", { id })).toEqual(events);
      }
      if (timing === "无关修改") {
        if (generate)
          expect(saved.steps.map((s) => s.title)).toEqual(["另一端的步骤"]);
        else expect(saved.notes).toBe("另一端的备注");
      }
      const applied = timing !== "开始前";
      if (step) expect(saved.steps[0].completed).toBe(applied);
      if (action === "重要")
        expect(saved.priority).toBe(applied ? "important" : "normal");
      if (action === "完成")
        expect(saved.state).toBe(applied ? "completed" : "open");
      if (generate) {
        const children = (await call("snapshot")).tasks.filter(
          (t) => t.series_id === id,
        );
        expect(children.map((t) => t.original_date).sort()).toEqual(
          blocked ? [] : changed ? daily : weekly,
        );
      }
    });
  }
}

for (const key of ["鼠标", "空格键"]) {
  test(key + "按住保存期间，排序确认必须重新激活", async ({ app }) => {
    const { page, call } = app;
    await jump(page, "list/inbox");
    await page.getByLabel("排序方式").selectOption("manual");
    const release = await hold(
      page,
      page.getByRole("button", { name: "保存排序", exact: true }),
      key === "空格键",
    );
    const saved = await call("save_view", {
      list_id: "inbox",
      sort: "due",
      expected_version: null,
    });
    await app.notify();
    const confirm = page.getByRole("button", {
      name: "确认保存排序",
      exact: true,
    });
    await expect(confirm).toBeVisible();
    await release();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(app.requests("save_view")).toEqual([]);
    await expect(
      page.getByRole("status").filter({ hasText: "未执行" }),
    ).toBeVisible();
    const current = async () =>
      (await call("workspace_meta")).views.find((v) => v.id === "inbox");
    expect(await current()).toEqual(saved);
    const receipt = app.observeReply("save_view");
    if (key === "鼠标") await confirm.click();
    else await confirm.press("Space");
    await receipt;
    expect(app.requests("save_view")).toEqual([
      {
        list_id: "inbox",
        sort: "manual",
        expected_version: saved.version,
        expected_workspace_id: (await call("workspace_meta")).workspace_id,
      },
    ]);
    await app.restart();
    expect((await current()).sort).toBe("manual");
  });
}

test("旧任务选择手势不能选中改名后的导出对象，核对后的无按下激活仍可用", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "公用" } });
  await page.reload();
  await page.getByRole("button", { name: "选择", exact: true }).click();
  const box = page.getByRole("checkbox", { name: /选择任务/ });
  const release = await hold(page, box);
  await call("update_task", { id, title: "个人" });
  await app.notify();
  await expect(box).toHaveAccessibleName("选择任务 个人");
  await release();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(app.requests("check_task_selection")).toEqual([]);
  await expect(
    page.getByRole("status").filter({ hasText: "未执行" }),
  ).toBeVisible();
  await expect(box).not.toBeChecked();
  const checked = app.observeReply("check_task_selection");
  await box.evaluate((node) => node.click());
  await checked;
  await expect(box).toBeChecked();
});

test("按住上移期间共享排列变化，不能改为移动到另一任务前", async ({ app }) => {
  const { page, call } = app;
  const ids = [];
  for (const title of ["甲", "乙", "丙"])
    ids.push((await call("save_task", { task: { title } })).id);
  await page.reload();
  await jump(page, "list/inbox");
  await page.getByLabel("排序方式").selectOption("manual");
  const order = [ids[1], ids[0], ids[2]];
  const up = page.getByRole("button", { name: "上移 丙" });
  const release = await hold(page, up);
  await call("reorder", { list_id: "inbox", order, expected_version: null });
  await app.notify();
  const rows = page.locator(".tasks[aria-busy=false] .task-content strong");
  await expect(rows).toHaveText(["乙", "甲", "丙"]);
  await release();
  // A refresh may unmount the original button, so its release need
  // not produce a click. A fresh gesture should use the new neighbour.
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(app.requests("reorder")).toEqual([]);
  expect((await call("workspace_meta")).views[0].order).toEqual(order);
  await up.click();
  await expect(rows).toHaveText(["乙", "丙", "甲"]);
  await app.restart();
  expect((await call("workspace_meta")).views[0].order).toEqual([
    ids[1],
    ids[2],
    ids[0],
  ]);
});

for (const remove of [false, true]) {
  test(
    "步骤已被对端完成，取消按住的" + (remove ? "移除操作" : "文字标签勾选"),
    async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("save_task", { task: { title: "检查" } });
      const {
        steps: [{ id: step_id }],
      } = await call("add_step", { id, title: "先保存记录" });
      await page.reload();
      await page.locator(".task-content").click();
      const modal = page.getByRole("dialog");
      await modal.locator("summary").filter({ hasText: "任务步骤" }).click();
      const box = modal.getByRole("checkbox", { name: "先保存记录" });
      const control = remove
        ? modal.getByRole("button", { name: "移除步骤" })
        : modal.locator("label").filter({ hasText: "先保存记录" });
      const release = await hold(page, control);
      await call("set_step", { id, step_id, completed: true });
      await app.notify();
      await expect(box).toBeChecked();
      await release();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      expect(app.requests(remove ? "remove_step" : "set_step")).toEqual([]);
      await expect(
        modal.getByRole("status").filter({ hasText: "未执行" }),
      ).toBeVisible();
      await expect(box).toBeChecked();
      const sent = app.observeReply("set_step");
      await modal.getByText("先保存记录", { exact: true }).click();
      await sent;
      await app.restart();
      expect((await call("get_task", { id })).steps).toMatchObject([
        { id: step_id, completed: false },
      ]);
    },
  );
}

test("持续按 Enter 产生的重复按键不能越过排序核对", async ({ app }) => {
  const { page, call } = app;
  await jump(page, "list/inbox");
  await page.getByLabel("排序方式").selectOption("manual");
  const save = page.getByRole("button", { name: "保存排序", exact: true });
  await save.focus();
  const press = app.holdNextRequest("save_view");
  try {
    await page.keyboard.down("Enter");
    await press.received;
    const latest = await call("save_view", {
      list_id: "inbox",
      sort: "due",
      expected_version: null,
    });
    await app.notify();
    const confirm = page.getByRole("button", {
      name: "确认保存排序",
      exact: true,
    });
    await expect(confirm).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(app.requests("save_view")).toEqual([
      {
        list_id: "inbox",
        sort: "manual",
        expected_version: null,
        expected_workspace_id: (await call("workspace_meta")).workspace_id,
      },
    ]);
    expect((await call("workspace_meta")).views[0]).toEqual(latest);
  } finally {
    press.release();
  }
  await expect(page.getByRole("alert")).toContainText("已更新");
});
