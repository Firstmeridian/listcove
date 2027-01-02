import { test, expect, jump } from "./fixture.mjs";
const button = (root, name) => root.getByRole("button", { name, exact: true });
const line = (page, id) => page.locator("#task-entry-" + id).locator("..");
const settle = (page) =>
  page.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
const review = (page) => button(page, "已核对当前状态");

for (const [action, op] of [
  ["完成", "set_task_completed"],
  ["标星", "update_task"],
  ["顺序", "reorder"],
]) {
  test("列表写入同一决定不重复 · " + action, async ({ app }) => {
    const { page, call } = app;
    const { id } = await call("save_task", { task: { title: "目标" } });
    const { id: other } = await call("save_task", { task: { title: "旁项" } });
    await call("reorder", { list_id: "inbox", order: [id, other] });
    await page.reload();
    await jump(page, "list/inbox");
    const target = line(page, id);
    const sort = op === "reorder";
    const control = sort
      ? button(target, "下移 目标")
      : target.locator(action === "标星" ? ".star" : ".toggle-complete");
    const reply = app.holdNextReply(op);
    try {
      await control.click();
      const saved = await reply.received;
      expect(saved.id).toBe(sort ? "inbox" : id);
      await control.click();
      await settle(page);
      expect(app.requests(op)).toHaveLength(1);
      // The guard is scoped to this decision. Another task can be changed.
      const done = app.observeReply("update_task");
      await line(page, other).locator(".star").click();
      await done;
      expect((await call("get_task", { id: other })).priority).toBe(
        "important",
      );
    } finally {
      reply.release();
    }
    await reply.delivered;
    await app.restart();
    const after = await call("get_task", { id });
    if (sort)
      expect(
        (await call("workspace_meta")).views.find((v) => v.id === "inbox")
          .order,
      ).toEqual([other, id]);
    else
      expect(after).toMatchObject(
        action === "标星" ? { priority: "important" } : { state: "completed" },
      );
  });
}

test("列表回执不确定，重读失败再核对，不根据旧行发第二条命令", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "核对完成" } });
  await page.reload();
  const target = line(page, id).locator(".toggle-complete");
  const lost = app.dropNextReply("set_task_completed");
  const lostRead = app.dropNextReply("get_task");
  await target.click();
  await lost;
  await lostRead;
  const retry = button(page, "重新核对");
  await expect(retry).toBeVisible();
  await target.click();
  await settle(page);
  expect(app.requests("set_task_completed")).toHaveLength(1);
  await retry.click();
  const panel = page.getByRole("alert").filter({ has: review(page) });
  await expect(panel).toContainText("核对完成");
  await expect(panel).toContainText("已完成");
  await review(page).click();
  await expect(target).toHaveAccessibleName("重新打开 核对完成");
  const next = app.observeReply("set_task_completed");
  await target.click();
  await next;
  expect(app.requests("set_task_completed")).toHaveLength(2);
  await app.restart();
  expect((await call("get_task", { id })).state).toBe("open");
  expect((await call("history", { id })).events).toHaveLength(3);
});

test("分类删除丢回复后旧确认退役，核对时已删除，允许继续管理其他标签", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("create_tag", { name: "仅此一次" });
  const { id: other } = await call("create_tag", { name: "继续" });
  await page.reload();
  await jump(page, "catalog");
  const rows = page.locator(".category-list");
  const del = (name) =>
    button(
      rows.locator(":scope > .line").filter({ hasText: name }),
      "删除分类",
    );
  await del("仅此一次").click();
  const confirm = button(rows, "确认删除");
  const lost = app.dropNextReply("delete_tag");
  const held = app.holdNextRequest("retire_action");
  try {
    await confirm.click();
    await lost;
    await held.received;
    await expect(page.getByRole("alert")).toContainText("正在核对");
    await expect(confirm).toHaveCount(0);
    expect(app.requests("delete_tag")).toHaveLength(1);
  } finally {
    held.release();
  }
  await expect(page.getByRole("alert")).toContainText("已删除");
  await review(page).click();
  await del("继续").click();
  const done = app.observeReply("delete_tag");
  await confirm.click();
  await done;
  expect(app.requests("delete_tag").map((x) => x.id)).toEqual([id, other]);
  await app.restart();
  for (const tag of (await call("workspace_meta")).tags)
    expect(tag.deleted).toBe(true);
});
