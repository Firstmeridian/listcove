import { test, loseContact, expect, jump } from "./fixture.mjs";
const button = (root, name) => root.getByRole("button", { name, exact: true });

async function prepare(app, op) {
  const { page, call } = app;
  const { id } = await call("save_task", {
    task: { title: "核准", notes: "初稿" },
  });
  const event = (await call("history", { id })).events[0].id;
  const before = await call("update_task", { id, notes: "第二稿" });
  await page.reload();
  const dialog = page.getByRole("dialog");
  const restore = op === "restore_field";
  const confirm = button(dialog, restore ? "恢复此字段" : "移至回收站");
  const review = button(dialog, "已检查保存结果");
  async function decide(open = true) {
    if (open) await page.locator("#task-entry-" + id).click();
    if (restore) {
      if (open)
        await dialog.getByText("历史与字段恢复", { exact: true }).click();
      await dialog
        .getByRole("combobox", { name: "变更记录", exact: true })
        .selectOption(event);
      await dialog
        .getByRole("combobox", { name: "字段", exact: true })
        .selectOption("notes");
      await expect(dialog.locator("pre")).toHaveText("初稿");
    } else await button(dialog, "删除任务").click();
    await expect(confirm).toBeEnabled();
  }
  await decide();
  const facts = async () => ({
    task: await call("get_task", { id }),
    events: (await call("history", { id })).events,
  });
  return { dialog, confirm, review, decide, id, before, facts };
}

for (const op of ["delete_task", "restore_field"]) {
  for (const delayed of ["workspace_meta", "get_task", "无通知"]) {
    test(
      "回执丢失只核对一次决定 · " + op + " · " + delayed,
      async ({ app }) => {
        const { dialog, confirm, review, id, facts } = await prepare(app, op);
        const gate = delayed === "无通知" ? null : app.holdNextReply(delayed);
        const receipt = app.dropNextReply(op);
        let committed;
        try {
          await confirm.click();
          const result = await receipt;
          if (gate) {
            await app.notify();
            await gate.received;
          }
          committed = await facts();
          expect(committed.task).toMatchObject({
            id,
            version: result.version,
            deleted: op === "delete_task",
            notes: op === "restore_field" ? "初稿" : "第二稿",
          });
          expect(committed.events).toHaveLength(3);
          await expect(dialog.getByRole("alert").first()).toBeVisible();
          // Using the old control would send another request even if the
          // revision check happened to reject it. Count requests as well.
          expect(
            (await confirm.isVisible()) && (await confirm.isEnabled()),
          ).toBe(false);
          await expect(button(dialog, "保存")).toBeDisabled();
          expect(app.requests(op)).toHaveLength(1);
          if (delayed !== "get_task") await expect(review).toBeEnabled();
        } finally {
          gate?.release();
        }
        await expect(review).toBeEnabled();
        const actual = dialog.getByRole("alert");
        await expect(actual).toContainText(
          op === "delete_task" ? "任务当前在回收站" : "当前字段值 · 初稿",
        );
        await expect(actual).not.toContainText(/已恢复|已成功|本次操作未执行/);
        await expect(
          dialog.getByRole("textbox", { name: "备注", exact: true }),
        ).toHaveValue("第二稿");
        await review.click();
        await expect(confirm).toHaveCount(0);
        expect(app.requests("retire_action")).toHaveLength(1);
        await app.restart();
        expect(await facts()).toEqual(committed);
        expect(app.requests(op)).toHaveLength(1);
      },
    );
  }

  test(
    "提交前断开、核对失败、原值未变仍需重新决定 · " + op,
    async ({ app }) => {
      const { dialog, confirm, review, before, facts, decide } = await prepare(
        app,
        op,
      );
      app.failNextRead(op);
      app.failNextRead("retire_action");
      await confirm.click();
      const check = button(dialog, "重新核对");
      await expect(check).toBeEnabled();
      await expect(review).toBeDisabled();
      await expect(confirm).toHaveCount(0);
      app.failNextRead("get_task");
      await check.click();
      const reload = button(dialog, "重新读取");
      await expect(reload).toBeEnabled();
      await expect(review).toBeDisabled();
      expect((await facts()).task.version).toBe(before.version);
      const held = app.holdNextReply("get_task");
      try {
        await reload.click();
        expect((await held.received).version).toBe(before.version);
        await expect(review).toBeDisabled();
        await expect(button(dialog, "保存")).toBeDisabled();
      } finally {
        held.release();
      }
      await review.click();
      expect(app.requests(op)).toHaveLength(1);
      await expect(confirm).toHaveCount(0);
      await decide(false);
      await confirm.click();
      await expect(dialog).toHaveCount(0);
      await app.restart();
      const after = await facts();
      expect(after.events).toHaveLength(3);
      expect(after.task.deleted).toBe(op === "delete_task");
      expect(after.task.notes).toBe(op === "restore_field" ? "初稿" : "第二稿");
      expect(app.requests(op)).toHaveLength(2);
    },
  );

  test("等待确认时通知先到，不能再用原按钮 · " + op, async ({ app }) => {
    const { dialog, confirm, facts } = await prepare(app, op);
    const hold = app.holdNextReply(op);
    try {
      await confirm.click();
      await hold.received;
      const updated = app.observeReply("get_task");
      await app.notify();
      await updated;
      expect((await confirm.isVisible()) && (await confirm.isEnabled())).toBe(
        false,
      );
      expect(app.requests(op)).toHaveLength(1);
    } finally {
      hold.release();
    }
    await expect(dialog).toHaveCount(0);
    expect(app.requests("retire_action")).toHaveLength(0);
    await app.restart();
    expect((await facts()).events).toHaveLength(3);
  });
}

test("核对恢复时旧读回迟到，不得覆盖后续备注或使旧确认复活", async ({
  app,
}) => {
  const { dialog, confirm, review, id, facts } = await prepare(
    app,
    "restore_field",
  );
  const first = app.holdNextReply("get_task");
  const loss = app.dropNextReply("restore_field");
  try {
    await confirm.click();
    await loss;
    expect((await first.received).notes).toBe("初稿");
    await expect(review).toBeDisabled();
    const newValue = await app.call("update_task", { id, notes: "另一端补充" });
    const next = app.observeReply("get_task");
    await app.notify();
    expect((await next).version).toBe(newValue.version);
    await expect(review).toBeEnabled();
    await expect(dialog.getByRole("alert")).toContainText(
      "当前字段值 · 另一端补充",
    );
  } finally {
    first.release();
  }
  await first.delivered;
  await expect(dialog.getByRole("alert")).toContainText(
    "当前字段值 · 另一端补充",
  );
  await review.click();
  await expect(confirm).toHaveCount(0);
  await app.restart();
  const { task, events } = await facts();
  expect(task.notes).toBe("另一端补充");
  expect(events).toHaveLength(4);
  expect(app.requests("restore_field")).toHaveLength(1);
});

test("生成已提交但回执丢失，模板版本相同也先核对进度，再主动生成下一天", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "三天" } });
  await call("set_recurrence", {
    id,
    start: "2027-01-01",
    frequency: "daily",
    timezone: "UTC",
  });
  await page.reload();
  await page.locator("#task-entry-" + id).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("重复任务", { exact: true }).click();
  const date = dialog.getByLabel("生成实例至");
  await date.fill("2027-01-02");
  const generate = button(dialog, "生成实例");
  const hold = app.holdNextRequest("retire_action");
  const lost = app.dropNextReply("generate_occurrences");
  try {
    await generate.click();
    expect((await lost).ids).toHaveLength(2);
    expect((await hold.received).id).toBe(id);
    await expect(generate).toBeDisabled();
    await expect(dialog.getByRole("alert")).toContainText("正在核对");
    await expect(date).toHaveValue("2027-01-02");
  } finally {
    hold.release();
  }
  await expect(dialog.getByRole("alert")).toContainText(
    "当前规则的生成进度 · 2027-01-02",
  );
  await expect(generate).toBeDisabled();
  expect(app.requests("generate_occurrences")).toHaveLength(1);
  await button(dialog, "已检查保存结果").click();
  await date.fill("2027-01-03");
  const accepted = app.observeReply("generate_occurrences");
  await generate.click();
  expect((await accepted).ids).toHaveLength(1);
  await app.restart();
  const rows = (await call("snapshot")).tasks.filter((t) => t.series_id === id);
  expect(rows.map((t) => t.original_date).sort()).toEqual([
    "2027-01-01",
    "2027-01-02",
    "2027-01-03",
  ]);
  expect(app.requests("generate_occurrences")).toHaveLength(2);
  for (const row of rows)
    expect((await call("history", { id: row.id })).events).toHaveLength(1);
});

for (const flow of [
  "重载",
  "重开核对失败",
  "重开正在核对",
  "重开等待回执",
  "另一窗口打开",
]) {
  test("生成请求在途 · " + flow, async ({ app }) => {
    const { page, call } = app;
    const { id } = await call("save_task", { task: { title: "分批生成" } });
    await call("set_recurrence", {
      id,
      start: "2028-01-01",
      frequency: "daily",
      timezone: "UTC",
    });
    const dialog = page.getByRole("dialog");
    const open = async () => {
      await page
        .locator(".tasks[aria-busy=false] #task-entry-" + id)
        .press("Enter");
      await dialog.getByText("重复任务", { exact: true }).click();
    };
    await page.clock.setFixedTime(new Date("2028-01-03T05:00:00Z"));
    await page.reload();
    await open();
    const generate = button(dialog, "生成实例");
    const date = dialog.getByLabel("生成实例至");
    const op = "generate_occurrences";
    const pending = app.holdNextRequest(op);
    const timeout = flow.includes("核对");
    const retire =
      flow === "重开正在核对" && app.holdNextRequest("retire_action");
    if (flow === "重开核对失败") app.failNextRead("retire_action");
    if (timeout) await loseContact(page, op);
    // The default is deliberately untouched. No unsaved manual date
    // can hide a missing cross-session guard behind a discard dialog.
    await expect(date).toHaveValue("2028-01-03");
    await generate.press("Enter");
    expect((await pending.received).through).toBe("2028-01-03");
    const refused = timeout || flow === "重载";
    try {
      if (flow === "重载") {
        await page.reload();
        await expect(page.getByRole("alert")).toContainText(
          "已停止尚未执行的请求",
        );
        await open();
      } else if (flow === "另一窗口打开") {
        const extra = await app.openWindow();
        await expect(extra.locator("#task-entry-" + id)).toBeVisible();
        await extra.close();
      } else {
        if (retire) await retire.received;
        if (flow === "重开核对失败")
          await expect(button(dialog, "重新核对")).toBeEnabled();
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await open();
        await expect(generate).toBeDisabled();
        if (retire) {
          await expect(dialog.getByRole("alert")).toContainText("正在核对");
          retire.release();
        } else if (timeout) await button(dialog, "重新核对").click();
        if (timeout) await button(dialog, "已检查保存结果").click();
      }
      expect(app.requests(op)).toHaveLength(1);
      if (refused) {
        await date.fill("2028-01-02");
        const done = app.observeReply(op);
        await generate.click();
        expect((await done).ids).toHaveLength(2);
      }
    } finally {
      if (retire) retire.release();
      pending.release();
    }
    if (refused)
      await expect(pending.delivered).rejects.toThrow("action_expired");
    else expect((await pending.delivered).ids).toHaveLength(3);
    expect(app.requests(op).map((r) => r.through)).toEqual(
      refused ? ["2028-01-03", "2028-01-02"] : ["2028-01-03"],
    );
    await app.restart();
    const dates = (await call("snapshot")).tasks
      .filter((t) => t.series_id === id)
      .map((t) => t.original_date)
      .sort();
    expect(dates).toEqual([
      "2028-01-01",
      "2028-01-02",
      ...(refused ? [] : ["2028-01-03"]),
    ]);
  });
}

for (const switchOwner of [true, false])
  test(
    "旧删除成功不能冒充新会话保存 · " + (switchOwner ? "换库" : "其他任务"),
    async ({ app }) => {
      const { call } = app;
      const first = await call("save_task", { task: { title: "原任务" } });
      const make = () =>
        call("save_task", { task: { title: "继续编辑", notes: "打开核对" } });
      let next = switchOwner ? null : await make();
      const page = await app.openWindow();
      const dialog = page.getByRole("dialog");
      const enter = async (id) =>
        page
          .locator(".tasks[aria-busy=false] #task-entry-" + id)
          .press("Enter");
      await enter(first.id);
      await button(dialog, "删除任务").click();
      const pending = app.holdNextReply("delete_task", undefined, page);
      try {
        await button(dialog, "移至回收站").click();
        expect((await pending.received).deleted).toBe(true);
        if (switchOwner) {
          const original = await app.owner();
          await app.restart(true, { keepOtherWindows: true });
          expect(await app.owner()).not.toEqual(original);
          next = await make();
          await app.notify(page);
        } else await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await enter(next.id);
        await expect(
          dialog.getByRole("textbox", { name: "备注", exact: true }),
        ).toHaveValue("打开核对");
      } finally {
        pending.release();
      }
      await pending.delivered;
      await expect(page.locator(".save-feedback")).toHaveCount(0);
      await dialog
        .getByRole("textbox", { name: "备注", exact: true })
        .fill("新会话");
      const saved = app.observeReply("save_task", undefined, page);
      await button(dialog, "保存").click();
      await saved;
      await expect(page.locator(".save-feedback")).toBeVisible();
      await page.close();
      await app.restart();
      expect((await call("get_task", { id: next.id })).notes).toBe("新会话");
      expect((await call("history", { id: next.id })).events).toHaveLength(2);
    },
  );

for (const same of [true, false])
  test(
    "重载的启动回执颠倒不撤回新决定 · " + (same ? "同窗" : "另一窗口"),
    async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("save_task", {
        task: { title: "先后两次启动" },
      });
      await call("set_recurrence", {
        id,
        start: "2028-01-01",
        frequency: "daily",
        timezone: "UTC",
      });
      const window = same ? page : await app.openWindow();
      const old = app.holdNextRequest("begin_window", undefined, window);
      await window.reload();
      await old.received;
      await window.reload();
      if (!same) await page.reload();
      await page
        .locator(".tasks[aria-busy=false] #task-entry-" + id)
        .press("Enter");
      const dialog = page.getByRole("dialog");
      await dialog.getByText("重复任务", { exact: true }).click();
      await dialog.getByLabel("生成实例至").fill("2028-01-02");
      const op = "generate_occurrences";
      const current = app.holdNextRequest(op);
      try {
        await button(dialog, "生成实例").press("Space");
        expect((await current.received).id).toBe(id);
        expect(app.requests("reserve_action")).toHaveLength(1);
        old.release();
        // The first renderer has already gone. Flush its dispatch through
        // the writer in FIFO order without waiting for that renderer.
        await new Promise((ready) => setImmediate(ready));
        await call("workspace_meta");
      } finally {
        old.release();
        current.release();
      }
      expect((await current.delivered).ids).toHaveLength(2);
      expect(app.requests(op)).toHaveLength(1);
      if (!same) await window.close();
      await app.restart();
      const rows = (await call("snapshot")).tasks.filter(
        (t) => t.series_id === id,
      );
      expect(rows.map((t) => t.original_date).sort()).toEqual([
        "2028-01-01",
        "2028-01-02",
      ]);
    },
  );
for (const step of ["回执在途", "正在核对", "等待用户", "已经核对", "已知成功"])
  test("重载后按原任务核对生成进度 · " + step, async ({ app }) => {
    const { page, call } = app;
    const { id } = await call("save_task", {
      task: { title: "不靠回执判断进度" },
    });
    await call("set_recurrence", {
      id,
      start: "2028-01-01",
      frequency: "daily",
      timezone: "UTC",
    });
    await page.clock.setFixedTime(new Date("2028-01-02T05:00:00Z"));
    const d = page.getByRole("dialog");
    const gen = button(d, "生成实例"),
      review = button(d, "已检查保存结果");
    const reload = async () => {
      await page.reload();
      await page
        .locator(".tasks[aria-busy=false] #task-entry-" + id)
        .press("Enter");
      await d.getByText("重复任务", { exact: true }).click();
      await expect(d.getByLabel("生成实例至")).toHaveValue("2028-01-02");
    };
    await reload();
    const op = "generate_occurrences";
    const hold =
      step === "回执在途"
        ? app.holdNextReply(op)
        : step === "正在核对"
          ? app.holdNextRequest("retire_action")
          : null;
    const receipt =
      step === "回执在途"
        ? hold.received
        : step === "已知成功"
          ? app.observeReply(op)
          : app.dropNextReply(op);
    const known = step === "已知成功" || step === "已经核对";
    try {
      await gen.press("Enter");
      expect((await receipt).ids).toHaveLength(2);
      if (hold) await hold.received;
      else if (step !== "已知成功") {
        await expect(review).toBeEnabled();
        if (known) await review.click();
      }
      await reload();
      if (!known) {
        await expect(gen).toBeDisabled();
        await expect(d.getByRole("alert")).toContainText(
          "当前规则的生成进度 · 2028-01-02",
        );
        await review.click();
      } else await expect(review).toHaveCount(0);
      expect(app.requests(op)).toHaveLength(1);
    } finally {
      hold?.release();
    }
    await expect(gen).toBeEnabled();
    await d.getByLabel("生成实例至").fill("2028-01-03");
    const saved = app.observeReply(op);
    await gen.press("Space");
    expect((await saved).ids).toHaveLength(1);
    expect(app.requests(op).map((r) => r.through)).toEqual([
      "2028-01-02",
      "2028-01-03",
    ]);
    await app.restart();
    const rows = (await call("snapshot")).tasks.filter(
      (t) => t.series_id === id,
    );
    expect(rows.map((t) => t.original_date).sort()).toEqual([
      "2028-01-01",
      "2028-01-02",
      "2028-01-03",
    ]);
    for (const row of rows)
      expect((await call("history", { id: row.id })).events).toHaveLength(1);
  });

for (const op of ["delete_task", "add_step"])
  test("重载后无须恢复任务即可核对 · " + op, async ({ app }) => {
    const { page, call } = app;
    const { id } = await call("save_task", { task: { title: "留在回收站" } });
    await page.reload();
    const entry = page.locator(".tasks[aria-busy=false] #task-entry-" + id);
    await expect(entry).toHaveAttribute("aria-haspopup", "dialog");
    await entry.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveAccessibleName("任务详情");
    await expect(dialog.getByLabel("任务标题")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(entry).toBeFocused();
    await entry.press("Space");
    const lost = app.dropNextReply(op);
    const delayed = app.holdNextRequest("retire_action");
    const open = button(page, "核对任务 · #" + id.slice(-8));
    try {
      if (op === "delete_task") {
        await button(dialog, "删除任务").click();
        await button(dialog, "移至回收站").click();
      } else {
        await dialog.locator("summary").filter({ hasText: "任务步骤" }).click();
        await dialog.getByLabel("步骤名称").fill("归档前");
        await button(dialog, "添加").click();
      }
      await lost;
      await delayed.received;
      if (op !== "delete_task") await call("delete_task", { id });
      const before = await call("history", { id });
      const revision = await call("workspace_meta");
      await page.reload();
      if (op === "add_step") await jump(page, "settings");
      await expect(open).toBeEnabled();
      await expect(open).toHaveAttribute("aria-haspopup", "dialog");
      app.failNextRead("get_task");
      await open.press("Enter");
      await expect(dialog).toHaveAccessibleName("核对任务操作");
      await button(dialog, "重新读取").click();
      await expect(dialog).toContainText("任务当前在回收站");
      if (op === "add_step") await expect(dialog).toContainText("归档前");
      await expect(dialog.getByRole("textbox")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(open).toBeFocused();
      await open.click();
      await expect(dialog).toContainText("留在回收站");
      const acknowledged = app.observeReply("acknowledge_action");
      await button(dialog, "已检查保存结果").click();
      await acknowledged;
      await expect(dialog).toHaveCount(0);
      await expect(open).toHaveCount(0);
      const fallback =
        op === "add_step"
          ? button(page, "刷新工作区")
          : page.getByRole("searchbox", { name: "搜索任务" });
      await expect(fallback).toBeFocused();
      const restart = app.observeReply("begin_window");
      await page.reload();
      expect((await restart).checks).toEqual([]);
      expect(await call("history", { id })).toEqual(before);
      expect(await call("workspace_meta")).toEqual(revision);
    } finally {
      delayed.release();
    }
    expect(app.requests("restore_task")).toHaveLength(0);
    expect(app.requests(op)).toHaveLength(1);
    await app.restart();
    expect((await call("get_task", { id })).deleted).toBe(true);
  });

for (const reached of [true, false])
  test(
    "同一任务待核对结果不互相覆盖 · " + (reached ? "确认已到达" : "确认未送达"),
    async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("save_task", {
        task: { title: "分别核对", notes: "原备注" },
      });
      const initial = (await call("history", { id })).events[0].id;
      await call("update_task", { id, notes: "已修改" });
      await call("set_recurrence", {
        id,
        start: "2028-01-01",
        frequency: "daily",
        timezone: "UTC",
      });
      await page.clock.setFixedTime(new Date("2028-01-02T05:00:00Z"));
      await page.reload();
      const open = () =>
        page
          .locator(".tasks[aria-busy=false] #task-entry-" + id)
          .press("Enter");
      const d = page.getByRole("dialog");
      await open();
      await d.getByText("历史与字段恢复", { exact: true }).click();
      await d
        .getByRole("combobox", { name: "变更记录", exact: true })
        .selectOption(initial);
      await d
        .getByRole("combobox", { name: "字段", exact: true })
        .selectOption("notes");
      await expect(d.locator("pre")).toHaveText("原备注");
      if (reached) app.dropNextReply("acknowledge_action").catch(() => {});
      else app.failNextRead("acknowledge_action");
      const restored = app.observeReply("restore_field");
      await button(d, "恢复此字段").click();
      expect((await restored).notes).toBe("原备注");
      await expect(d).toHaveCount(0);
      await open();
      await d.getByText("重复任务", { exact: true }).click();
      const gen = button(d, "生成实例");
      const op = "generate_occurrences";
      const receipt = app.dropNextReply(op);
      await gen.click();
      expect((await receipt).ids).toHaveLength(2);
      const review = button(d, "已检查保存结果");
      await expect(review).toBeEnabled();
      const pending = app.observeReply("begin_window");
      await page.reload();
      expect((await pending).checks.map((x) => x.action).sort()).toEqual(
        reached ? [op] : [op, "restore_field"],
      );
      await open();
      await d.getByText("重复任务", { exact: true }).click();
      await expect(gen).toBeDisabled();
      await expect(review).toBeEnabled();
      const facts = d.getByRole("alert");
      await expect(facts).toContainText("当前规则的生成进度 · 2028-01-02");
      if (!reached)
        await expect(facts).toContainText("备注 · 当前字段值 · 原备注");
      else await expect(facts).not.toContainText("当前字段值");
      await review.click();
      await expect(gen).toBeEnabled();
      expect(app.requests(op)).toHaveLength(1);
      const restart = app.observeReply("begin_window");
      await page.reload();
      expect((await restart).checks).toEqual([]);
      await app.restart();
      expect(
        (await call("snapshot")).tasks.filter((r) => r.series_id === id),
      ).toHaveLength(2);
    },
  );
