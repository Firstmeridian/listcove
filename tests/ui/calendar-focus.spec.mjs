import { test, expect, jump } from "./fixture.mjs";
import {
  activeControl,
  day,
  expectNoActiveRows,
  notes,
  november,
  openCalendarTask,
} from "./calendar-return.mjs";

async function expectWaiting({ panel, selected, dialog }) {
  await expect(dialog).toHaveCount(0);
  await expect(panel).toHaveAttribute("aria-busy", "true");
  await expectNoActiveRows(panel);
  await expect(selected).toBeFocused();
}

async function expectReturn({ panel, selected, entry }, moved = false) {
  await expect(panel).toHaveAttribute("aria-busy", "false");
  await expect(selected).toHaveAttribute("aria-pressed", "true");
  if (moved) await expect(entry).toBeHidden();
  else await expect(entry).toBeVisible();
  await expect(moved ? selected : entry).toBeFocused();
}

for (const ready of [true, false]) {
  test(`日历先收到通知，保存回执送达时月查询${ready ? "已完成" : "仍在等待"}`, async ({
    app,
  }) => {
    const view = await openCalendarTask(app);
    const start = app.requests("search_tasks").length;
    const save = app.holdNextReply(
      "save_task",
      (input) => input.id === view.id,
    );
    const month = app.holdNextReply("search_tasks", november());
    try {
      await view.saveButton.click();
      const receipt = await save.received;
      expect(receipt).toMatchObject(view.expected);
      await app.notify();
      expect((await month.received).tasks).toMatchObject([
        { ...view.expected, version: receipt.version },
      ]);
      await expect(view.panel).toHaveAttribute("aria-busy", "true");
      await expectNoActiveRows(view.panel);
      if (ready) {
        month.release();
        await month.delivered;
        await expect(view.panel).toHaveAttribute("aria-busy", "false");
        await expect(view.entry).toBeVisible();
      }
      await expect(view.dialog).toBeVisible();
      save.release();
      await save.delivered;
      await expect(view.dialog).toHaveCount(0);
      // A second notification for the same commit must not require another
      // month read, regardless of whether the first one is still pending.
      const meta = app.observeReply("workspace_meta");
      await app.notify();
      expect((await meta).revision).toEqual(
        (await app.call("workspace_meta")).revision,
      );
      if (!ready) await expectWaiting(view);
    } finally {
      save.release();
      month.release();
    }
    await month.delivered;
    await expectReturn(view);
    expect(app.requests("search_tasks").slice(start)).toHaveLength(1);
  });
}

test("日历保存前同月有无关刷新，正常速度下仍回到同名的第二项", async ({
  app,
}) => {
  const view = await openCalendarTask(app, {
    duplicate: true,
    dimension: "due",
  });
  const sameDay = view.panel.locator(".calendar-task");
  await expect(sameDay.nth(1)).toHaveAttribute("id", view.entryId);
  const other = await app.call("save_task", {
    task: { title: "同月另一日", due: { date: "2026-11-29" } },
  });
  const before = app.observeReply("search_tasks", november("due"));
  await app.notify();
  const prior = (await before).tasks;
  expect(prior.find((row) => row.id === other.id)).toBeDefined();
  expect(prior.find((row) => row.id === view.id)).toMatchObject({
    notes: "",
    version: view.version,
  });
  await expect(view.dialog.getByLabel("备注")).toHaveValue(notes);

  const after = app.observeReply("search_tasks", november("due"));
  await view.saveButton.click();
  const updated = (await after).tasks;
  expect(updated.filter((row) => row.notes === notes)).toMatchObject([
    view.expected,
  ]);
  await expect(view.dialog).toHaveCount(0);
  await expectReturn(view);
  await expect(sameDay.nth(1)).toHaveAttribute("id", view.entryId);
});

test("日历关闭时仍在刷新，取消备注后回到原任务且不写入", async ({ app }) => {
  const view = await openCalendarTask(app);
  const month = app.holdNextReply("search_tasks", november());
  try {
    await app.call("create_tag", { name: "无关变化" });
    await app.notify();
    expect((await month.received).tasks).toMatchObject([
      { id: view.id, version: view.version, notes: "" },
    ]);
    await app.page.keyboard.press("Escape");
    await app.page
      .getByRole("button", { name: "放弃草稿并关闭" })
      .press("Enter");
    await expectWaiting(view);
  } finally {
    month.release();
  }
  await month.delivered;
  await expectReturn(view);
  expect(app.requests("save_task")).toHaveLength(0);
  expect(await app.call("get_task", { id: view.id })).toMatchObject({
    version: view.version,
    notes: "",
  });
});

test("无截止日期的详情只改备注，等无日期查询完成才恢复原入口", async ({
  app,
}) => {
  const view = await openCalendarTask(app, { dimension: "due", undated: true });
  const month = app.observeReply("search_tasks", november("due"));
  const undated = app.holdNextReply(
    "search_tasks",
    (q) =>
      q.dimension === "due" &&
      q.undated &&
      q.today === day &&
      q.timezone === "Asia/Hong_Kong",
  );
  try {
    await view.saveButton.click();
    expect((await month).tasks).toEqual([]);
    expect((await undated.received).tasks).toMatchObject([view.expected]);
    await expectWaiting(view);
  } finally {
    undated.release();
  }
  await undated.delivered;
  await expectReturn(view);
});

test("改期到下月后返回原日期格，不转到另一条同名任务", async ({ app }) => {
  const view = await openCalendarTask(app, { duplicate: true });
  const next = "2026-12-01";
  await view.dialog.getByLabel("计划日期").fill(next);
  const month = app.observeReply("search_tasks", november());
  await view.saveButton.click();
  const { tasks } = await month;
  expect(tasks).toMatchObject([
    { title: view.expected.title, planned_date: day, notes: "" },
  ]);
  expect(tasks[0].id).not.toBe(view.id);
  await expectReturn(view, true);
  expect(await app.call("get_task", { id: view.id })).toMatchObject({
    ...view.expected,
    planned_date: next,
  });
});

for (const returns of [true, false]) {
  test(`日历以较新查询为准，${returns ? "旧空结果先到，任务已移回" : "旧任务迟到，任务已移出"}`, async ({
    app,
  }) => {
    const view = await openCalendarTask(app);
    const next = "2026-12-01";
    if (returns) await view.dialog.getByLabel("计划日期").fill(next);
    const old = app.holdNextReply("search_tasks", november());
    const latest = app.holdNextReply("search_tasks", november());
    try {
      await view.saveButton.click();
      expect((await old.received).tasks).toMatchObject(
        returns ? [] : [view.expected],
      );
      await expectWaiting(view);
      const change = {
        id: view.id,
        planned_date: returns ? day : next,
        notes: "后续更新",
      };
      const current = await app.call("update_task", change);
      await app.notify();
      expect((await latest.received).tasks).toMatchObject(
        returns ? [{ ...change, version: current.version }] : [],
      );
      if (returns) {
        old.release();
        await old.delivered;
        await expectWaiting(view);
      } else {
        latest.release();
        await latest.delivered;
        await expectReturn(view, true);
      }
    } finally {
      old.release();
      latest.release();
    }
    await Promise.all([old.delivered, latest.delivered]);
    await expectReturn(view, !returns);
  });
}

for (const operation of ["search_tasks", "workspace_meta"]) {
  const metadata = operation === "workspace_meta";
  test(`日历保存后${metadata ? "工作区读取" : "月查询"}失败，原位重试恢复任务焦点`, async ({
    app,
  }) => {
    const view = await openCalendarTask(app);
    const start = app.requests("search_tasks").length;
    const startMeta = app.requests("workspace_meta").length;
    app.failNextRead(operation, metadata ? undefined : november());
    await view.saveButton.click();
    const retry = app.page
      .getByRole("alert")
      .getByRole("button", { name: "重试", exact: true });
    await expect(retry).toBeEnabled();
    await expect(view.panel.locator(".empty")).toHaveCount(0);
    await expectNoActiveRows(view.panel);
    const month = app.holdNextReply("search_tasks", november());
    try {
      if (metadata) {
        await expect(retry).toBeFocused();
        await app.page.keyboard.press("Enter");
      } else await retry.click();
      expect((await month.received).tasks).toMatchObject([view.expected]);
      await expectWaiting(view);
    } finally {
      month.release();
    }
    await month.delivered;
    await expect(retry).toHaveCount(0);
    await expectReturn(view);
    const reads = app.requests("search_tasks").slice(start);
    expect(reads).toHaveLength(metadata ? 1 : 2);
    if (!metadata) expect(reads[1]).toEqual(reads[0]);
    expect(app.requests("workspace_meta").slice(startMeta)).toHaveLength(
      metadata ? 2 : 1,
    );
    expect(app.requests("save_task")).toHaveLength(1);
  });
}

test("日历刷新中单独按修饰键，未主动移焦时仍返回原任务", async ({ app }) => {
  const view = await openCalendarTask(app);
  const month = app.holdNextReply("search_tasks", november());
  try {
    await view.saveButton.click();
    expect((await month.received).tasks).toMatchObject([view.expected]);
    await expectWaiting(view);
    for (const key of ["Shift", "Control", "Alt", "Meta"]) {
      await app.page.keyboard.press(key);
      await expect(view.selected).toBeFocused();
    }
  } finally {
    month.release();
  }
  await month.delivered;
  await expect(view.panel).toHaveAttribute("aria-busy", "false");
  await expect(view.entry).toBeVisible();
  expect(await activeControl(app.page)).toBe(view.entryId);
});

for (const action of [
  "移焦后回到日期格",
  "点击已聚焦的日期格",
  "切页",
  "另开弹窗",
]) {
  test(`日历刷新中主动${action}，原查询送达不再抢回焦点`, async ({ app }) => {
    const { page } = app;
    const view = await openCalendarTask(app);
    const month = app.holdNextReply("search_tasks", november());
    const add = view.panel.getByRole("button", { name: "添加任务" });
    let target;
    try {
      await view.saveButton.click();
      expect((await month.received).tasks).toMatchObject([view.expected]);
      await expectWaiting(view);
      if (action === "切页") {
        await jump(page, "all");
        target = page.locator("#quick-title");
        await target.fill("另一页的草稿");
      } else if (action === "另开弹窗") {
        await add.click();
        target = view.dialog.locator("#detail-title");
        await target.fill("新弹窗的草稿");
      } else if (action === "点击已聚焦的日期格") {
        target = view.selected;
        await target.click();
      } else {
        await page.keyboard.press("Tab");
        await expect(view.selected).not.toBeFocused();
        // Returning to the temporary focus target is still the user's choice.
        target = view.selected;
        await page.keyboard.press("Shift+Tab");
      }
      await expect(target).toBeFocused();
    } finally {
      month.release();
    }
    await month.delivered;
    if (action !== "切页") {
      await expect(view.panel).toHaveAttribute("aria-busy", "false");
      await expect(view.entry).toBeVisible();
    }
    await expect(target).toBeFocused();
    if (action === "另开弹窗") {
      await expect(target).toHaveValue("新弹窗的草稿");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "放弃草稿并关闭" }).press("Enter");
      await expect(add).toBeFocused();
    } else if (action === "切页") {
      await expect(target).toHaveValue("另一页的草稿");
      await expect(view.panel).toHaveCount(0);
    }
    expect(app.requests("save_task")).toHaveLength(1);
  });
}

for (const committed of [true, false]) {
  test(`日历保存${committed ? "回执" : "请求"}尚未送达就按 Escape 关闭，刷新后仍聚焦已提交的任务`, async ({
    app,
  }) => {
    const view = await openCalendarTask(app);
    const hold = committed ? app.holdNextReply : app.holdNextRequest;
    const save = hold("save_task", (input) => input.id === view.id);
    const month = app.holdNextReply("search_tasks", november());
    let waiting;
    try {
      await view.saveButton.click();
      const pending = await save.received;
      if (committed) expect(pending).toMatchObject(view.expected);
      else
        expect(pending).toMatchObject({
          id: view.id,
          expected_version: view.version,
          task: { notes },
        });
      const unchanged = !committed && app.observeReply("workspace_meta");
      await app.page.keyboard.press("Escape");
      await app.notify();
      await expect(view.dialog).toHaveCount(0);
      if (!committed) {
        // This refresh predates the write. Even a valid return to the old row
        // must survive the subsequent change if the user has stayed there.
        expect((await unchanged).revision).toEqual(
          (await app.call("workspace_meta")).revision,
        );
        expect(await app.call("get_task", { id: view.id })).toMatchObject({
          version: view.version,
          notes: "",
        });
        await expect(view.entry).toBeFocused();
        save.release();
      }
      const { tasks } = await month.received;
      save.release();
      const receipt = await save.delivered;
      expect(receipt).toMatchObject(view.expected);
      expect(tasks).toMatchObject([
        { ...view.expected, version: receipt.version },
      ]);
      await expect(view.panel).toHaveAttribute("aria-busy", "true");
      await expectNoActiveRows(view.panel);
      waiting = await activeControl(app.page);
    } finally {
      save.release();
      month.release();
    }
    await month.delivered;
    await expect(view.panel).toHaveAttribute("aria-busy", "false");
    await expect(view.entry).toBeVisible();
    expect({ waiting, final: await activeControl(app.page) }).toEqual({
      waiting: "day-" + day,
      final: view.entryId,
    });
    expect(app.requests("save_task")).toHaveLength(1);
  });
}
