import { reviewedList, test, expect } from "./fixture.mjs";

const step = "核对保存结果";

async function setup(app) {
  const { page, call } = app;
  const list = await call("create_list", { name: "原清单" });
  const task = await call("save_task", {
    task: { title: "核对详情", list_id: list.id },
    new_tags: [{ name: "原标签" }],
  });
  await page.reload();
  const entry = page.locator(".task-content").filter({ hasText: task.title });
  await expect(entry).toBeVisible();
  const dialog = page.getByRole("dialog");
  const matches = (input) => input.id === task.id;
  const draft = dialog.getByLabel("步骤名称");
  return {
    list,
    task,
    dialog,
    draft,
    matches,
    button: (name) => dialog.getByRole("button", { name, exact: true }),
    refresh: async (read = app.observeReply("get_task", matches)) => {
      await app.notify();
      return read;
    },
    open: async () => {
      const read = app.observeReply("get_task", matches);
      await entry.click();
      const row = await read;
      await dialog.locator("summary").filter({ hasText: "任务步骤" }).click();
      await draft.fill(step);
      return row;
    },
  };
}

for (const deleted of [false, true]) {
  test(
    (deleted ? "删除" : "改名") +
      "清单后打开旧任务行，目录未返回时也按最新详情显示和写入",
    async ({ app }) => {
      const { list, task, dialog, matches, button, open } = await setup(app);
      const changed = deleted
        ? await app.call("delete_list", { id: list.id })
        : await app.call("rename_list", { id: list.id, name: "新清单" });
      const meta = app.holdNextReply("workspace_meta");
      try {
        await app.notify();
        const { revision } = await meta.received;
        await expect(
          app.page.locator('[data-nav="list/' + list.id + '"]'),
        ).toHaveText(list.name);
        const row = await open();
        expect(row.version).toBe(task.version);
        expect(row.active_list).toEqual(
          deleted
            ? null
            : {
                id: list.id,
                name: "新清单",
                version: changed.version,
                observed_at: revision,
              },
        );
        await expect(button("所属清单")).toHaveText(
          deleted ? "请重新选择清单" : "新清单",
        );
        if (deleted) await expect(dialog.getByText(/未归属清单/)).toBeVisible();
        await expect(button("确认当前任务")).toHaveCount(0);
        const saved = app.observeReply("add_step", matches);
        await button("添加").click();
        expect((await saved).steps).toMatchObject([{ title: step }]);
        expect(app.requests("add_step")).toEqual([
          {
            id: task.id,
            title: step,
            expected_version: task.version,
            ...(await app.owner()),
            ...reviewedList(changed, true),
            expected_list_version: deleted ? null : changed.version,
          },
        ]);
      } finally {
        meta.release();
      }
    },
  );
}

test("打开新详情后，旧目录回执不能倒退清单或引入核对要求", async ({ app }) => {
  const { list, matches, button, open } = await setup(app);
  await app.call("create_tag", { name: "无关变化" });
  const meta = app.holdNextReply("workspace_meta");
  let read;
  try {
    await app.notify();
    expect((await meta.received).lists).toContainEqual(
      expect.objectContaining({ id: list.id, name: list.name }),
    );
    await app.call("rename_list", { id: list.id, name: "新清单" });
    const row = await open();
    await expect(button("所属清单")).toHaveText("新清单");
    read = app.holdNextReply("get_task", matches);
    meta.release();
    expect(await read.received).toEqual(row);
    await expect(button("所属清单")).toHaveText("新清单");
    await expect(button("确认当前任务")).toHaveCount(0);
    await expect(button("添加")).toBeEnabled();
  } finally {
    meta.release();
    read?.release();
  }
  const saved = app.observeReply("add_step", matches);
  await button("添加").click();
  expect((await saved).steps).toMatchObject([{ title: step }]);
});

for (const [title, pending, removed] of [
  ["标签失效且已刷新详情，添加步骤后可保存原备注草稿", false, false],
  ["标签失效但详情尚未返回，添加步骤后也可保存原备注草稿", true, false],
  ["外部从任务移除标签，添加步骤不能解除原备注的版本限制", false, true],
]) {
  test(title, async ({ app }) => {
    const { task, dialog, matches, button, open, refresh } = await setup(app);
    await open();
    const notes = dialog.getByLabel("备注");
    await notes.fill("原备注草稿");
    if (removed)
      await app.call("update_task", { id: task.id, remove_tags: task.tag_ids });
    else await app.call("delete_tag", { id: task.tag_ids[0] });
    const read = pending ? app.holdNextReply("get_task", matches) : undefined;
    let meta, save;
    try {
      const row = await refresh(read?.received);
      expect(row.tag_ids).toEqual([]);
      expect(row.version !== task.version).toBe(removed);
      // Keep both the first detail and the post-step refresh in flight.
      // Only the new directory and the step receipt are visible in this case.
      if (pending) {
        await expect(button("标签")).toHaveText("选择标签");
        meta = app.holdNextReply("workspace_meta");
      }
      const result = app.observeReply(
        pending ? "add_step" : "get_task",
        matches,
      );
      await button("添加").click();
      const current = await result;
      expect(current.steps).toMatchObject([{ title: step }]);
      if (meta) await meta.received;
      save = app.holdNextRequest("save_task", matches);
      await button("保存").click();
      expect(await save.received).toMatchObject({
        expected_version: removed ? task.version : current.version,
        task: { notes: "原备注草稿", add_tags: [], remove_tags: [] },
      });
    } finally {
      save?.release();
      meta?.release();
      read?.release();
    }
    if (removed) {
      await expect(dialog.getByRole("alert")).toContainText("本次保存未执行");
      await expect(notes).toHaveValue("原备注草稿");
    } else await expect(dialog).toHaveCount(0);
    expect(await app.call("get_task", { id: task.id })).toMatchObject({
      notes: removed ? task.notes : "原备注草稿",
      tag_ids: [],
      steps: [{ title: step }],
    });
  });
}

test("按下核对按钮后清单再次改变，松开鼠标不能确认另一个目标", async ({
  app,
}) => {
  const { task, list, dialog, button, open, refresh } = await setup(app);
  const target = dialog.getByRole("status").filter({ hasText: "当前任务" });
  const confirm = button("确认当前任务");
  await open();
  await app.call("update_task", { id: task.id, list_id: "inbox" });
  await refresh();
  await expect(target).toContainText("收集箱");
  await confirm.hover();
  await app.page.mouse.down();
  try {
    await app.call("update_task", { id: task.id, list_id: list.id });
    await refresh();
    await expect(target).toContainText(list.name);
    await confirm.hover();
  } finally {
    await app.page.mouse.up();
  }
  await expect(button("添加")).toBeDisabled();
  await confirm.click();
  await expect(button("添加")).toBeEnabled();
});

for (const failed of [false, true]) {
  test(
    "步骤提交后丢失响应，" +
      (failed ? "补读失败和重试期间" : "详情补读返回前") +
      "不能提前确认结果",
    async ({ app }) => {
      const { task, dialog, draft, matches, button, open } = await setup(app);
      await open();
      const check = button("已检查保存结果");
      const saved = dialog.getByRole("checkbox", { name: step, exact: true });
      const committed = app.dropNextReply("add_step", matches);
      if (failed) app.failNextRead("get_task", matches);
      const read = app.holdNextReply("get_task", matches);
      try {
        await button("添加").click();
        const receipt = await committed;
        if (failed) {
          await expect(button("重新读取")).toBeVisible();
          await expect(check).toBeDisabled();
          await button("重新读取").click();
        }
        const row = await read.received;
        expect(row.version).toBe(receipt.version);
        expect(row.steps).toMatchObject([{ title: step }]);
        await expect(saved).toHaveCount(0);
        await expect(draft).toHaveValue(step);
        await expect(check).toBeDisabled();
        await expect(button("添加")).toBeDisabled();
      } finally {
        read.release();
      }
      await expect(saved).toBeVisible();
      await expect(button("添加")).toBeDisabled();
      await check.click();
      await expect(draft).toHaveValue(step);
      await button("关闭").click();
      await button("放弃草稿并关闭").click();
      await expect(dialog).toHaveCount(0);
      await app.restart();
      expect(app.requests("add_step")).toHaveLength(1);
      expect((await app.call("get_task", { id: task.id })).steps).toMatchObject(
        [{ title: step }],
      );
    },
  );
}
