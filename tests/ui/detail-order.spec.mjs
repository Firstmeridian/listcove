import { reviewedList, test, expect } from "./fixture.mjs";

const draft = "保留的独立草稿";

async function setup(app) {
  const { page, call } = app;
  const a = await call("create_list", { name: "初始清单" });
  const b = await call("create_list", { name: "新归属" });
  const task = await call("save_task", {
    task: { title: "核对顺序", list_id: a.id },
  });
  await page.reload();
  const { id } = task;
  const same = (input) => input.id === id;
  const dialog = page.getByRole("dialog");
  const step = dialog.getByLabel("步骤名称");
  const button = (name) => dialog.getByRole("button", { name, exact: true });
  const open = async () => {
    const read = app.observeReply("get_task", same);
    await page.locator(".task-content").filter({ hasText: task.title }).click();
    const row = await read;
    await dialog.locator("summary").filter({ hasText: "任务步骤" }).click();
    return row;
  };
  expect((await open()).version).toBe(task.version);
  // After the interleaving, exercise a real write. The form's selected
  // list can be a draft, so check both tokens and the persisted target.
  async function addAndReopen(version, list) {
    await expect(step).toHaveValue(draft);
    await expect(button("确认当前任务")).toHaveCount(0);
    const start = app.requests("add_step").length;
    const added = app.observeReply("add_step", same);
    await button("添加").click();
    const saved = await added;
    expect(app.requests("add_step").slice(start)).toEqual([
      {
        id,
        title: draft,
        expected_version: version,
        ...(await app.owner()),
        ...reviewedList(list, true),
        expected_list_version: list.version,
      },
    ]);
    expect(saved.steps).toMatchObject([{ title: draft }]);
    await expect(step).toHaveValue("");
    await app.restart();
    expect(await call("get_task", { id })).toMatchObject({
      id,
      list_id: list.id,
      version: saved.version,
      steps: saved.steps,
    });
  }
  return { a, b, task, id, same, dialog, step, button, open, addAndReopen };
}

for (const notifyFirst of [true, false]) {
  test(
    "主动保存新归属，" +
      (notifyFirst ? "通知和详情刷新先于回执" : "回执先于通知和详情刷新") +
      "也能直接保存步骤",
    async ({ app }) => {
      const { page } = app;
      if (!notifyFirst)
        await page.clock.install({ time: new Date("2026-11-30T04:00:00Z") });
      const { b, task, id, same, dialog, step, button, addAndReopen } =
        await setup(app);
      await button("所属清单").click();
      await dialog.getByRole("radio", { name: b.name, exact: true }).click();
      await step.fill(draft);
      const counts = () =>
        ["workspace_meta", "get_task"].map((op) => app.requests(op).length);
      const [metadata, details] = counts();
      const save = app.holdNextReply("save_task", same);
      let committed;
      try {
        await button("保存").click();
        committed = await save.received;
        expect(committed).toMatchObject({ id, list_id: b.id });
        expect(committed.version).not.toBe(task.version);
        const { revision } = await app.call("workspace_meta");
        const meta = app.observeReply("workspace_meta");
        const read = app.observeReply("get_task", same);
        if (notifyFirst) {
          await app.notify(page, 12);
          await read;
          await expect(step).toBeDisabled();
          expect(counts()).toEqual([metadata + 1, details + 1]);
          const after = app.observeReply("workspace_meta");
          save.release();
          await save.delivered;
          expect((await after).revision).toBe(revision);
        } else {
          // Suspend the automatic refresh timer while React handles the
          // receipt. Deliver the notification burst before any host read.
          await page.clock.pauseAt(new Date("2026-11-30T04:01:00Z"));
          try {
            save.release();
            await expect(dialog).toContainText("任务已保存");
            await app.notify(page, 12);
            expect(counts()).toEqual([metadata, details]);
          } finally {
            await page.clock.resume();
          }
          await save.delivered;
        }
        expect((await meta).revision).toBe(revision);
        expect(await read).toMatchObject({
          id,
          version: committed.version,
          list_id: b.id,
          active_list: { name: b.name, version: b.version },
          steps: [],
        });
      } finally {
        save.release();
      }
      await expect(dialog).toContainText("任务已保存。步骤尚未保存");
      await expect(button("所属清单")).toHaveText(b.name);
      expect(counts()).toEqual([metadata + (notifyFirst ? 2 : 1), details + 1]);
      expect(app.requests("save_task")).toMatchObject([
        { id, expected_version: task.version, task: { list_id: b.id } },
      ]);
      expect(app.requests("add_step")).toEqual([]);
      await addAndReopen(committed.version, b);
    },
  );
}

for (const rename of [true, false]) {
  test(
    "步骤已发出，宿主执行前" +
      (rename ? "原清单改名" : "任务移走") +
      "，原请求拒绝后核对再保存",
    async ({ app }) => {
      const { a, b, task, id, same, dialog, step, button, addAndReopen } =
        await setup(app);
      await step.fill(draft);
      const pending = app.holdNextRequest("add_step", same);
      const snapshot = async () => ({
        revision: (await app.call("workspace_meta")).revision,
        row: await app.call("get_task", { id }),
        history: await app.call("history", { id }),
      });
      let baseline, target;
      try {
        await button("添加").click();
        expect(await pending.received).toEqual({
          id,
          title: draft,
          expected_version: task.version,
          ...(await app.owner()),
          ...reviewedList(a, true),
          expected_list_version: a.version,
        });
        if (rename)
          target = await app.call("rename_list", {
            id: a.id,
            name: "改名后的清单",
          });
        else {
          await app.call("update_task", { id, list_id: b.id });
          target = b;
        }
        baseline = await snapshot();
        const read = app.observeReply("get_task", same);
        await app.notify();
        const row = await read;
        expect(row).toMatchObject(baseline.row);
        expect(row.version === task.version).toBe(rename);
        expect(row.active_list).toEqual({
          id: target.id,
          name: target.name,
          version: target.version,
          observed_at: baseline.revision,
        });
        await expect(
          dialog.getByRole("status").filter({ hasText: "当前任务" }),
        ).toContainText(target.name);
      } finally {
        pending.release();
      }
      await expect(pending.delivered).rejects.toThrow(/^stale_version$/);
      await expect(dialog.getByRole("alert")).toContainText("步骤未保存");
      await expect(step).toHaveValue(draft);
      await expect(button("添加")).toBeDisabled();
      expect(await snapshot()).toEqual(baseline);
      expect(app.requests("add_step")).toHaveLength(1);
      await button("确认当前任务").click();
      await addAndReopen(baseline.row.version, target);
    },
  );
}

for (const reopen of [false, true]) {
  test(
    (reopen ? "关闭并重开同一任务" : "原会话确认更新后的清单") +
      "后才收到旧详情，继续使用新版本和步骤输入",
    async ({ app }) => {
      const { id, b, same, dialog, step, open, button, addAndReopen } =
        await setup(app);
      const c = await app.call("create_list", { name: "最终清单" });
      const older = await app.call("update_task", { id, list_id: b.id });
      const pending = app.holdNextReply("get_task", same);
      let latest;
      try {
        await app.notify();
        expect(await pending.received).toMatchObject({
          id,
          list_id: b.id,
          version: older.version,
        });
        if (reopen) {
          await button("关闭").click();
          await expect(dialog).toHaveCount(0);
        }
        latest = await app.call("update_task", { id, list_id: c.id });
        expect(latest.version).not.toBe(older.version);
        if (reopen) {
          // No notification for V3. Both reads share the UI's metadata
          // revision; only the new editor session owns the current row.
          const start = app.requests("workspace_meta").length;
          expect((await open()).version).toBe(latest.version);
          expect(app.requests("workspace_meta")).toHaveLength(start);
          await expect(button("所属清单")).toHaveText(c.name);
        } else {
          const current = app.observeReply("get_task", same);
          await app.notify();
          expect((await current).version).toBe(latest.version);
          await expect(
            dialog.getByRole("status").filter({ hasText: "当前任务" }),
          ).toContainText(c.name);
          await button("确认当前任务").click();
        }
        await step.fill(draft);
      } finally {
        pending.release();
      }
      await pending.delivered;
      await addAndReopen(latest.version, c);
    },
  );
}
