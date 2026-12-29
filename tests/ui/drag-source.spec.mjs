// Use the mouse for the whole gesture. In Chromium the drag source can
// change *after* pointerdown even with the button still held.
import { test, expect, jump } from "./fixture.mjs";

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
        await refreshRows(app, ids.length);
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
