import { test, expect, jump } from "./fixture.mjs";
async function open(app, via = "all", duplicate = false) {
  const { page } = app;
  const task = { title: "返回任务入口", planned_date: "2026-11-30" };
  await app.call("save_task", { task });
  if (duplicate) await app.call("save_task", { task });
  await page.reload();
  if (via !== "all") await jump(page, via);
  const rows = page.locator(".task-content");
  await expect(rows).toHaveCount(duplicate ? 2 : 1);
  const row = rows.last();
  const search = page.getByLabel("搜索任务", { exact: true });
  const list = page.locator(".tasks");
  const dialog = page.getByRole("dialog");
  const notes = dialog.getByLabel("备注");
  const save = dialog.getByRole("button", { name: "保存", exact: true });
  await expect(list).toHaveAttribute("aria-busy", "false");
  await row.focus();
  await page.keyboard.press("Enter");
  await notes.fill("新备注");
  const id = app.requests("get_task").at(-1).id;
  return { row, list, search, save, dialog, notes, id };
}

for (const via of ["all", "planned", "list/inbox"]) {
  test(`列表 ${via} 用键盘保存后回到同名原任务，Enter 可重新打开`, async ({
    app,
  }) => {
    const { page } = app;
    const view = await open(app, via, true);
    const read = app.observeReply("search_tasks");
    await page.keyboard.press("Control+Enter");
    expect(
      (await read).tasks.filter((t) => t.notes === "新备注"),
    ).toMatchObject([{ id: view.id }]);
    await expect(view.dialog).toHaveCount(0);
    await expect(view.list).toHaveAttribute("aria-busy", "false");
    await expect(view.row).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(view.notes).toHaveValue("新备注");
    expect(app.requests("get_task").at(-1).id).toBe(view.id);
    await view.notes.fill("取消修改");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "放弃草稿并关闭" }).press("Enter");
    await expect(view.row).toBeFocused();
    expect(app.requests("save_task")).toHaveLength(1);
    await app.restart();
    expect((await app.call("get_task", { id: view.id })).notes).toBe("新备注");
  });
}

test("移出已计划后焦点退回搜索，不能落到同名另一项", async ({ app }) => {
  const view = await open(app, "planned", true);
  await view.dialog.getByLabel("计划日期").fill("");
  const read = app.observeReply("search_tasks");
  await view.save.click();
  const { tasks } = await read;
  expect(tasks).toHaveLength(1);
  expect(tasks[0].id).not.toBe(view.id);
  await expect(view.search).toBeFocused();
  expect((await app.call("get_task", { id: view.id })).planned_date).toBeNull();
});

for (const action of ["等待", "通知先到", "主动移焦", "重按侧栏", "切页"]) {
  test(`普通列表刷新中${action}，只在用户仍等待时恢复原入口`, async ({
    app,
  }) => {
    const { page } = app;
    const view = await open(app);
    const start = app.requests("search_tasks").length;
    const read = app.holdNextReply(
      "search_tasks",
      (q) => q.view === "all" && q.sort === "created",
    );
    const first = action === "通知先到" ? app.holdNextReply("save_task") : null;
    let expected = view.row;
    try {
      await view.save.click();
      if (first) {
        await first.received;
        await app.notify();
      }
      expect((await read.received).tasks).toMatchObject([
        { id: view.id, notes: "新备注" },
      ]);
      first?.release();
      await expect(view.dialog).toHaveCount(0);
      await expect(view.list).toHaveAttribute("inert", "");
      await expect(view.row).not.toBeFocused();
      if (action === "主动移焦") {
        expected = view.search;
        await expected.click();
      } else if (action === "重按侧栏") {
        await jump(page, "all");
        expected = page.locator('[data-nav="all"]');
      } else if (action === "切页") {
        await jump(page, "catalog");
        expected = page.getByLabel("新标签名称");
        await expected.fill("另一个输入");
      }
    } finally {
      first?.release();
      read.release();
    }
    await read.delivered;
    if (action !== "切页")
      await expect(view.list).toHaveAttribute("aria-busy", "false");
    await expect(expected).toBeFocused();
    expect(
      app
        .requests("search_tasks")
        .slice(start)
        .filter((q) => q.view === "all" && q.sort === "created"),
    ).toHaveLength(1);
  });
}

for (const operation of ["workspace_meta", "search_tasks"]) {
  test(`普通列表保存后 ${operation} 失败只重试读取并回到原任务`, async ({
    app,
  }) => {
    const view = await open(app);
    app.failNextRead(operation);
    await view.save.click();
    const retry = app.page
      .getByRole("alert")
      .getByRole("button", { name: "重试", exact: true });
    await expect(retry).toBeFocused();
    await expect(
      app.page.locator(".tasks:not([inert]) .task-content:visible"),
    ).toHaveCount(0);
    const read = app.observeReply("search_tasks");
    await app.page.keyboard.press("Enter");
    expect((await read).tasks).toMatchObject([
      { id: view.id, notes: "新备注" },
    ]);
    await expect(view.row).toBeFocused();
    expect(app.requests("save_task")).toHaveLength(1);
  });
}

test("列表详情提交前已关闭，随后送达的写入不会让原任务失焦", async ({
  app,
}) => {
  const view = await open(app);
  const save = app.holdNextRequest("save_task");
  const read = app.holdNextReply("search_tasks");
  try {
    await view.save.click();
    expect(await save.received).toMatchObject({ id: view.id });
    await app.page.keyboard.press("Escape");
    await expect(view.row).toBeFocused();
    save.release();
    expect((await read.received).tasks).toMatchObject([
      { id: view.id, notes: "新备注" },
    ]);
    await expect(view.list).toHaveAttribute("inert", "");
  } finally {
    save.release();
    read.release();
  }
  await read.delivered;
  await expect(view.row).toBeFocused();
  expect(app.requests("save_task")).toHaveLength(1);
});

test("保存后等待元数据时即使重按当前栏目也不能激活旧行", async ({ app }) => {
  const view = await open(app, "planned");
  await view.dialog.getByLabel("计划日期").fill("");
  const meta = app.holdNextReply("workspace_meta");
  const read = app.observeReply("search_tasks", (q) => q.view === "planned");
  try {
    await view.save.click();
    await meta.received;
    await expect(view.dialog).toHaveCount(0);
    await jump(app.page, "planned");
    await expect(view.list).toHaveAttribute("inert", "");
    await view.row.evaluate((row) => row.focus());
    await expect(view.row).not.toBeFocused();
  } finally {
    meta.release();
  }
  expect((await read).tasks).toEqual([]);
  await expect(view.list.locator(".empty")).toBeVisible();
  await expect(app.page.locator('[data-nav="planned"]')).toBeFocused();
});

test("宿主已拒绝移出范围的旧入口，元数据失败也不能把焦点交还旧行", async ({
  app,
}) => {
  const { page } = app;
  const { id } = await app.call("save_task", {
    task: { title: "已经移出", planned_date: "2026-11-30" },
  });
  await page.reload();
  await jump(page, "planned");
  const row = page.locator(".task-content");
  await expect(row).toContainText("已经移出");
  await app.call("update_task", { id, planned_date: null });
  app.failNextRead("workspace_meta");
  await row.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByText("任务已移出当前范围，请重新选择。"),
  ).toBeVisible();
  const retry = page.getByRole("button", { name: "重试", exact: true });
  await expect(retry).toBeVisible();
  await expect(
    page.locator(".tasks:not([inert]) .task-content:visible"),
  ).toHaveCount(0);
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".tasks .empty")).toBeVisible();
  expect(app.requests("get_task")).toHaveLength(1);
  await expect(page.getByLabel("搜索任务", { exact: true })).toBeFocused();
});

for (const op of ["delete_task", "restore_field"]) {
  for (const timing of ["正常关闭", "回执前按 Esc", "提交前按 Esc"]) {
    test(`列表 ${op} ${timing}，读取失败不能重新启用旧行，重试只读`, async ({
      app,
    }) => {
      const { page, call } = app;
      const { id } = await call("save_task", { task: { title: "最初标题" } });
      await call("update_task", { id, title: "后来标题" });
      await page.reload();
      const row = page.locator(".task-content");
      await row.click();
      const dialog = page.getByRole("dialog");
      const deleting = op === "delete_task";
      if (deleting) await dialog.getByText("删除任务", { exact: true }).click();
      else {
        await dialog.getByText("历史与字段恢复", { exact: true }).click();
        const history = dialog.getByLabel("变更记录");
        await history.selectOption(
          await history
            .locator('[data-op="create_task"]')
            .getAttribute("value"),
        );
        await dialog
          .getByRole("combobox", { name: "字段", exact: true })
          .selectOption("title");
        await expect(dialog.locator("pre")).toHaveText("最初标题");
      }
      const request = timing === "提交前按 Esc";
      const hold = request
        ? app.holdNextRequest(op)
        : timing === "回执前按 Esc"
          ? app.holdNextReply(op)
          : undefined;
      const start = app.requests("search_tasks").length;
      try {
        if (!request) app.failNextRead("workspace_meta");
        await dialog
          .getByRole("button", {
            name: deleting ? "移至回收站" : "恢复此字段",
            exact: true,
          })
          .click();
        if (hold) {
          await hold.received;
          await page.keyboard.press("Escape");
        }
        await expect(dialog).toHaveCount(0);
        if (request) {
          // The first read can legitimately return the old row. The later
          // receipt must protect it again until we see the committed change.
          await expect(row).toBeFocused();
          await expect(row).toContainText("后来标题");
          app.failNextRead("workspace_meta");
          hold.release();
        }
        const retry = page
          .getByRole("alert")
          .getByRole("button", { name: "重试", exact: true });
        await expect(retry).toBeFocused();
        await expect(page.locator(".tasks")).toHaveAttribute("inert", "");
        expect(app.requests("search_tasks")).toHaveLength(start);
        const read = app.observeReply("search_tasks");
        await page.keyboard.press("Enter");
        expect((await read).tasks).toMatchObject(
          deleting ? [] : [{ id, title: "最初标题" }],
        );
      } finally {
        hold?.release();
      }
      if (hold) await hold.delivered;
      const target = deleting
        ? page.getByLabel("搜索任务", { exact: true })
        : row;
      await expect(target).toBeFocused();
      await expect(page.locator(".tasks")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      expect(app.requests("search_tasks")).toHaveLength(start + 1);
      expect(app.requests(op)).toHaveLength(1);
      await app.restart();
      expect(await call("get_task", { id })).toMatchObject({
        title: deleting ? "后来标题" : "最初标题",
        deleted: deleting,
      });
    });
  }
}

test("迟到的删除不能关闭另一任务的草稿，读取失败后旧行仍不能操作", async ({
  app,
}) => {
  const { page, call } = app;
  const {
    tasks: [first, second],
  } = await call("create_tasks", {
    tasks: [{ title: "待删除" }, { title: "继续编辑" }],
  });
  await page.reload();
  const rows = page.locator(".task-content");
  await rows.filter({ hasText: first.title }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("删除任务", { exact: true }).click();
  const request = app.holdNextRequest("delete_task");
  const notes = dialog.getByLabel("备注");
  try {
    await dialog.getByText("移至回收站", { exact: true }).click();
    expect(await request.received).toMatchObject({ id: first.id });
    await page.keyboard.press("Escape");
    await rows.filter({ hasText: second.title }).click();
    await notes.fill("新草稿");
    app.failNextRead("workspace_meta");
  } finally {
    request.release();
  }
  await request.delivered;
  await expect(page.locator(".tasks")).toHaveAttribute("inert", "");
  await expect(notes).toHaveValue("新草稿");
  await expect(notes).toBeFocused();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "放弃草稿并关闭" }).press("Enter");
  const retry = page.getByRole("button", { name: "重试", exact: true });
  await expect(retry).toBeFocused();
  await retry.click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toBeFocused();
  await expect(rows).toContainText(second.title);
  expect(app.requests("delete_task")).toHaveLength(1);
  expect(app.requests("save_task")).toHaveLength(0);
});
