import { test, expect, jump } from "./fixture.mjs";

const button = (p, name) => p.getByRole("button", { name, exact: true });
const reviewed = (page) => button(page, "已核对当前状态");
const star = (page, id) =>
  page
    .locator("#task-entry-" + id)
    .locator("..")
    .locator(".star");
const notice = (page) => page.locator(".board-results [role=alert]");

for (const source of ["calendar", "list", "view", "tag"]) {
  test(
    "未确认的操作切换语言后保留核对时的事实 · " + source,
    async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("save_task", {
        task: { title: "Review", planned_date: "2027-01-31" },
      });
      const tag = await call("create_tag", { name: "Test" });
      await page.clock.setFixedTime(new Date("2027-01-31T15:59:00Z"));
      await page.reload();
      const [op, zh, en] = {
        calendar: [
          "set_task_completed",
          "Review · 已完成 · 普通",
          "Review · Completed · Normal",
        ],
        list: [
          "update_task",
          "Review · 未完成 · 重要",
          "Review · Open · Important",
        ],
        view: ["save_view", "收集箱 · 按截止日期", "Inbox · By due date"],
        tag: ["delete_tag", "Test · 已删除", "Test · Deleted"],
      }[source];
      const loss = app.dropNextReply(op);
      if (source === "calendar") {
        await jump(page, "calendar");
        await page.locator(".calendar-entry .toggle-complete").click();
      } else if (source === "list") await star(page, id).click();
      else if (source === "view") {
        await jump(page, "list/inbox");
        await page.getByLabel("排序方式").selectOption("due");
        await button(page, "保存排序").click();
      } else {
        await jump(page, "catalog");
        const row = page
          .locator(".category-list > .line")
          .filter({ hasText: tag.name });
        await button(row, "删除分类").click();
        await button(row, "确认删除").click();
      }
      await loss;
      await expect(reviewed(page)).toBeEnabled();
      await expect(notice(page)).toContainText(zh);
      const reads = app.requests("get_task").length;
      // Translation must not re-read a newer task or replace the checked title.
      await call("update_task", { id, title: "Later" });
      await jump(page, "settings");
      await page.getByLabel("界面语言").selectOption("en");
      await expect(notice(page)).toContainText(en);
      await expect(notice(page)).not.toContainText(zh);
      await expect(notice(page)).not.toContainText("Later");
      await expect(
        button(page, "Reviewed current state"),
      ).toHaveAccessibleDescription(/At last check/);
      expect(app.requests("get_task")).toHaveLength(reads);
      await button(page, "Reviewed current state").click();
      await expect(notice(page)).toHaveCount(0);
      expect(app.requests(op)).toHaveLength(1);
      await app.restart();
      expect((await call("get_task", { id })).title).toBe("Later");
    },
  );
}

for (const restore of [false, true]) {
  test(
    "ID 和版本存在、结果与操作相反时先核对，再允许后续操作 · " +
      (restore ? "恢复" : "标星"),
    async ({ app }) => {
      const { call, page } = app;
      const { id } = await call("save_task", { task: { title: "回执" } });
      if (restore) await call("delete_task", { id });
      await page.reload();
      if (restore) await jump(page, "trash");
      const op = restore ? "restore_task" : "update_task";
      await page.evaluate((op) => {
        const send = window.listcoveTestTransport;
        window.listcoveTestTransport = async (cmd, args) => {
          const reply = await send(cmd, args);
          if (cmd === "dispatch" && args.op === op) {
            window.listcoveTestTransport = send;
            if (op === "restore_task") reply.result.deleted = true;
            else reply.result.priority = "normal";
          }
          return reply;
        };
      }, op);
      const observed = app.observeReply(op);
      await (restore ? button(page, "恢复任务") : star(page, id)).click();
      expect((await observed).id).toBe(id);
      await expect(notice(page)).toContainText(
        restore ? "回执 · 未完成 · 普通" : "回执 · 未完成 · 重要",
      );
      if (restore) await jump(page, "all");
      await star(page, id).click();
      await reviewed(page).click();
      expect(app.requests("update_task")).toHaveLength(restore ? 0 : 1);
      const edited = app.observeReply("update_task");
      await star(page, id).click();
      await edited;
      await expect(notice(page)).toHaveCount(0);
      expect(app.requests("restore_task")).toHaveLength(restore ? 1 : 0);
      await app.restart();
      expect(await call("get_task", { id })).toMatchObject({
        deleted: false,
        priority: restore ? "important" : "normal",
      });
    },
  );
}

test("两个同题且尾码相同的行被拒，逐条给出可辨认的目标，不动原任务", async ({
  app,
}) => {
  const { page, call } = app;
  const { tasks } = await call("create_tasks", {
    tasks: [{ title: "同题" }, { title: "同题" }],
  });
  const ids = ["first-12345678", "second-12345678"];
  // Simulate a damaged row projection. The real writer has neither ID.
  await page.evaluate((ids) => {
    const send = window.listcoveTestTransport;
    window.listcoveTestTransport = async (cmd, args) => {
      const reply = await send(cmd, args);
      if (cmd === "dispatch" && args.op === "search_tasks")
        reply.result.tasks.forEach((row, i) => {
          row.id = ids[i];
        });
      return reply;
    };
  }, ids);
  await jump(page, "list/inbox");
  for (const id of ids) {
    const refused = app.observeReply("update_task");
    await star(page, id).click();
    await expect(refused).rejects.toThrow();
    await expect(page.locator(".tasks")).toHaveAttribute("aria-busy", "false");
  }
  const errors = notice(page);
  await expect(errors).toHaveCount(2);
  for (const id of ids) {
    const target = errors.filter({ hasText: "#" + id });
    await expect(target).toHaveCount(1);
    await expect(button(target, "关闭错误")).toHaveAccessibleDescription(
      new RegExp(id),
    );
  }
  await button(errors.first(), "关闭错误").click();
  await expect(errors).toHaveCount(1);
  await expect(errors).toContainText("#12345678");
  expect(app.requests("update_task").map((x) => x.id)).toEqual(ids);
  await app.restart();
  for (const { id } of tasks) {
    expect((await call("get_task", { id })).priority).toBe("normal");
    expect((await call("history", { id })).events).toHaveLength(1);
  }
});
