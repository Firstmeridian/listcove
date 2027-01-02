import { test, expect, jump } from "./fixture.mjs";
import { refreshDuringInput, useEnglish } from "./input-refresh.mjs";

for (const op of ["reorder", "save_view"]) {
  test(op + " 两个窗口首次保存共享视图只接受第一份提交", async ({ app }) => {
    const { page, call } = app;
    const tasks = [];
    for (const title of ["A", "B", "C"])
      tasks.push(await call("save_task", { task: { title } }));
    await page.reload();
    const second = await app.openWindow();
    for (const p of [page, second]) {
      await jump(p, "list/inbox");
      await p
        .getByLabel("排序方式")
        .selectOption(
          op === "reorder" ? "manual" : p === page ? "due" : "created",
        );
      await expect(
        p.locator(".tasks[aria-busy=false] .task-content strong"),
      ).toHaveText(["A", "B", "C"]);
    }
    const save = (p, title) =>
      p
        .getByRole("button", {
          name: op === "reorder" ? "上移 " + title : "保存排序",
          exact: true,
        })
        .click();
    const view = async () =>
      (await call("workspace_meta")).views.find((v) => v.id === "inbox");
    expect(await view()).toBeUndefined();
    // Both windows have read the absent view. Keep one behind the change notification.
    await save(second, "C");
    await expect.poll(view).toBeDefined();
    const committed = await view();
    if (op === "reorder")
      expect(committed.order).toEqual([tasks[0].id, tasks[2].id, tasks[1].id]);
    else expect(committed.sort).toBe("created");
    await save(page, "B");
    await expect(page.getByRole("alert")).toContainText("内容已更新");
    await second.close();
    await app.restart();
    expect(await view()).toEqual(committed);
    for (const task of tasks)
      expect((await call("get_task", { id: task.id })).version).toBe(
        task.version,
      );
  });
}

test("迟到的保存排序回执不清除随后选择的手动排序", async ({ app }) => {
  const { page } = app;
  await jump(page, "list/inbox");
  const sort = page.getByLabel("排序方式");
  await sort.selectOption("due");
  const hold = app.holdNextReply("save_view");
  await page.getByRole("button", { name: "保存排序" }).click();
  await hold.received;
  await sort.selectOption("manual");
  hold.release();
  await expect(
    page.getByRole("status").filter({ hasText: "本机已保存" }),
  ).toBeVisible();
  await expect(page.locator(".tasks[aria-busy=false]")).toBeVisible();
  await expect(sort).toHaveValue("manual");
});

test("拖动期间另一窗口提交新排列并刷新后，旧拖动不能覆盖新排列", async ({
  app,
}) => {
  const { page, call } = app;
  const tasks = [];
  for (const title of ["A", "B", "C"])
    tasks.push(await call("save_task", { task: { title } }));
  await page.reload();
  await jump(page, "list/inbox");
  await page.getByLabel("排序方式").selectOption("manual");
  const labels = page.locator(".tasks[aria-busy=false] .task-content strong");
  await expect(labels).toHaveText(["A", "B", "C"]);
  const drag = await page.evaluateHandle(() => new DataTransfer());
  const row = page.locator(".task-row");
  const handle = row.first().locator("[draggable=true]");
  await handle.dispatchEvent("pointerdown", { isPrimary: true, button: 0 });
  await handle.dispatchEvent("dragstart", { dataTransfer: drag });
  expect(
    await drag.evaluate((data) => data.getData("application/x-listcove-task")),
  ).toBe(tasks[0].id);
  const order = [tasks[0].id, tasks[2].id, tasks[1].id];
  await call("reorder", { list_id: "inbox", order, expected_version: null });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(labels).toHaveText(["A", "C", "B"]);
  await row.last().dispatchEvent("drop", { dataTransfer: drag });
  await expect(
    page.getByRole("status").filter({ hasText: "操作期间内容已更新" }),
  ).toBeVisible();
  expect(app.requests("reorder")).toHaveLength(0);
  expect((await call("workspace_meta")).views[0].order).toEqual(order);
  await row.first().locator("[draggable=true]").dragTo(row.last());
  await expect(labels).toHaveText(["C", "B", "A"]);
  expect((await call("workspace_meta")).views[0].order).toEqual([
    tasks[2].id,
    tasks[1].id,
    tasks[0].id,
  ]);
});

test("选择排序后另一窗口首先保存，已刷新的窗口必须核对后才能覆盖", async ({
  app,
}) => {
  const { page, call } = app;
  await jump(page, "list/inbox");
  const sort = page.getByLabel("排序方式");
  await sort.selectOption("due");
  const saved = await call("save_view", {
    list_id: "inbox",
    sort: "manual",
    expected_version: null,
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText(/共享排序已更新为手动排序/)).toBeVisible();
  await expect(sort).toHaveValue("due");
  await expect(
    page.getByRole("button", { name: "保存排序", exact: true }),
  ).toHaveCount(0);
  expect((await call("workspace_meta")).views[0].version).toBe(saved.version);
  await page.getByRole("button", { name: "确认保存排序", exact: true }).click();
  await expect
    .poll(async () => (await call("workspace_meta")).views[0].sort)
    .toBe("due");
  await expect(page.getByText(/共享排序已更新为/)).toHaveCount(0);
});

for (const edited of [false, true])
  for (const phase of ["input", "change", "keyup"]) {
    test(`首次共享排序在 ${phase} 到达，核对前保留${edited ? "修改中" : "首次"}的选择和原版本`, async ({
      app,
    }) => {
      const { page, call } = app;
      await useEnglish(page);
      await page.reload();
      await jump(page, "list/inbox");
      const sort = page.getByLabel("Sort order");
      if (edited) await sort.selectOption("manual");
      const saved = await call("save_view", {
        list_id: "inbox",
        sort: edited ? "created" : "manual",
        expected_version: null,
      });
      await refreshDuringInput(app, sort, "workspace_meta", phase);
      await sort.press("d");
      await expect(sort).toHaveAttribute("data-native-input", "due");
      await expect(page.locator(".task-content")).toContainText("后台新增");
      await expect(sort).toHaveValue("due");
      await expect(page.getByText(/Shared sorting changed/)).toBeVisible();
      expect(app.requests("save_view")).toHaveLength(0);
      await page.getByRole("button", { name: "Confirm save sort" }).click();
      await expect(page.getByText(/Shared sorting changed/)).toHaveCount(0);
      expect(app.requests("save_view")).toMatchObject([
        { sort: "due", expected_version: saved.version },
      ]);
      await app.restart();
      expect((await call("workspace_meta")).views[0].sort).toBe("due");
    });
  }
