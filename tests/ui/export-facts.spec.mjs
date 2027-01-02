import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const button = (p, name) => p.getByRole("button", { name, exact: true });
const delta = (p) => p.locator(".review-changes");
const member = (p, id) =>
  p.locator('.member-review [data-member="' + id + '"]');

async function begin(p) {
  await p.reload();
  await jump(p, "data");
}
async function preview(p, en = false) {
  await button(p, en ? "Preview scope" : "预览范围").click();
  await expect(button(p, en ? "Save JSON…" : "保存 JSON…")).toBeEnabled();
}
async function refresh(app, adjust) {
  const got = app.observeReply("workspace_meta");
  await app.notify();
  await got;
  await expect(button(app.page, "保存 JSON…")).toHaveCount(0);
  if (adjust) await adjust();
  await preview(app.page);
}
async function save(app, name, en = false) {
  const path = (app.files.save = join(app.directory, name + ".json"));
  const done = app.observeReply("file_export");
  await button(app.page, en ? "Save JSON…" : "保存 JSON…").click();
  await done;
  return JSON.parse(await readFile(path, "utf8"));
}

test("同一任务的清单改名、备注和步骤变化独立提示，纯移单不冒充内容变化", async ({
  app,
}) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "原清单" });
  const { id } = await call("save_task", {
    task: { title: "年报", list_id: list.id, notes: "旧备注" },
  });
  await begin(page);
  await preview(page);
  await call("rename_list", { id: list.id, name: "新清单" });
  await call("update_task", { id, notes: "新备注" });
  await refresh(app);
  await expect(delta(page)).toContainText("更新 1 项");
  const row = member(page, id);
  for (const text of [await row.innerText(), await row.ariaSnapshot()]) {
    expect(text).toContain("归属已变化");
    expect(text).toContain("内容已更新");
    expect(text).not.toContain("新备注");
  }
  const first = await save(app, "改名");
  expect(first.lists.find((l) => l.id === list.id).name).toBe("新清单");
  expect(first.tasks[0]).toMatchObject({
    id,
    list_id: list.id,
    notes: "新备注",
  });
  await call("update_task", { id, list_id: "inbox" });
  await refresh(app);
  await expect(row).toContainText("归属已变化");
  await expect(row).not.toContainText("内容已更新");
  await call("add_step", { id, title: "核对报表" });
  await call("update_task", { id, list_id: list.id });
  await refresh(app);
  await expect(row).toContainText("归属已变化");
  await expect(row).toContainText("内容已更新");
  const second = await save(app, "归位");
  expect(second.tasks[0]).toMatchObject({
    id,
    list_id: list.id,
    steps: [{ title: "核对报表" }],
  });
  expect(app.requests("get_task")).toHaveLength(0);
});

test("标签改名和删除无需任务写入也会更新预览，限定名和无关标签变化不算修改", async ({
  app,
}) => {
  const { page, call } = app;
  const a = await call("create_tag", { name: "客户" });
  const b = await call("create_tag", { name: "供应商" });
  const {
    tasks: [target, other],
  } = await call("create_tasks", {
    tasks: [{ title: "排期", tag_ids: [a.id, b.id] }, { title: "排期" }],
  });
  const row = member(page, target.id);
  await begin(page);
  await page
    .getByRole("combobox", { name: "范围", exact: true })
    .selectOption("list");
  await page
    .getByRole("combobox", { name: "选择清单", exact: true })
    .selectOption("inbox");
  await preview(page);
  const unused = await call("create_tag", { name: "客户" });
  await refresh(app);
  await expect(delta(page)).toHaveCount(0);
  await call("rename_tag", { id: a.id, name: "大客户" });
  await refresh(app);
  await expect(row).toContainText("标签名称已变化");
  await expect(row).not.toContainText("内容已更新");
  await expect(row).not.toContainText("标签关联已变化");
  await call("delete_tag", { id: b.id });
  await call("rename_tag", { id: a.id, name: "新客户" });
  await refresh(app);
  await expect(delta(page)).toContainText("更新 1 项");
  await button(page, "仅查看变化").click();
  await expect(member(page, other.id)).toHaveCount(0);
  await expect(row).toContainText("标签关联已变化");
  await expect(row).toContainText("标签名称已变化");
  const doc = await save(app, "关联");
  expect(doc.tasks).toHaveLength(2);
  expect(doc.tasks.find((t) => t.id === target.id).tag_ids).toEqual([a.id]);
  expect(doc.tags).toMatchObject([{ id: a.id, name: "新客户" }]);
  await call("rename_tag", { id: unused.id, name: "对照" });
  await refresh(app);
  await expect(delta(page)).toHaveCount(0);
  await call("delete_tag", { id: a.id });
  await refresh(app);
  await expect(row).toContainText("标签关联已变化");
  await expect(row).not.toContainText("标签名称已变化");
  const cleared = await save(app, "无标签");
  expect(cleared.tasks.find((t) => t.id === target.id).tag_ids).toEqual([]);
  expect(cleared.tags).toEqual([]);
  expect(app.requests("preview_export")).toHaveLength(6);
  expect(app.requests("get_task")).toHaveLength(0);
});

test("同为包含规则也能识别规则内容更新，未请求的规则和附件不冒充任务变化", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "例会" } });
  const setRule = (interval) =>
    call("set_recurrence", {
      id,
      frequency: "daily",
      interval,
      start: "2027-01-01",
      timezone: "UTC",
    });
  await setRule(1);
  await begin(page);
  const rules = page.getByLabel("包含所选系列的重复规则");
  await rules.check();
  await preview(page);
  await setRule(2);
  await refresh(app);
  const row = member(page, id);
  await expect(row).toContainText("重复规则已变化");
  await expect(row).not.toContainText("内容已更新");
  expect((await save(app, "规则")).tasks[0].recurrence.interval).toBe(2);
  await rules.uncheck();
  await preview(page);
  await expect(delta(page)).toContainText("范围或选项已变化");
  await expect(delta(page)).not.toContainText("更新");
  await setRule(3);
  const path = join(app.directory, "样本.dat");
  await writeFile(path, "未勾选的内容");
  await call("add_attachment", { id, path });
  await refresh(app);
  await expect(delta(page)).toHaveCount(0);
  const result = await save(app, "简版");
  expect(result.tasks[0].recurrence).toBeUndefined();
  expect(result.tasks[0].attachments).toEqual([]);
  expect(result.files).toEqual({});
  expect(app.requests("read_attachment")).toHaveLength(0);
});

test("同为已完成但时刻变化，切换包含选项不能掩盖新的完成决定", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "归档" } });
  const complete = (completed) => call("set_task_completed", { id, completed });
  const initial = await complete(true);
  await begin(page);
  await preview(page);
  const include = page.getByLabel("包含已完成任务");
  await complete(false);
  const current = await complete(true);
  expect(current.completed_at).not.toBe(initial.completed_at);
  await refresh(app, () => include.uncheck());
  await expect(delta(page)).toContainText("范围或选项已变化");
  await expect(delta(page)).toContainText("更新 1 项");
  await expect(delta(page)).not.toContainText("选项影响");
  await expect(member(page, id)).toContainText("完成时间已变化");
  expect((await save(app, "排除")).tasks).toEqual([]);
  await include.check();
  await preview(page);
  await expect(delta(page)).toContainText("选项影响 1 项");
  await expect(member(page, id)).not.toContainText("完成时间已变化");
  expect((await save(app, "已完成")).tasks[0].completed_at).toBe(
    current.completed_at,
  );
});

test("移出范围的历史行按当前语言显示原目录限定名和日程，不混用新目录", async ({
  app,
}) => {
  const { page, call } = app;
  const group = await call("create_group", { name: "Ungrouped" });
  const list = await call("create_list", {
    name: "Archive",
    group_id: group.id,
  });
  const next = await call("create_list", { name: "Later" });
  const {
    tasks: [inbox, old],
  } = await call("create_tasks", {
    tasks: [
      { title: "Plan", planned_date: "2027-01-01" },
      { title: "Archive", list_id: list.id, due: { date: "2027-01-02" } },
    ],
  });
  await begin(page);
  await preview(page);
  await expect(member(page, inbox.id)).toContainText(
    "清单 收集箱 · 计划 2027-01-01",
  );
  await expect(member(page, old.id)).toContainText(
    "分组 Ungrouped · 清单 Archive",
  );
  await jump(page, "settings");
  await page.getByLabel("界面语言").selectOption("en");
  await call("rename_group", { id: group.id, name: "New group" });
  await call("rename_list", { id: list.id, name: "New list" });
  await call("create_list", { name: "Inbox" });
  const snapshot = app.observeReply("workspace_meta");
  await app.notify();
  await snapshot;
  await jump(page, "data");
  await page
    .getByRole("combobox", { name: "Scope", exact: true })
    .selectOption("list");
  await page
    .getByRole("combobox", { name: "Choose list", exact: true })
    .selectOption(next.id);
  await preview(page, true);
  await button(page, "Show changes only").click();
  await expect(delta(page)).toContainText("2 removed");
  for (const [id, description] of [
    [inbox.id, "List Inbox · Planned 2027-01-01"],
    [
      old.id,
      "Group Ungrouped · " +
        group.id.slice(0, 8) +
        " · List Archive · Due 2027-01-02",
    ],
  ]) {
    const row = member(page, id);
    for (const text of [await row.innerText(), await row.ariaSnapshot()]) {
      expect(text).toContain("No longer in scope · previous preview");
      expect(text).toContain(description);
      expect(text).not.toMatch(/New group|New list|清单|计划|截止|分组/);
    }
  }
  expect((await save(app, "empty", true)).tasks).toEqual([]);
  expect(app.requests("preview_export")).toHaveLength(2);
});
