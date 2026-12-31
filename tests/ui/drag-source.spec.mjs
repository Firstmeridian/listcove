// Use the mouse for the whole gesture. In Chromium the drag source can
// change *after* pointerdown even with the button still held.
import { test, expect, jump, hold } from "./fixture.mjs";

const ready = (page) => page.locator(".tasks[aria-busy=false] .task-row");
const cancellation = (page) =>
  page.getByRole("status").filter({ hasText: "操作期间内容已更新" });
const paint = (page) =>
  page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await Promise.allSettled(
      document
        .querySelector(".tasks")
        .getAnimations({ subtree: true })
        .filter((a) => a.effect.getTiming().iterations !== Infinity)
        .map((a) => a.finished),
    );
  });

async function prepare(app, shared) {
  const { page, call } = app;
  const list = await call("create_list", { name: "清单 A" });
  const ids = [];
  for (const title of shared ? ["一", "二", "三"] : ["一", "二"])
    ids.push(
      (await call("save_task", { task: { title, list_id: list.id } })).id,
    );
  const arrange = (order) => call("reorder", { list_id: list.id, order });
  if (shared) await arrange(ids);
  const stored = async () =>
    (await call("workspace_meta")).views.find((v) => v.id === list.id)?.order;
  await page.reload();
  await jump(page, "list/" + list.id);
  const manual = async () => {
    await page.getByLabel("排序方式").selectOption("manual");
    await expect(ready(page)).toHaveCount(ids.length);
    await expect(ready(page).first().locator("[draggable=true]")).toBeVisible();
    await paint(page);
  };
  await manual();
  await page.evaluate(() => {
    window.dragEvents = [];
    for (const type of ["pointerdown", "dragstart", "drop", "dragend"])
      document.addEventListener(
        type,
        (e) => {
          const row = e.target.closest(".task-row");
          if (row && e.isTrusted)
            window.dragEvents.push([
              type,
              row.querySelector("strong").textContent,
            ]);
        },
        true,
      );
  });
  return { ids, list, stored, manual, arrange };
}
async function press(page) {
  const handle = ready(page).first().locator("[draggable=true]");
  await handle.hover();
  const r = await handle.boundingBox();
  await page.mouse.down();
  return async () =>
    page.mouse.move(r.x - 10, r.y + r.height / 2, { steps: 8 });
}
async function drop(page) {
  const r = await ready(page).last().boundingBox();
  await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2, { steps: 16 });
  await page.mouse.move(r.x + r.width / 2 + 1, r.y + r.height / 2);
  await page.mouse.up();
  await paint(page);
}
async function refreshRows(app, count) {
  const read = app.observeReply("search_tasks");
  await app.notify();
  await read;
  await expect(ready(app.page)).toHaveCount(count);
  await paint(app.page);
}
async function retry(app, view, original) {
  const { page } = app;
  await view.manual();
  const count = app.requests("reorder").length;
  const saved = app.observeReply("reorder");
  await ready(page)
    .first()
    .locator("[draggable=true]")
    .dragTo(ready(page).last());
  await saved;
  const next = [...original.slice(1), original[0]];
  expect(app.requests("reorder").slice(count)).toMatchObject([{ order: next }]);
  await app.restart();
  expect(await view.stored()).toEqual(next);
}

for (const shared of [false, true]) {
  for (const timing of ["首次移动前", "开始拖动后", "仅备注"]) {
    test(
      "拖动来源 · " + (shared ? "并发重排" : "清单改名") + " · " + timing,
      async ({ app }) => {
        const { page, call } = app;
        const view = await prepare(app, shared);
        const { ids, list } = view;
        const peer = [ids[1], ids[0], ids[2]];
        const allow = timing === "仅备注";
        const start = await press(page);
        const events = () => page.evaluate(() => window.dragEvents);
        expect(await events()).toEqual([["pointerdown", "一"]]);
        if (timing === "开始拖动后") {
          await start();
          expect((await events()).at(-1)).toEqual(["dragstart", "一"]);
        }
        if (allow) await call("update_task", { id: ids[0], notes: "备注更新" });
        else if (shared) await view.arrange(peer);
        else await call("rename_list", { id: list.id, name: "清单 B" });
        if (allow && shared) {
          // Cross the threshold only after the response and the new rows.
          const read = app.holdNextReply("search_tasks");
          await app.notify();
          await read.received;
          try {
            await expect(page.locator(".tasks")).toHaveAttribute(
              "aria-busy",
              "true",
            );
            expect(await events()).toEqual([["pointerdown", "一"]]);
          } finally {
            read.release();
          }
          await read.delivered;
          await expect(ready(page)).toHaveCount(ids.length);
          await paint(page);
        } else await refreshRows(app, ids.length);
        if (shared)
          await expect(ready(page).locator("strong")).toHaveText(
            allow ? ["一", "二", "三"] : ["二", "一", "三"],
          );
        else
          await expect(page.locator("h1")).toHaveText(
            allow ? "清单 A" : "清单 B",
          );
        const saved = allow && app.observeReply("reorder");
        await drop(page);
        if (saved) await saved;
        const trusted = await events();
        expect(trusted.map((e) => e[0])).toContain("dragstart");
        if (allow || timing === "开始拖动后")
          expect(trusted.map((e) => e[0])).toContain("drop");
        const calls = app.requests("reorder").length;
        const interrupted = await cancellation(page).count();
        await app.restart();
        const after = await view.stored();
        expect({ calls, after, interrupted }).toEqual({
          calls: allow ? 1 : 0,
          after: allow ? [...ids.slice(1), ids[0]] : shared ? peer : undefined,
          interrupted: allow ? 0 : 1,
        });
        if (allow)
          expect((await call("get_task", { id: ids[0] })).notes).toBe(
            "备注更新",
          );
        else await retry(app, view, shared ? peer : ids);
      },
    );
  }
}

for (const change of ["清单改回", "标题改回", "中途取消"]) {
  test("第一次移动前" + change + "，旧按下不得授权新拖动", async ({ app }) => {
    const { page, call } = app;
    const view = await prepare(app, false);
    await press(page);
    if (change === "中途取消") {
      await page.mouse.up();
      const handle = ready(page).first().locator("[draggable=true]");
      const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
      await handle.dispatchEvent("dragstart", { dataTransfer });
      await ready(page).last().dispatchEvent("drop", { dataTransfer });
      await dataTransfer.dispose();
    } else {
      for (const revert of [false, true]) {
        if (change === "清单改回")
          await call("rename_list", {
            id: view.list.id,
            name: revert ? "清单 A" : "清单 B",
          });
        else
          await call("update_task", {
            id: view.ids[0],
            title: revert ? "一" : "新标题",
          });
        await refreshRows(app, 2);
        await expect(page.locator("h1")).toHaveText(
          change === "清单改回" && !revert ? "清单 B" : "清单 A",
        );
        await expect(ready(page).first().locator("strong")).toHaveText(
          change === "标题改回" && !revert ? "新标题" : "一",
        );
      }
      await drop(page);
    }
    expect(app.requests("reorder")).toHaveLength(0);
    await expect(cancellation(page)).toBeVisible();
    expect(await view.stored()).toBeUndefined();
    await retry(app, view, view.ids);
  });
}

for (const change of [
  "替代按钮改名",
  "清单改名",
  "源标题",
  "目标标题",
  "另一端重排",
  "无关备注",
]) {
  test("排列已派发后" + change + " · 写入时复核", async ({ app }) => {
    const { page, call } = app;
    const view = await prepare(app, true);
    const { ids, list } = view;
    const pending = app.holdNextRequest("reorder");
    const arrow = change === "替代按钮改名";
    if (arrow) await page.getByRole("button", { name: "下移 一" }).click();
    else {
      await press(page);
      await drop(page);
    }
    const request = await pending.received;
    expect(request.order).toEqual(
      arrow ? [ids[1], ids[0], ids[2]] : [ids[1], ids[2], ids[0]],
    );
    const peer = [ids[1], ids[0], ids[2]];
    let before;
    try {
      if (change.includes("改名"))
        await call("rename_list", { id: list.id, name: "新名称" });
      else if (change === "另一端重排") await view.arrange(peer);
      else if (change === "无关备注")
        await call("update_task", { id: ids[0], notes: "只改备注" });
      else
        await call("update_task", {
          id: change === "源标题" ? ids[0] : ids[2],
          title: "改后",
        });
      before = await call("workspace_meta");
    } finally {
      pending.release();
    }
    if (change === "无关备注") {
      await pending.delivered;
      await app.restart();
      expect(await view.stored()).toEqual([ids[1], ids[2], ids[0]]);
      expect((await call("get_task", { id: ids[0] })).notes).toBe("只改备注");
    } else {
      await expect(pending.delivered).rejects.toThrow("stale_version");
      await expect(page.getByRole("alert")).toContainText("已更新");
      expect(await call("workspace_meta")).toEqual(before);
      expect(app.requests("reorder")).toHaveLength(1);
      await app.restart();
      const original = change === "另一端重排" ? peer : ids;
      expect(await view.stored()).toEqual(original);
      await retry(app, view, original);
    }
  });
}

test("重排在途只调整唯一名称清单的分组，原排列及新分组都保留", async ({
  app,
}) => {
  const { page, call } = app;
  const group = await call("create_group", { name: "工作" });
  const { ids, list, stored } = await prepare(app, true);
  const pending = app.holdNextRequest("reorder");
  await press(page);
  await drop(page);
  await pending.received;
  try {
    await call("rename_list", { id: list.id, group_id: group.id });
  } finally {
    pending.release();
  }
  await pending.delivered;
  expect(app.requests("reorder")).toHaveLength(1);
  await app.restart();
  expect(await stored()).toEqual([ids[1], ids[2], ids[0]]);
  expect(
    (await call("workspace_meta")).lists.find((x) => x.id === list.id),
  ).toMatchObject({ name: list.name, group_id: group.id });
});

test("鼠标按下前已收到重排，按新首项开始的拖动仍能移动新首项", async ({
  app,
}) => {
  const { page } = app;
  const { ids, arrange, stored } = await prepare(app, true);
  await arrange([ids[1], ids[0], ids[2]]);
  await refreshRows(app, 3);
  await expect(ready(page).locator("strong")).toHaveText(["二", "一", "三"]);
  const saved = app.observeReply("reorder");
  await press(page);
  await drop(page);
  await saved;
  expect(await page.evaluate(() => window.dragEvents.slice(0, 2))).toEqual([
    ["pointerdown", "二"],
    ["dragstart", "二"],
  ]);
  expect(app.requests("reorder")).toHaveLength(1);
  await app.restart();
  expect(await stored()).toEqual([ids[0], ids[2], ids[1]]);
});

test("按下的任务移出清单，后继项不可接手，重新按下后可排序", async ({
  app,
}) => {
  const { page, call } = app;
  const { ids, stored } = await prepare(app, true);
  await press(page);
  await call("update_task", { id: ids[0], list_id: "inbox" });
  await refreshRows(app, 2);
  await expect(ready(page).locator("strong")).toHaveText(["二", "三"]);
  await drop(page);
  expect(app.requests("reorder")).toHaveLength(0);
  expect(await stored()).toEqual(ids);
  const saved = app.observeReply("reorder");
  await press(page);
  await drop(page);
  await saved;
  expect(app.requests("reorder")).toHaveLength(1);
  await app.restart();
  expect(await stored()).toEqual([ids[2], ids[1], ids[0]]);
  expect((await call("get_task", { id: ids[0] })).list_id).toBe("inbox");
});

for (const mode of ["发令前", "发令后", "下移发令后", "交换又改回"]) {
  test("同名清单换组 · " + mode, async ({ app }) => {
    const { page, call } = app;
    const a = await call("create_group", { name: "工作" });
    const b = await call("create_group", { name: "个人" });
    const view = await prepare(app, true);
    const { list, ids } = view;
    await call("rename_list", { id: list.id, group_id: a.id });
    const twin = await call("create_list", { name: list.name, group_id: b.id });
    await refreshRows(app, 3);
    const heading = page.locator("h1");
    await expect(heading).toHaveText("工作 / 清单 A");
    const pending = mode.endsWith("发令后") && app.holdNextRequest("reorder");
    const arrow = mode.startsWith("下移");
    if (arrow) await page.getByRole("button", { name: "下移 一" }).click();
    else {
      await press(page);
      if (pending) await drop(page);
    }
    if (pending) expect((await pending.received).list_id).toBe(list.id);
    let before;
    try {
      for (const back of mode === "交换又改回" ? [false, true] : [false]) {
        await call("rename_list", {
          id: list.id,
          group_id: back ? a.id : b.id,
        });
        await call("rename_list", {
          id: twin.id,
          group_id: back ? b.id : a.id,
        });
        await refreshRows(app, 3);
        await expect(heading).toHaveText(
          back ? "工作 / 清单 A" : "个人 / 清单 A",
        );
      }
      before = await call("workspace_meta");
    } finally {
      if (pending) pending.release();
      else await drop(page);
    }
    if (pending)
      await expect(pending.delivered).rejects.toThrow("stale_version");
    else await expect(cancellation(page)).toBeVisible();
    expect(app.requests("reorder")).toHaveLength(pending ? 1 : 0);
    expect(await call("workspace_meta")).toEqual(before);
    await app.restart();
    expect(await view.stored()).toEqual(ids);
    await jump(page, "list/" + list.id);
    if (arrow) {
      await view.manual();
      const saved = app.observeReply("reorder");
      await page.getByRole("button", { name: "下移 一" }).click();
      await saved;
      expect(app.requests("reorder")).toHaveLength(2);
      await app.restart();
      expect(await view.stored()).toEqual([ids[1], ids[0], ids[2]]);
    } else await retry(app, view, ids);
    expect(
      (await call("workspace_meta")).views.find((v) => v.id === twin.id),
    ).toBeUndefined();
  });
}

for (const mode of [
  "查询期间改备注",
  "查询前起拖",
  "查询期间改名",
  "无刷新",
  "松开后才返回",
  "查询期间重排",
  "查询期间改标题",
]) {
  test("跨越拖动阈值 · " + mode, async ({ app }) => {
    const { page, call } = app;
    const view = await prepare(app, true);
    const { ids, list } = view;
    const peer = [ids[1], ids[0], ids[2]];
    const allow = ["查询期间改备注", "查询前起拖", "无刷新"].includes(mode);
    const early = mode === "松开后才返回";
    const note = ["查询期间改备注", "查询前起拖", "松开后才返回"].includes(
      mode,
    );
    const start = await press(page);
    const log = () => page.evaluate(() => window.dragEvents);
    expect(await log()).toEqual([["pointerdown", "一"]]);
    if (mode === "查询前起拖") {
      await start();
      expect((await log()).at(-1)).toEqual(["dragstart", "一"]);
    }
    if (mode !== "无刷新") {
      if (note) await call("update_task", { id: ids[0], notes: "仅改备注" });
      else if (mode === "查询期间重排") await view.arrange(peer);
      else if (mode === "查询期间改标题")
        await call("update_task", { id: ids[0], title: "新标题" });
      else await call("rename_list", { id: list.id, name: "另一个清单" });
      const gate = app.holdNextReply("search_tasks");
      await app.notify();
      await gate.received;
      try {
        await expect(page.locator(".tasks")).toHaveAttribute(
          "aria-busy",
          "true",
        );
        await paint(page);
        if (mode !== "查询前起拖") await start();
        if (early) {
          const r = await page.locator(".task-row").last().boundingBox();
          await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2, {
            steps: 10,
          });
          await page.mouse.up();
        }
        expect(app.requests("reorder")).toHaveLength(0);
      } finally {
        gate.release();
      }
      await gate.delivered;
      await expect(ready(page)).toHaveCount(3);
      await paint(page);
    }
    if (!early) await drop(page);
    const trace = await log();
    const writes = app.requests("reorder");
    const next = [ids[1], ids[2], ids[0]];
    const original = mode === "查询期间重排" ? peer : ids;
    if (!allow && !early && trace.some(([e]) => e === "dragstart"))
      await expect(cancellation(page)).toBeVisible();
    await app.restart();
    expect(await view.stored()).toEqual(allow ? next : original);
    expect(writes.map((r) => r.order)).toEqual(allow ? [next] : []);
    if (note)
      expect((await call("get_task", { id: ids[0] })).notes).toBe("仅改备注");
    if (allow) {
      expect(trace.slice(0, 3)).toEqual([
        ["pointerdown", "一"],
        ["dragstart", "一"],
        ["drop", "三"],
      ]);
    } else {
      await jump(page, "list/" + list.id);
      await retry(app, view, original);
    }
  });
}

test("按住拖柄时旧行不可激活，返回后仍可按新备注拖动", async ({ app }) => {
  const { page, call } = app;
  const { ids, stored } = await prepare(app, true);
  await page.getByRole("button", { name: "选择", exact: true }).click();
  const start = await press(page);
  const read = app.holdNextReply("search_tasks");
  await call("update_task", { id: ids[0], notes: "保留提醒" });
  await app.notify();
  await read.received;
  try {
    await expect(page.locator(".tasks")).toHaveAttribute("aria-busy", "true");
    // Exercise activation without a new pointerdown (including click from code).
    const focused = await page
      .locator(".task-row")
      .first()
      .evaluate((row) => {
        const result = [];
        for (const selector of [
          ".star",
          ".toggle-complete",
          "input[type=checkbox]",
          ".move-buttons button:last-child",
          ".task-content",
        ]) {
          const node = row.querySelector(selector);
          node.focus();
          result.push(document.activeElement === node);
          node.click();
        }
        return result;
      });
    expect(focused).toEqual([false, false, false, false, false]);
    await paint(page);
    for (const op of [
      "update_task",
      "set_task_completed",
      "check_task_selection",
      "reorder",
      "get_task",
    ])
      expect(app.requests(op)).toEqual([]);
    await start();
  } finally {
    read.release();
  }
  await read.delivered;
  await expect(ready(page)).toHaveCount(3);
  const saved = app.observeReply("reorder");
  await drop(page);
  await saved;
  expect(app.requests("reorder")).toHaveLength(1);
  await app.restart();
  expect(await stored()).toEqual([ids[1], ids[2], ids[0]]);
  expect(await call("get_task", { id: ids[0] })).toMatchObject({
    state: "open",
    priority: "normal",
    notes: "保留提醒",
  });
});

for (const change of ["离线移回", "回收站恢复", "另一清单新增", "只改备注"]) {
  test("重排等待宿主时 · " + change, async ({ app }) => {
    const { page, call } = app;
    const view = await prepare(app, true);
    const { ids, list, stored } = view;
    const [a, b, c] = ids;
    const restore = change === "回收站恢复";
    const returned = restore || change === "离线移回";
    if (restore) await call("delete_task", { id: b });
    else await call("update_task", { id: b, list_id: "inbox" });
    await refreshRows(app, 2);
    if (change === "离线移回")
      await call("test_prepare_peer", [
        { op: "update_task", input: { id: b, list_id: list.id } },
      ]);
    const pending = app.holdNextRequest("reorder");
    if (restore || change === "另一清单新增")
      await page.getByRole("button", { name: "下移 一" }).click();
    else
      await ready(page)
        .first()
        .locator("[draggable]")
        .dragTo(ready(page).last());
    expect((await pending.received).order).toEqual([c, a]);
    let before;
    try {
      if (restore) await call("restore_task", { id: b });
      else if (returned) await call("test_merge_peer");
      else if (change === "只改备注")
        await call("update_task", { id: a, notes: "应保留" });
      else await call("save_task", { task: { title: "收集箱新任务" } });
      before = await call("workspace_meta");
    } finally {
      pending.release();
    }
    const result = await pending.delivered.then(
      () => "saved",
      (e) => e.message,
    );
    expect(app.requests("reorder")).toHaveLength(1);
    expect(await stored()).toEqual(returned ? ids : [c, a, b]);
    if (returned) {
      expect(result).toBe("stale_version");
      expect(await call("workspace_meta")).toEqual(before);
      await expect(page.getByRole("alert")).toContainText("已更新");
      await expect(ready(page)).toHaveCount(3);
      await retry(app, view, ids);
    } else {
      expect(result).toBe("saved");
      await app.restart();
      expect(await stored()).toEqual([c, a, b]);
      if (change === "只改备注")
        expect((await call("get_task", { id: a })).notes).toBe("应保留");
    }
    expect((await call("get_task", { id: b })).list_id).toBe(
      returned ? list.id : "inbox",
    );
  });
}

// The view revision and both adjacent buttons can remain unchanged when
// *another* member moves. Check the hidden reference after it comes back.
for (const [change, key, up] of [
  ["首项移出", true, false],
  ["首项移出后鼠标停在原位", false, false],
  ["首项删除", true, true],
  ["首项移回", true, false],
  ["尾项移出", false, true],
  ["尾项移回", false, false],
  ["尾项替换", false, true],
  ["新增成员", true, false],
  ["按下前移出", true, false],
  ["另一清单新增", false, false],
  ["仅改备注", true, true],
  ["查询失败后恢复", true, false],
]) {
  test("排列按钮沿用整列 · " + change, async ({ app }) => {
    const { page, call } = app;
    const { list, ids, stored } = await prepare(app, true);
    const [a, b, c] = ids;
    const tail = change.startsWith("尾");
    const peer = tail ? c : a;
    const [x, y] = tail ? [a, b] : [b, c];
    const prior = change === "按下前移出";
    const allow = prior || ["另一清单新增", "仅改备注"].includes(change);
    const deleted = change === "首项删除";
    const moveOut = () =>
      deleted
        ? call("delete_task", { id: peer })
        : call("update_task", { id: peer, list_id: "inbox" });
    const restore = () =>
      deleted
        ? call("restore_task", { id: peer })
        : call("update_task", { id: peer, list_id: list.id });
    const button = page
      .locator("#task-entry-" + (up ? y : x))
      .locator("..")
      .getByRole("button", { name: up ? /^上移 / : /^下移 / });
    if (prior) {
      await moveOut();
      await refreshRows(app, 2);
    }
    const release = await hold(page, button, key);
    let extra,
      removed = prior;
    if (!prior) {
      if (change === "仅改备注")
        await call("update_task", { id: b, notes: "保留" });
      else if (change === "另一清单新增")
        await call("save_task", { task: { title: "无关" } });
      else if (change === "查询失败后恢复") {
        await call("update_task", { id: c, notes: "首次" });
        app.failNextRead("search_tasks");
        await app.notify();
        await expect(page.getByRole("alert")).toContainText("模拟读取失败");
        await call("update_task", { id: c, notes: "第二次" });
      } else {
        if (change !== "新增成员") {
          await moveOut();
          removed = true;
        }
        if (change === "新增成员" || change === "尾项替换")
          extra = await call("save_task", {
            task: { title: "新项", list_id: list.id },
          });
      }
      await refreshRows(app, 3 - Number(removed) + Number(!!extra));
      if (change.endsWith("移回")) {
        await restore();
        removed = false;
        await refreshRows(app, 3);
      }
    }
    const before = await call("workspace_meta");
    const saved = allow && app.observeReply("reorder");
    await release();
    if (saved) await saved;
    await paint(page);
    const writes = app.requests("reorder").map(({ order }) => order);
    const notices = await cancellation(page).count();
    const after = await call("workspace_meta");
    if (removed) await restore();
    if (extra) await call("delete_task", { id: extra.id });
    await app.restart();
    const expected = tail ? [b, a, c] : [a, c, b];
    expect({ writes, notices, order: await stored() }).toEqual({
      writes: allow ? [prior ? [c, b] : expected] : [],
      notices: allow ? 0 : 1,
      order: prior ? [c, b, a] : allow ? expected : ids,
    });
    if (allow) {
      if (change === "仅改备注")
        expect((await call("get_task", { id: b })).notes).toBe("保留");
      return;
    }
    expect(after).toEqual(before);
    await jump(page, "list/" + list.id);
    await expect(ready(page)).toHaveCount(3);
    const retry = app.observeReply("reorder");
    await button.click();
    await retry;
    expect(app.requests("reorder")).toHaveLength(1);
    await app.restart();
    expect(await stored()).toEqual(expected);
  });
}

for (const [timing, action] of [
  ["查询前起拖", "原地松开"],
  ["查询中起拖", "原地松开"],
  ["提前到达", "原地松开"],
  ["查询中起拖", "移动一像素"],
  ["查询前起拖", "移出再返回"],
  ["查询中起拖", "提前松开"],
  ["查询前起拖", "失焦"],
  ["查询中起拖", "Escape"],
  ["查询中起拖", "落点改名"],
  ["查询前起拖", "成员移出再回来"],
  ["提前到达", "查询失败后恢复"],
]) {
  test("真实落点 · " + timing + " · " + action, async ({ app }) => {
    const { call, page } = app;
    const view = await prepare(app, true);
    const { ids, list, stored } = view;
    const [a, b, c] = ids;
    const allow = ["原地松开", "移动一像素", "移出再返回"].includes(action);
    const renaming = action === "落点改名";
    const fail = action === "查询失败后恢复";
    const dest = await ready(page).nth(1).boundingBox();
    const x = dest.x + dest.width / 2,
      y = dest.y + dest.height / 2;
    const reach = async () => {
      await page.mouse.move(x, y, { steps: 12 });
      await page.mouse.move(x + 1, y);
    };
    await page.evaluate(() => {
      window.lastOver = null;
      window.addEventListener("dragover", (e) => {
        if (e.isTrusted)
          window.lastOver = [
            e.clientX,
            e.clientY,
            e.target.closest(".tasks")?.getAttribute("aria-busy"),
          ];
      });
    });
    const start = await press(page);
    if (timing !== "查询中起拖") await start();
    if (timing === "提前到达") await reach();
    await call("update_task", {
      id: b,
      ...(renaming ? { title: "新落点" } : { notes: "目标备注" }),
    });
    if (action === "成员移出再回来")
      await call("update_task", { id: c, list_id: "inbox" });
    if (fail) {
      app.failNextRead("search_tasks");
      await app.notify();
      await expect(page.getByRole("alert")).toContainText("模拟读取失败");
      await call("update_task", { id: a, notes: "恢复读取" });
      await refreshRows(app, 3);
      await reach();
    } else {
      const query = app.holdNextReply("search_tasks");
      await app.notify();
      await query.received;
      try {
        await expect(page.locator(".tasks")).toHaveAttribute(
          "aria-busy",
          "true",
        );
        if (timing === "查询中起拖") await start();
        if (timing !== "提前到达") await reach();
        if (timing !== "提前到达") {
          const [cursorX, cursorY, busy] = await page.evaluate(
            () => window.lastOver,
          );
          expect(busy).toBe("true");
          expect(Math.abs(cursorX - (x + 1))).toBeLessThanOrEqual(1);
          expect(Math.abs(cursorY - y)).toBeLessThanOrEqual(1);
        }
        if (action === "提前松开") await page.mouse.up();
        if (action === "Escape") await page.keyboard.press("Escape");
        // Trigger the same cancellation listener without leaving the isolated page.
        if (action === "失焦")
          await page.evaluate(() => window.dispatchEvent(new Event("blur")));
        expect(app.requests("reorder")).toHaveLength(0);
      } finally {
        query.release();
      }
      await query.delivered;
      if (action === "成员移出再回来") {
        await expect(ready(page)).toHaveCount(2);
        await call("update_task", { id: c, list_id: list.id });
        await refreshRows(app, 3);
      }
    }
    await expect(ready(page)).toHaveCount(3);
    await paint(page);
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );

    if (action === "移动一像素") await page.mouse.move(x + 2, y);
    if (action === "移出再返回") {
      await page.mouse.move(x + 1, dest.y - 15, { steps: 4 });
      await reach();
    }
    const before = await call("workspace_meta");
    if (action !== "提前松开") await page.mouse.up();
    await paint(page);
    const events = await page.evaluate(() => window.dragEvents);
    expect(events.slice(0, 2)).toEqual([
      ["pointerdown", "一"],
      ["dragstart", "一"],
    ]);
    const writes = app.requests("reorder").map(({ order }) => order);
    const after = await call("workspace_meta");
    await app.restart();
    const next = [b, a, c];
    expect({ writes, order: await stored() }).toEqual({
      writes: allow ? [next] : [],
      order: allow ? next : ids,
    });
    if (!renaming)
      expect((await call("get_task", { id: b })).notes).toBe("目标备注");
    if (allow) {
      expect(events.filter(([type]) => type === "drop")).toEqual([
        ["drop", "二"],
      ]);
    } else {
      expect(after).toEqual(before);
      await jump(page, "list/" + list.id);
      await retry(app, view, ids);
    }
  });
}

test("拖过已改名的中间行仍可移到未变的落点", async ({ app }) => {
  const { page, call } = app;
  const { ids, stored } = await prepare(app, true);
  const start = await press(page);
  await start();
  await call("update_task", { id: ids[1], title: "途经" });
  await refreshRows(app, 3);
  await expect(ready(page).locator("strong")).toHaveText(["一", "途经", "三"]);
  await drop(page);
  const events = await page.evaluate(() => window.dragEvents);
  expect(events.slice(0, 3)).toEqual([
    ["pointerdown", "一"],
    ["dragstart", "一"],
    ["drop", "三"],
  ]);
  const next = [ids[1], ids[2], ids[0]];
  expect(app.requests("reorder").map((r) => r.order)).toEqual([next]);
  await app.restart();
  expect(await stored()).toEqual(next);
  expect((await call("get_task", { id: ids[1] })).title).toBe("途经");
});

test("移出按下的按钮取消，未变动时不误报", async ({ app }) => {
  const { page } = app;
  const { ids, stored } = await prepare(app, true);
  const button = page.getByRole("button", { name: "下移 一" });
  const release = await hold(page, button);
  await page.mouse.move(8, 8);
  await release();
  await paint(page);
  expect(app.requests("reorder")).toHaveLength(0);
  await expect(cancellation(page)).toHaveCount(0);
  const saved = app.observeReply("reorder");
  await button.click();
  await saved;
  expect(app.requests("reorder")).toHaveLength(1);
  await app.restart();
  expect(await stored()).toEqual([ids[1], ids[0], ids[2]]);
});

test("落点在指针到达前改名又还原，旧手势不能继续", async ({ app }) => {
  const { page, call } = app;
  const view = await prepare(app, true);
  const { ids, stored } = view;
  const start = await press(page);
  await start();
  for (const title of ["新目标", "三"]) {
    await call("update_task", { id: ids[2], title });
    await refreshRows(app, 3);
    await expect(ready(page).last().locator("strong")).toHaveText(title);
  }
  await drop(page);
  expect(app.requests("reorder")).toHaveLength(0);
  await expect(cancellation(page)).toBeVisible();
  expect(await stored()).toEqual(ids);
  await retry(app, view, ids);
});
