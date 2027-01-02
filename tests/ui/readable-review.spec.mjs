import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
async function openHistory(page, id, event, field) {
  await page.reload();
  await page.locator("#task-entry-" + id).click();
  const d = page.getByRole("dialog");
  await d.getByText("历史与字段恢复", { exact: true }).click();
  await d
    .getByRole("combobox", { name: "变更记录", exact: true })
    .selectOption(event.id);
  await d
    .getByRole("combobox", { name: "字段", exact: true })
    .selectOption(field);
  return d;
}

for (const removing of [false, true]) {
  test(
    "历史恢复拒绝新出现的同名标签 · " + (removing ? "将移除" : "将恢复"),
    async ({ app }) => {
      const { page, call } = app;
      const a = await call("create_tag", { name: "无标签" });
      const b = await call("create_tag", { name: "现行" });
      const { id } = await call("save_task", {
        task: { title: "历史", tag_ids: [a.id] },
      });
      const [initial] = (await call("history", { id })).events;
      await call("update_task", {
        id,
        notes: "保留",
        add_tags: [b.id],
        remove_tags: [a.id],
      });
      const before = await call("history", { id });
      const d = await openHistory(page, id, initial, "tag_ids");
      const restore = button(d, "恢复此字段");
      const changed = removing ? b : a;
      // This doesn't modify the task version or either stored tag name.
      const gate = app.holdNextRequest("restore_field");
      try {
        await restore.click();
        await gate.received;
        await call("create_tag", { name: changed.name });
      } finally {
        gate.release();
      }
      await expect(gate.delivered).rejects.toThrow("stale_version");
      expect(await call("history", { id })).toEqual(before);
      const now = (await call("workspace_meta")).category_labels.tags[
        changed.id
      ];
      await expect(d.locator(removing ? ".history-current" : "pre")).toHaveText(
        now,
      );
      if (removing) await expect(d.locator("pre")).toHaveText('"无标签"');
      else await expect(d.locator(".history-current")).toHaveText("现行");
      const next = app.holdNextRequest("restore_field");
      try {
        await restore.click();
        expect((await next.received).expected_tags).toEqual({
          [a.id]: { name: a.name, label: removing ? a.name : now },
          [b.id]: { name: b.name, label: removing ? now : b.name },
        });
        await call("create_tag", { name: "无关" });
      } finally {
        next.release();
      }
      await next.delivered;
      await expect(d).toHaveCount(0);
      expect(app.requests("restore_field")).toHaveLength(2);
      await app.restart();
      expect(await call("get_task", { id })).toMatchObject({
        tag_ids: [a.id],
        notes: "保留",
      });
      expect((await call("history", { id })).events).toHaveLength(
        before.events.length + 1,
      );
    },
  );
}

test("同一分钟两个提醒冲突直接展示原值，恢复精确时刻后保留新备注", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "提醒对照" } });
  const moment = (seconds) => ({
    id,
    reminder: { at: "2027-01-02T14:14:" + seconds + "Z", timezone: "UTC" },
  });
  await call("test_prepare_peer", [{ op: "update_task", input: moment("05") }]);
  await call("update_task", moment("28"));
  await call("test_merge_peer");
  await call("update_task", { id, notes: "稍后修改" });
  const task = await call("get_task", { id });
  const reminders = task.conflicts.reminder;
  expect(reminders).toHaveLength(2);
  const losing = (await call("history", { id })).events.find(
    (e) => e.fields.reminder && e.fields.reminder.at !== task.reminder.at,
  );
  const d = await openHistory(page, id, losing, "reminder");
  const panel = d.locator(".conflict").filter({ hasText: "冲突版本 · 提醒" });
  const labels = await panel.locator("li").allInnerTexts();
  expect(labels).toHaveLength(2);
  expect(labels[0]).toBe(labels[1]);
  await expect(panel.locator("code")).toHaveText(
    reminders.map((r, i) => i + 1 + " · " + JSON.stringify(r)),
  );
  await expect(panel.locator("code").first()).toBeVisible();
  const original = d.locator(".history-facts");
  await expect(original.locator("code")).toHaveText(
    [task.reminder, losing.fields.reminder].map((r) => JSON.stringify(r)),
  );
  await expect(original.locator("code").last()).toBeVisible();
  await expect(original).toContainText(losing.author);
  await expect(original).toContainText(losing.id);
  await button(d, "恢复此字段").click();
  await expect(d).toHaveCount(0);
  await app.restart();
  const after = await call("get_task", { id });
  expect(after.reminder).toEqual(losing.fields.reminder);
  expect(after.notes).toBe("稍后修改");
  expect(after.conflicts.reminder).toBeUndefined();
});

test("核对未收到回执的重复规则先看频率和日期，可展开原值，随后生成按实存间隔", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "重复核对" } });
  await page.reload();
  await page.locator("#task-entry-" + id).click();
  const d = page.getByRole("dialog");
  await d.getByText("重复任务", { exact: true }).click();
  await d.getByLabel("频率").selectOption("weekly");
  await d.getByLabel("起始日期").fill("2027-01-04");
  await d.getByLabel("间隔").fill("2");
  const lost = app.dropNextReply("set_recurrence");
  await button(d, "保存重复规则").click();
  await lost;
  const checked = button(d, "已检查保存结果");
  await expect(checked).toBeEnabled();
  const rule = (await call("get_task", { id })).recurrence;
  expect(rule).toMatchObject({
    frequency: "weekly",
    interval: 2,
    start: "2027-01-04",
  });
  const alert = d.getByRole("alert").filter({ hasText: "已检查保存结果" });
  const shown = await alert.innerText();
  expect(shown).toContain("每周 · 间隔 2");
  expect(shown).not.toContain("frequency");
  expect(shown).not.toContain("回收站");
  await alert.getByText("核对详情", { exact: true }).click();
  await expect(alert.locator("code")).toContainText(JSON.stringify(rule));
  await checked.click();
  // A current read does not prove who saved it. Keep draft protection.
  await expect(button(d, "生成实例")).toBeDisabled();
  await button(d, "放弃草稿并载入最新规则").click();
  await d.getByLabel("生成实例至").fill("2027-01-18");
  const sent = app.observeReply("generate_occurrences");
  await button(d, "生成实例").click();
  const result = await sent;
  expect(result.ids).toHaveLength(2);
  expect(app.requests("set_recurrence")).toHaveLength(1);
  await app.restart();
  const dates = [];
  for (const id of result.ids)
    dates.push((await call("get_task", { id })).planned_date);
  expect(dates.sort()).toEqual(["2027-01-04", "2027-01-18"]);
});

test("共享排序区分同名和视图外任务，保存排序方式不会替用户选定手动排列", async ({
  app,
}) => {
  const { page, call } = app;
  const ids = [];
  for (const title of ["同名", "同名", "已移开"])
    ids.push((await call("save_task", { task: { title } })).id);
  const [a, b, c] = ids;
  const list_id = "inbox";
  await call("save_view", { list_id, sort: "manual" });
  await call("test_prepare_peer", [
    { op: "reorder", input: { list_id, order: ids } },
    { op: "save_view", input: { list_id, sort: "due" } },
  ]);
  await call("reorder", { list_id, order: [b, a, c] });
  await call("save_view", { list_id, sort: "created" });
  await call("test_merge_peer");
  await call("delete_task", { id: c });
  const view = async () =>
    (await call("workspace_meta")).views.find((v) => v.id === list_id);
  const shared = await view();
  expect(shared.conflicts.order).toHaveLength(2);
  expect(shared.conflicts.sort.slice().sort()).toEqual(["created", "due"]);
  await page.reload();
  await jump(page, "list/inbox");
  const panel = page
    .locator("details.conflict")
    .filter({ hasText: "共享排序有多个版本" });
  await panel.locator("summary").first().click();
  await expect(panel.locator("ol")).toHaveCount(2);
  for (const [i, order] of shared.conflicts.order.entries()) {
    await expect(panel.locator("ol").nth(i).locator("li")).toHaveText(
      order.map(
        (id) =>
          (id === c ? "当前视图外的任务" : "同名") + " · #" + id.slice(-8),
      ),
    );
  }
  expect(await panel.innerText()).not.toContain(a);
  await panel.getByText("排序原值", { exact: true }).click();
  await expect(panel.locator("pre")).toBeVisible();
  expect(JSON.parse(await panel.locator("pre").textContent())).toEqual(
    shared.conflicts,
  );
  await page.getByLabel("排序方式").selectOption("manual");
  const sent = app.observeReply("save_view");
  await button(page, "保存排序").click();
  await sent;
  await app.restart();
  const saved = await view();
  expect(saved.sort).toBe("manual");
  expect(saved.conflicts.sort).toBeUndefined();
  expect(saved.conflicts.order).toEqual(shared.conflicts.order);
});

test("附件回执丢失可直接辨别同名等长的两份内容，展开查看完整校验值并保留连续空格", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "两份合同" } });
  const name = "合同  副本.txt";
  const path = join(app.directory, name);
  await writeFile(path, "ABC");
  await call("add_attachment", { id, path });
  await writeFile(path, "DEF");
  await page.reload();
  await page.locator("#task-entry-" + id).click();
  const d = page.getByRole("dialog");
  await d.locator("summary").filter({ hasText: "附件" }).click();
  app.files.open = path;
  const lost = app.dropNextReply("add_attachment");
  await button(d, "选择文件…").click();
  await lost;
  const checked = button(d, "已检查保存结果");
  await expect(checked).toBeEnabled();
  const files = (await call("get_task", { id })).attachments;
  expect(files).toHaveLength(2);
  expect(files[0].sha256).not.toBe(files[1].sha256);
  const alert = d.getByRole("alert").filter({ hasText: "已检查保存结果" });
  const shown = await alert.innerText();
  for (const file of files) {
    expect(shown).toContain(
      name + " · 3 B · SHA-256 " + file.sha256.slice(0, 8),
    );
    expect(shown).not.toContain(file.sha256);
  }
  await alert.getByText("核对详情", { exact: true }).click();
  await expect(alert.locator("code")).toHaveCount(2);
  expect(await alert.locator("code").allInnerTexts()).toEqual(
    files.map((f) => name + " · 3 B · SHA-256 " + f.sha256 + " · ID " + f.id),
  );
  await checked.click();
  expect(app.requests("add_attachment")).toHaveLength(1);
  await app.restart();
  expect((await call("get_task", { id })).attachments).toEqual(files);
});
