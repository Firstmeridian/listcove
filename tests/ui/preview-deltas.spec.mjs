import { createHash } from "node:crypto";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { test, expect, jump } from "./fixture.mjs";

const button = (area, name) => area.getByRole("button", { name, exact: true });
const previewPanel = (page) => page.locator(".export-panel");
const details = (page) => previewPanel(page).locator(".member-review");
const comparison = (page) => previewPanel(page).locator(".review-changes");
const fileOption = (page) => page.getByLabel("包含附件", { exact: true });
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const ids = (page) =>
  details(page)
    .locator("[data-member]")
    .evaluateAll((rows) => rows.map((r) => r.dataset.member));

async function begin(page) {
  await page.reload();
  await jump(page, "data");
}
async function preview(page, en = false) {
  await button(page, en ? "Preview scope" : "预览范围").click();
  await expect(button(page, en ? "Save JSON…" : "保存 JSON…")).toBeEnabled();
}
async function changed(app) {
  const read = app.observeReply("workspace_meta");
  await app.notify();
  await read;
  await expect(button(app.page, "保存 JSON…")).toHaveCount(0);
  await preview(app.page);
}
async function save(app, name, en = false) {
  app.files.save = join(app.directory, name + ".json");
  const done = app.observeReply("file_export");
  await button(app.page, en ? "Save JSON…" : "保存 JSON…").click();
  await done;
  return JSON.parse(await readFile(app.files.save, "utf8"));
}

test("语言、同名限定及范围选项的变动不冒充任务修改", async ({ app }) => {
  const { page, call, directory } = app;
  const { id } = await call("save_task", { task: { title: "整理收件箱" } });
  await call("set_recurrence", {
    id,
    start: "2026-11-01",
    interval: 1,
    frequency: "daily",
    timezone: "UTC",
  });
  const path = join(directory, "样本.dat");
  await writeFile(path, "本地附件");
  await call("add_attachment", { id, path });
  await begin(page);
  await fileOption(page).check();
  await page.getByLabel("包含所选系列的重复规则").check();
  await preview(page);
  const original = await save(app, "完整选择");
  expect(original.tasks[0].recurrence.frequency).toBe("daily");
  expect(Object.keys(original.files)).toEqual([digest("本地附件")]);
  await fileOption(page).uncheck();
  await preview(page);
  await expect(comparison(page)).toContainText("范围或选项已变化");
  await expect(comparison(page)).not.toContainText("更新");
  await expect(details(page)).not.toContainText("附件已变化");
  await page.getByLabel("包含所选系列的重复规则").uncheck();
  await preview(page);
  await expect(comparison(page)).not.toContainText("更新");
  const noExtras = await save(app, "简化选择");
  expect(noExtras.tasks[0].recurrence).toBeUndefined();
  expect(noExtras.files).toEqual({});
  await call("create_list", { name: "收集箱" });
  await changed(app);
  await expect(details(page)).toContainText("无分组 / 收集箱");
  await expect(comparison(page)).toHaveCount(0);
  await jump(page, "settings");
  await page.getByLabel("界面语言").selectOption("en");
  await jump(page, "data");
  await preview(page, true);
  await expect(details(page)).toContainText("List Inbox");
  await expect(comparison(page)).toHaveCount(0);
  expect((await save(app, "English", true)).tasks).toEqual(noExtras.tasks);
});

test("末页同一项同时移单和换同名等长附件，直接看变化后仍完整导出", async ({
  app,
}) => {
  const { page, call, directory } = app;
  const dest = await call("create_list", { name: "项目资料" });
  const { tasks } = await call("create_tasks", {
    tasks: Array.from({ length: 13 }, () => ({ title: "同题" })),
  });
  const path = join(directory, "清单.txt");
  await begin(page);
  await fileOption(page).check();
  await preview(page);
  const panel = details(page);
  await panel.locator(":scope > summary").click();
  await expect(panel.locator("li .inline code")).toHaveCount(12);
  await button(panel, "下一页").press("Enter");
  await expect(panel.locator(".review-pages span")).toBeFocused();
  const [id] = await ids(page);
  await expect(panel.locator("li .inline code")).toContainText(id.slice(-8));
  await writeFile(path, "合成样例甲");
  const original = await call("add_attachment", { id, path });
  await changed(app);
  await panel.locator(":scope > summary").click();
  await button(panel, "下一页").click();
  expect(await ids(page)).toEqual([id]);
  const first = await save(app, "旧内容");
  await call("update_task", { id, list_id: dest.id });
  await call("remove_attachment", {
    id,
    attachment_id: original.attachments[0].id,
  });
  await writeFile(path, "合成样例乙");
  await call("add_attachment", { id, path });
  await changed(app);
  await expect(comparison(page)).toContainText("更新 1 项");
  const reads = app.requests("preview_export").length;
  const filter = button(page, "仅查看变化");
  await filter.press("Enter");
  expect(await ids(page)).toEqual([id]);
  for (const snapshot of [
    await panel.innerText(),
    await panel.ariaSnapshot(),
  ]) {
    expect(snapshot).toContain("归属已变化");
    expect(snapshot).toContain("附件已变化");
    expect(snapshot).toContain("项目资料");
    expect(snapshot).not.toContain(digest("合成样例乙"));
  }
  await panel.locator(".technical summary").press("Enter");
  const visible = await panel.innerText();
  expect(visible).toContain(digest("合成样例乙"));
  expect(visible).not.toContain(digest("合成样例甲"));
  const second = await save(app, "全部任务");
  for (const [doc, owner, content] of [
    [first, "inbox", "合成样例甲"],
    [second, dest.id, "合成样例乙"],
  ]) {
    expect(doc.tasks.map((t) => t.id).sort()).toEqual(
      tasks.map((t) => t.id).sort(),
    );
    expect(doc.tasks.find((t) => t.id === id).list_id).toBe(owner);
    expect(Object.keys(doc.files)).toEqual([digest(content)]);
    expect(
      Buffer.from(doc.files[digest(content)], "base64").toString(),
    ).toEqual(content);
  }
  await button(page, "查看全部明细").press("Enter");
  await expect(panel.locator("li")).toHaveCount(12);
  await expect(panel.locator("li").first()).toBeVisible();
  await button(panel, "下一页").click();
  expect(await ids(page)).toEqual([id]);
  expect(app.requests("preview_export")).toHaveLength(reads);
  expect(app.requests("file_export")).toHaveLength(2);
  expect(app.requests("read_attachment")).toHaveLength(0);
  expect(app.requests("get_task")).toHaveLength(0);
});

test("同名等量互换和零结果仍可查移出对象，保存不会夹带旧项", async ({
  app,
}) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "对照" });
  const {
    tasks: [a, b],
  } = await call("create_tasks", {
    tasks: [{ title: "周报" }, { title: "周报", list_id: list.id }],
  });
  await begin(page);
  await page
    .getByRole("combobox", { name: "范围", exact: true })
    .selectOption("list");
  await page
    .getByRole("combobox", { name: "选择清单", exact: true })
    .selectOption("inbox");
  await preview(page);
  expect(await ids(page)).toEqual([a.id]);
  await call("update_task", { id: a.id, list_id: list.id });
  await call("update_task", { id: b.id, list_id: "inbox" });
  await changed(app);
  expect(await ids(page)).toEqual([b.id]);
  await expect(comparison(page)).toContainText("新增 1 项 · 移出 1 项");
  await button(page, "仅查看变化").click();
  expect(await ids(page)).toEqual([b.id, a.id]);
  for (const [task, status] of [
    [a, "已移出范围"],
    [b, "新加入范围"],
  ]) {
    const row = details(page).locator('[data-member="' + task.id + '"]');
    await expect(row).toContainText(status);
    await expect(row.locator(".inline code")).toContainText(task.id.slice(-8));
  }
  expect((await save(app, "互换")).tasks.map((t) => t.id)).toEqual([b.id]);
  await call("update_task", { id: b.id, list_id: list.id });
  await changed(app);
  await expect(details(page)).toHaveCount(0);
  await button(page, "仅查看变化").click();
  expect(await ids(page)).toEqual([b.id]);
  await expect(details(page)).not.toContainText("将导出");
  expect((await save(app, "空范围")).tasks).toEqual([]);
  await button(page, "查看全部明细").click();
  await expect(details(page)).toHaveCount(0);
  expect(app.requests("preview_export")).toHaveLength(3);
});

test("附件投影受排除选项约束，同名同内容与舍入后等长仍可辨认", async ({
  app,
}) => {
  const { page, call, directory } = app;
  const { id } = await call("save_task", { task: { title: "附件复核" } });
  const path = join(directory, "会议  记录.txt");
  const a = Buffer.alloc(1024, 1),
    b = Buffer.alloc(1025, 2);
  for (const bytes of [a, a, b]) {
    await writeFile(path, bytes);
    await call("add_attachment", { id, path });
  }
  await call("set_task_completed", { id, completed: true });
  await begin(page);
  await fileOption(page).check();
  await preview(page);
  const rows = details(page).locator("li > p");
  const names = await rows.allInnerTexts();
  expect(new Set(names).size).toEqual(3);
  for (const name of names) {
    expect(name).toContain("会议  记录.txt");
    expect(name).toContain("1.0 KiB");
  }
  const exported = await save(app, "三条关联");
  expect(exported.tasks[0].attachments).toHaveLength(3);
  expect(Object.keys(exported.files).sort()).toEqual(
    [digest(a), digest(b)].sort(),
  );
  const technical = details(page).locator(".technical");
  await technical.locator("summary").press("Enter");
  for (const file of exported.tasks[0].attachments) {
    const line = technical.locator("p").filter({ hasText: file.id });
    await expect(line).toBeVisible();
    await expect(line).toContainText(file.size + " B");
    await expect(line).toContainText(file.sha256);
  }
  await page.getByLabel("包含已完成任务").uncheck();
  await preview(page);
  await expect(details(page)).toContainText("排除 · 已完成");
  await expect(comparison(page)).toContainText("选项影响 1 项");
  await expect(comparison(page)).not.toContainText("更新");
  await expect(details(page)).not.toContainText("附件已变化");
  await expect(details(page)).not.toContainText("SHA-256");
  expect((await save(app, "已排除")).files).toEqual({});
  await call("delete_task", { id });
  await changed(app);
  await expect(details(page)).toContainText("排除原因已变化");
  await expect(details(page)).toContainText("回收站 · 已完成");
  await expect(details(page)).not.toContainText("附件已变化");
});

test("标题与清单分界不同仍能从合成说明选对移出目标", async ({ app }) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "项目 · 清单 收集箱" });
  const {
    tasks: [a, b],
  } = await call("create_tasks", {
    tasks: [{ title: "周报", list_id: list.id }, { title: "周报 · 清单 项目" }],
  });
  await page.reload();
  await button(page, "选择").click();
  for (const { id } of [a, b]) {
    const checked = app.observeReply("check_task_selection");
    await page
      .locator("#task-entry-" + id)
      .locator("..")
      .getByRole("checkbox", { name: /选择任务/ })
      .check();
    await checked;
  }
  await button(page, "完成选择").click();
  await jump(page, "data");
  const chosen = page.locator(".chosen-tasks");
  await chosen.locator(":scope > summary").press("Enter");
  const shared = "移出选择 周报 · 清单 项目 · 清单 收集箱 · #";
  for (const { id } of [a, b]) {
    const row = chosen.locator('[data-member="' + id + '"]');
    await expect(row.locator(".inline code")).toHaveText("#" + id.slice(-8));
    await expect(button(row, shared + id.slice(-8))).toBeVisible();
  }
  await button(chosen, shared + b.id.slice(-8)).press("Enter");
  await expect(chosen.locator("li")).toHaveCount(1);
  await expect(chosen.locator("li button")).toBeFocused();
  await page
    .getByRole("combobox", { name: "范围", exact: true })
    .selectOption("selected");
  await preview(page);
  const doc = await save(app, "保留字面清单");
  expect(doc.scope.ids).toEqual([a.id]);
  expect(doc.tasks).toMatchObject([
    { title: a.title, id: a.id, list_id: list.id },
  ]);
});

test("不同原名呈现相同文字时保留任务和附件区别，导出不改原文", async ({
  app,
}) => {
  const { page, call, directory } = app;
  const {
    tasks: [a, b],
  } = await call("create_tasks", {
    tasks: [{ title: "同题" }, { title: "同\u200b题" }],
  });
  for (const name of ["a.txt", "a\u2060.txt"]) {
    const path = join(directory, name);
    await writeFile(path, name.startsWith("a.") ? "甲" : "乙");
    await call("add_attachment", { id: a.id, path });
  }
  await begin(page);
  await fileOption(page).check();
  await preview(page);
  const region = details(page);
  await expect(region.locator("li .inline code")).toHaveCount(2);
  for (const row of [a, b])
    await expect(
      region.locator('[data-member="' + row.id + '"] .inline code'),
    ).toHaveText("#" + row.id.slice(-8));
  const lines = await region.locator("li > p").allInnerTexts();
  expect(lines).toHaveLength(2);
  for (const text of lines) expect(text).toMatch(/SHA-256 [a-f0-9]{8}/);
  const doc = await save(app, "原始名称");
  expect(doc.tasks.map((t) => t.title).sort()).toEqual(
    [a.title, b.title].sort(),
  );
  expect(
    doc.tasks
      .find((t) => t.id === a.id)
      .attachments.map((f) => f.name)
      .sort(),
  ).toEqual(["a.txt", "a\u2060.txt"]);
});

test("预览规则冲突可以关闭规则选项重试，文件摘要不符可定位原附件", async ({
  app,
}) => {
  const { page, call, directory, files } = app;
  const { id } = await call("save_task", { task: { title: "周期报告" } });
  const rule = {
    id,
    start: "2027-01-01",
    frequency: "daily",
    interval: 1,
    timezone: "UTC",
  };
  await call("test_prepare_peer", [{ op: "set_recurrence", input: rule }]);
  await call("set_recurrence", { ...rule, interval: 2 });
  await call("test_merge_peer");
  const path = join(directory, "报告.txt");
  await writeFile(path, "甲");
  await call("add_attachment", { id, path });
  await begin(page);
  await fileOption(page).check();
  const series = page.getByLabel("包含所选系列的重复规则");
  await series.check();
  await button(page, "预览范围").click();
  await expect(previewPanel(page).getByRole("alert")).toContainText(
    "重复规则冲突",
  );
  await expect(button(page, "保存 JSON…")).toHaveCount(0);
  await series.uncheck();
  await preview(page);
  const doc = await save(app, "不含规则");
  expect(doc.tasks[0].recurrence).toBeUndefined();
  const hash = digest("甲");
  expect(doc.files[hash]).toEqual(Buffer.from("甲").toString("base64"));
  doc.files[hash] = Buffer.from("乙").toString("base64");
  files.open = join(directory, "损坏.json");
  await writeFile(files.open, JSON.stringify(doc));
  await button(page, "选择并预览…").click();
  await expect(page.getByRole("alert")).toContainText(hash);
  await expect(button(page, "导入为副本")).toHaveCount(0);
  files.open = files.save;
  await button(page, "选择并预览…").click();
  await expect(button(page, "导入为副本")).toBeEnabled();
  expect(app.requests("file_import")).toHaveLength(0);
});
