import { join } from "node:path";
import { useEnglish } from "./input-refresh.mjs";
import { test, expect, jump, quick, draftCategory } from "./fixture.mjs";

const button = (r, name) => r.getByRole("button", { name, exact: true });
const dialog = (p) => p.getByRole("dialog");
const results = (p) => p.getByRole("button", { name: /^保存结果 ·/ });
async function calendar(page) {
  await jump(page, "calendar");
  await button(page, "添加任务").click();
  return dialog(page);
}
async function close(page, escape = false) {
  const d = dialog(page);
  if (escape) await page.keyboard.press("Escape");
  else await button(d, "关闭").click();
  await expect(d).toHaveCount(0);
}
async function loseReply(page, corrupt = false) {
  await page.evaluate((corrupt) => {
    const bridge = window.__TAURI_INTERNALS__,
      invoke = bridge.invoke;
    bridge.invoke = async (cmd, args) => {
      if (cmd !== "dispatch" || args.op !== "save_task")
        return invoke(cmd, args);
      bridge.invoke = invoke;
      const task = await invoke(cmd, args);
      if (corrupt) return { ...task, notes: "旧备注" };
      throw Error("stale_version");
    };
  }, corrupt);
}
for (const calendarEntry of [false, true]) {
  const entry = calendarEntry ? "日历" : "快速";
  test(
    "清单改名拒绝不误报任务更新且可以继续新增 · " + entry,
    async ({ app }) => {
      const { page, call } = app;
      const list = await call("create_list", { name: "原清单" });
      await page.reload();
      const root = calendarEntry ? await calendar(page) : quick(page);
      const field = root.getByLabel(calendarEntry ? "任务标题" : "添加待办");
      await field.fill("周末采购");
      await button(root, "所属清单").click();
      await root.getByRole("radio", { name: "原清单" }).click();
      const held = app.holdNextRequest("save_task");
      try {
        await field.press("Enter");
        await held.received;
        await call("rename_list", { id: list.id, name: "新清单" });
      } finally {
        held.release();
      }
      await expect(held.delivered).rejects.toThrow("stale_version");
      expect((await call("snapshot")).tasks).toHaveLength(0);
      await expect(root.getByRole("alert")).toContainText(
        "清单或标签已变化，本次新增未执行",
      );
      await expect(field).toHaveValue("周末采购");
      await expect(button(root, "所属清单")).toContainText("新清单");
      const saved = app.observeReply("save_task");
      await field.press("Enter");
      const task = await saved;
      expect(app.requests("save_task")).toHaveLength(2);
      await app.restart();
      expect((await call("get_task", { id: task.id })).list_id).toBe(list.id);
    },
  );
  test(
    "标题超过字节限制后保留原输入并说明修正办法 · " + entry,
    async ({ app }) => {
      const { page, call } = app;
      const root = calendarEntry ? await calendar(page) : quick(page);
      const field = root.getByLabel(calendarEntry ? "任务标题" : "添加待办");
      await field.fill("中".repeat(683));
      const sent = app.observeReply("save_task");
      await field.press("Enter");
      await expect(sent).rejects.toThrow("invalid_field: title");
      await expect(root.getByRole("alert")).toContainText("标题过长");
      await expect(root.getByRole("alert")).not.toContainText("invalid_field");
      await expect(field).toHaveValue("中".repeat(683));
      expect((await call("snapshot")).tasks).toHaveLength(0);
      const good = "中".repeat(682) + "ab";
      await field.fill(good);
      const done = app.observeReply("save_task");
      await field.press("Enter");
      await done;
      await app.restart();
      expect((await call("snapshot")).tasks).toMatchObject([{ title: good }]);
    },
  );
}

for (const overlapping of [true, false]) {
  test(
    "详情已关闭后收到拒绝，恢复输入保留并发修改 · " +
      (overlapping ? "相同字段" : "其他字段"),
    async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("save_task", {
        task: { title: "甲", notes: "旧备注" },
      });
      await page.reload();
      await page.locator("#task-entry-" + id).click();
      const d = dialog(page);
      const notes = d.getByLabel("备注");
      await notes.fill("甲 · 本地备注");
      const held = app.holdNextRequest("save_task");
      try {
        await button(d, "保存").click();
        await held.received;
        await close(page, overlapping);
        await call("update_task", {
          id,
          priority: "important",
          ...(overlapping ? { notes: "远端备注" } : {}),
        });
      } finally {
        held.release();
      }
      await expect(held.delivered).rejects.toThrow("stale_version");
      await expect(results(page)).toContainText("未能保存");
      await jump(page, "settings");
      await results(page).click();
      await expect(d).toContainText("任务已更新");
      await button(d, "恢复草稿").click();
      await expect(notes).toHaveValue("甲 · 本地备注");
      await expect(d.getByLabel("标记重要")).toBeChecked();
      if (overlapping) {
        await expect(d).toContainText("远端备注");
        await expect(button(d, "保存")).toBeDisabled();
        await notes.press("Control+Enter");
        expect(app.requests("save_task")).toHaveLength(1);
        expect((await call("get_task", { id })).notes).toBe("远端备注");
        await button(d, "已核对，继续编辑").click();
      }
      const accepted = app.observeReply("save_task");
      await button(d, "保存").click();
      await accepted;
      const [first, second] = app.requests("save_task");
      expect(second.idempotency_key).not.toBe(first.idempotency_key);
      expect(second.task).not.toHaveProperty("priority");
      await expect(d).toHaveCount(0);
      await expect(results(page)).toHaveCount(0);
      await app.restart();
      expect(await call("get_task", { id })).toMatchObject({
        notes: "甲 · 本地备注",
        priority: "important",
      });
    },
  );
}

test("日历新增已关闭后拒绝，恢复草稿保留日期、备注与已确认分类", async ({
  app,
}) => {
  const { page, call } = app;
  const d = await calendar(page);
  const title = d.getByLabel("任务标题");
  await title.fill("中".repeat(683));
  await d.getByLabel("备注").fill("保留  输入");
  await draftCategory(d, "所属清单", "新建清单甲");
  await draftCategory(d, "标签", "新建标签甲");
  const held = app.holdNextRequest("save_task");
  try {
    await title.press("Enter");
    await held.received;
    await close(page);
  } finally {
    held.release();
  }
  await expect(held.delivered).rejects.toThrow("invalid_field: title");
  await expect(results(page)).toContainText("未能保存");
  expect((await call("snapshot")).tasks).toHaveLength(0);
  await results(page).click();
  await button(d, "恢复草稿").click();
  await expect(title).toHaveValue("中".repeat(683));
  await expect(d.getByLabel("备注")).toHaveValue("保留  输入");
  await expect(button(d, "所属清单")).toContainText("新建清单甲");
  await expect(button(d, "标签")).toContainText("新建标签甲");
  await title.fill("新标题");
  const saved = app.observeReply("save_task");
  await title.press("Enter");
  await saved;
  const [first, next] = app.requests("save_task");
  expect(next.task.planned_date).toBeTruthy();
  expect(next.task.planned_date).toBe(first.task.planned_date);
  await app.restart();
  const { tasks, lists, tags } = await call("snapshot");
  expect(lists).toHaveLength(2);
  expect(tags).toHaveLength(1);
  expect(tasks).toMatchObject([
    {
      title: "新标题",
      notes: "保留  输入",
      list_id: lists.find((l) => l.name === "新建清单甲").id,
      tag_ids: [tags[0].id],
    },
  ]);
});

for (const escape of [false, true]) {
  test(
    "日历新增未知结果，关闭后仍可用原请求重试 · " +
      (escape ? "Escape" : "关闭"),
    async ({ app }) => {
      const { page, call } = app;
      const d = await calendar(page),
        title = d.getByLabel("任务标题");
      await title.fill("仅一项");
      if (escape) app.failNextRead("save_task");
      else app.dropNextReply("save_task");
      await title.press("Enter");
      await expect(button(d, "重试上次保存")).toBeEnabled();
      await expect(title).toBeDisabled();
      await expect(d.getByRole("button", { name: /放弃/ })).toHaveCount(1);
      await expect(button(d, "放弃本地草稿")).toBeEnabled();
      await close(page, escape);
      await expect(results(page)).toContainText("保存结果未确认");
      expect((await call("snapshot")).tasks).toHaveLength(escape ? 0 : 1);
      await results(page).click();
      const retry = button(d, "重试上次保存");
      const held = app.holdNextReply("save_task");
      try {
        await retry.click();
        await held.received;
        await expect(retry).toHaveCount(0);
        await close(page);
        await results(page).click();
        await expect(retry).toHaveCount(0);
      } finally {
        held.release();
      }
      await held.delivered;
      await expect(d).toContainText("本机已保存");
      const [request] = app.requests("save_task");
      expect(app.requests("save_task")).toEqual([request, request]);
      await app.restart();
      const { tasks } = await call("snapshot");
      expect(tasks).toMatchObject([{ title: "仅一项" }]);
      expect((await call("history", { id: tasks[0].id })).events).toHaveLength(
        1,
      );
    },
  );
}

for (const mode of ["日历新增", "详情", "陈旧备注回执"]) {
  test(
    "关闭后保存结果未知，重新读取与通知不替代幂等回放 · " + mode,
    async ({ app }) => {
      const { page, call } = app;
      const d = dialog(page);
      if (mode === "日历新增") {
        await calendar(page);
        await d.getByLabel("任务标题").fill("甲");
      } else {
        const row = await call("save_task", {
          task: { title: "甲", notes: "旧备注" },
        });
        await page.reload();
        await page.locator("#task-entry-" + row.id).click();
      }
      await d.getByLabel("备注").fill("新备注");
      await loseReply(page, mode === "陈旧备注回执");
      const held = app.holdNextReply("save_task");
      let task;
      try {
        await button(d, "保存").click();
        task = await held.received;
        await close(page);
        await app.notify();
      } finally {
        held.release();
      }
      await held.delivered;
      await expect(results(page)).toContainText("保存结果未确认");
      await results(page).click();
      await d.locator("summary").filter({ hasText: "查看输入" }).click();
      await expect(d).toContainText("新备注");
      const replay = app.observeReply("save_task");
      await button(d, "重试上次保存").click();
      expect(await replay).toEqual(task);
      await expect(d).toContainText("本机已保存");
      const [request] = app.requests("save_task");
      expect(app.requests("save_task")).toEqual([request, request]);
      await app.restart();
      expect((await call("snapshot")).tasks).toMatchObject([
        { id: task.id, notes: "新备注", version: task.version },
      ]);
      expect((await call("history", { id: task.id })).events).toHaveLength(
        mode === "日历新增" ? 1 : 2,
      );
    },
  );
}

for (const viaQuick of [false, true]) {
  test(
    "未核实的新增只拦截相同内容，明确另建与原请求重放各自唯一 · " +
      (viaQuick ? "快速" : "日历"),
    async ({ app }) => {
      const { page, call } = app;
      const d = await calendar(page),
        title = d.getByLabel("任务标题");
      await title.fill("相同");
      app.dropNextReply("save_task");
      await title.press("Enter");
      await expect(button(d, "重试上次保存")).toBeEnabled();
      await close(page);
      const [first] = app.requests("save_task");
      if (viaQuick) await jump(page, "all");
      else await button(page, "添加任务").click();
      const area = viaQuick ? quick(page) : d;
      const field = viaQuick ? area.getByLabel("添加待办") : title;
      await field.fill("相同");
      if (viaQuick)
        await area
          .locator("[data-time-field=planned_date]")
          .fill(first.task.planned_date);
      await field.press("Enter");
      const another = button(area, "仍要另建");
      await expect(another).toBeEnabled();
      expect(app.requests("save_task")).toEqual([first]);
      const next = app.observeReply("save_task");
      if (viaQuick) {
        // A different schedule with the same title is an independent task.
        await area.locator("[data-time-field=planned_date]").fill("2025-01-01");
        await field.press("Enter");
      } else await another.click();
      await next;
      if (viaQuick) await expect(field).toHaveValue("");
      else await expect(d).toHaveCount(0);
      const second = app.requests("save_task")[1];
      expect(second.idempotency_key).not.toBe(first.idempotency_key);
      expect(second.task).toEqual(
        viaQuick ? { ...first.task, planned_date: "2025-01-01" } : first.task,
      );
      await results(page).click();
      const replay = app.observeReply("save_task");
      await button(d, "重试上次保存").click();
      await replay;
      await expect(d).toContainText("本机已保存");
      expect(app.requests("save_task")).toEqual([first, second, first]);
      await app.restart();
      expect((await call("snapshot")).tasks).toHaveLength(2);
    },
  );
}

test("连续关闭三次，较早拒绝与两笔成功逐笔交付，不打断新草稿", async ({
  app,
}) => {
  const { page, call } = app;
  const d = await calendar(page),
    title = d.getByLabel("任务标题");
  const failed = app.holdNextRequest("save_task");
  try {
    await title.fill("超".repeat(683));
    await title.press("Enter");
    await failed.received;
    await close(page);
    for (const name of ["后发甲", "后发乙"]) {
      const ack = app.holdNextReply("save_task");
      try {
        await button(page, "添加任务").click();
        await title.fill(name);
        await title.press("Enter");
        await ack.received;
        await close(page, true);
      } finally {
        ack.release();
      }
      await ack.delivered;
    }
    await button(page, "添加任务").click();
    await title.fill("保留新输入");
  } finally {
    failed.release();
  }
  await expect(failed.delivered).rejects.toThrow("invalid_field: title");
  await expect(title).toHaveValue("保留新输入");
  await button(d, "取消修改").click();
  await results(page).click();
  const rows = d.getByRole("listitem");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("标题过长");
  for (const [i, name] of ["后发甲", "后发乙"].entries()) {
    await expect(rows.nth(i + 1)).toContainText(name);
    await expect(button(rows.nth(i + 1), "知道了")).toHaveAccessibleDescription(
      new RegExp(name + ".*第 " + (i + 2) + " 笔"),
    );
    await expect(rows.nth(i + 1)).toContainText("本机已保存");
    await expect(rows.nth(i + 1)).toContainText(
      app.requests("save_task")[i + 1].task.planned_date,
    );
  }
  await button(d, "清除 2 条已保存提示").click();
  await expect(rows).toHaveCount(1);
  await button(d, "恢复草稿").click();
  await expect(title).toHaveValue("超".repeat(683));
  expect(app.requests("save_task")).toHaveLength(3);
  await app.restart();
  expect((await call("snapshot")).tasks.map((x) => x.title).sort()).toEqual(
    ["后发甲", "后发乙"].sort(),
  );
});

test("旧新增迟到时不得写入已替换的工作区，清除核对入口并放行同名新请求", async ({
  app,
}) => {
  const { page, call } = app,
    path = join(app.directory, "恢复.lcb");
  await call("save_task", { task: { title: "恢复的任务" } });
  await call("backup", { path });
  await app.restart(true);
  const d = await calendar(page),
    title = d.getByLabel("任务标题");
  await title.fill("新增");
  const req = app.holdNextRequest("save_task");
  try {
    await title.press("Enter");
    await req.received;
    await close(page);
    await expect(results(page)).toContainText("正在保存");
    await call("restore_backup", { path });
    await app.notify();
    await expect(results(page)).toHaveCount(0);
  } finally {
    req.release();
  }
  await expect(req.delivered).rejects.toThrow("workspace_changed");
  await calendar(page);
  await title.fill("新增");
  await title.press("Enter");
  await expect(d).toHaveCount(0);
  await expect(results(page)).toHaveCount(0);
  const [old, current] = app.requests("save_task");
  expect(old.expected_workspace_id).not.toBe(current.expected_workspace_id);
  await app.restart();
  expect((await call("snapshot")).tasks.map((x) => x.title).sort()).toEqual(
    ["恢复的任务", "新增"].sort(),
  );
});

test("恢复失败草稿先重读，失败关闭可重试，任务已移动必须核对", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "待移动" } });
  const list = await call("create_list", { name: "新清单" });
  await page.reload();
  await page.locator("#task-entry-" + id).click();
  const d = dialog(page),
    notes = d.getByLabel("备注");
  await notes.fill("保留备注");
  const held = app.holdNextRequest("save_task");
  try {
    await button(d, "保存").click();
    await held.received;
    await close(page);
    await call("update_task", { id, list_id: list.id, title: "新标题" });
  } finally {
    held.release();
  }
  await expect(held.delivered).rejects.toThrow("stale_version");
  await expect(results(page)).toContainText("未能保存");
  app.failNextRead("get_task");
  await results(page).click();
  await button(d, "恢复草稿").click();
  await expect(button(d, "重新读取")).toBeVisible();
  await close(page);
  await results(page).click();
  await button(d, "恢复草稿").click();
  await expect(notes).toHaveValue("保留备注");
  await expect(d.getByLabel("任务标题")).toHaveValue("新标题");
  await expect(button(d, "所属清单")).toContainText("新清单");
  await expect(button(d, "保存")).toBeDisabled();
  await button(d, "已核对，继续编辑").click();
  await button(d, "保存").click();
  await expect(d).toHaveCount(0);
  expect(app.requests("save_task")).toHaveLength(2);
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject({
    list_id: list.id,
    title: "新标题",
    notes: "保留备注",
  });
});

for (const en of [true, false])
  test(
    "保存、勾选失败及新增结果同时可达 · " + (en ? "英文 125%" : "中文"),
    async ({ app }) => {
      const { page: p, call } = app;
      const { id } = await call("save_task", {
        task: { title: "待核对", planned_date: "2027-01-02" },
      });
      if (en) await useEnglish(p);
      await p.reload();
      await jump(p, "calendar");
      await button(p, en ? "Add task" : "添加任务").click();
      const d = p.getByRole("dialog"),
        title = d.locator("#detail-title");
      await title.fill("保留未知");
      app.dropNextReply("save_task");
      await title.press("Enter");
      await expect(
        button(d, en ? "Retry previous save" : "重试上次保存"),
      ).toBeEnabled();
      await p.keyboard.press("Escape");
      await jump(p, "planned");
      await button(p, en ? "Select" : "选择").click();
      const hold = app.holdNextRequest("check_task_selection");
      try {
        await p
          .locator(".task-row")
          .filter({ has: p.locator("#task-entry-" + id) })
          .locator("input")
          .click();
        expect((await hold.received).id).toBe(id);
        await call("update_task", { id, notes: "后台变更" });
      } finally {
        hold.release();
      }
      await expect(hold.delivered).rejects.toThrow("stale_version");
      const field = p.locator("#quick-title");
      await field.fill("新建");
      await field.press("Enter");
      const show = button(p, en ? "View task" : "查看任务");
      await show.click();
      await d.getByLabel(en ? "Notes" : "备注", { exact: true }).fill("改备注");
      await button(d, en ? "Save" : "保存").click();
      await expect(d).toHaveCount(0);

      const nav = button(p, en ? "Open navigation" : "打开导航");
      const delivery = button(p, en ? "Save results · 1" : "保存结果 · 1");
      const controls = [
        delivery,
        button(p, en ? "Review unselected tasks (1)" : "查看未选中的任务（1）"),
        button(p, en ? "Dismiss error" : "关闭错误"),
        show,
        button(p, en ? "Dismiss saved notice" : "关闭保存提示"),
      ];
      await expect(p.locator(".saved-note")).toBeVisible();
      if (en)
        await p.evaluate(() => (document.documentElement.style.zoom = "125%"));
      for (const width of [340, 521, 721, 901, 1051, 1280, 340]) {
        await p.setViewportSize({ width, height: 360 });
        await expect(nav).toHaveCount(width <= 720 ? 1 : 0);
        const visible = width <= 720 ? [nav, ...controls] : controls;
        const boxes = await Promise.all(visible.map((b) => b.boundingBox()));
        let left = 0;
        for (const box of boxes) {
          expect(box.x).toBeGreaterThanOrEqual(left);
          left = box.x + box.width;
        }
        expect(left).toBeLessThanOrEqual(width);
        expect(
          await p
            .locator(".top-bar,.workspace-status")
            .evaluateAll((elements) =>
              elements.map((e) => e.scrollWidth - e.clientWidth),
            ),
        ).toEqual([0, 0]);
      }
      await delivery.click();
      await expect(d).toContainText("保留未知");
      await button(d, en ? "Retry previous save" : "重试上次保存").click();
      await expect(d).toContainText(en ? "Saved on this device" : "本机已保存");
      const [first] = app.requests("save_task");
      expect(app.requests("save_task").at(-1)).toEqual(first);
      expect(
        (await call("snapshot")).tasks.filter(
          (row) => row.title === "保留未知",
        ),
      ).toHaveLength(1);
    },
  );
