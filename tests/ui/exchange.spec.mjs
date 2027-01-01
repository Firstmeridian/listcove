import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const picker = (page, name) =>
  page.getByRole("combobox", { name, exact: true });

const importResult = (page) =>
  page
    .locator("main fieldset")
    .filter({
      has: page.getByRole("heading", { name: "导入 JSON", exact: true }),
    })
    .getByRole("status");

async function savePreview(app, name) {
  const { page, files, directory } = app;
  files.save = path.join(directory, name);
  await button(page, "保存 JSON…").click();
  await expect(
    page
      .getByRole("group", { name: "导出 JSON", exact: true })
      .getByRole("status"),
  ).toContainText(name);
  return JSON.parse(await readFile(files.save, "utf8"));
}

for (const kind of ["list", "group"]) {
  test(
    "删除已预览的" + (kind === "list" ? "清单" : "分组") + "后必须重新选定范围",
    async ({ app }) => {
      const { page, call } = app;
      const group = await call("create_group", { name: "归档" });
      const list = await call("create_list", {
        name: "资料",
        group_id: group.id,
      });
      const {
        tasks: [other, original],
      } = await call("create_tasks", {
        tasks: [{ title: "同名" }, { title: "同名", list_id: list.id }],
      });
      await page.reload();
      const second = await app.openWindow();
      if (kind === "list") {
        await jump(page, "list/" + list.id);
        await expect(page.locator(".task-content")).toHaveCount(1);
      }
      await jump(page, "data");
      const scope = picker(page, "范围");
      await scope.selectOption(kind);
      const choice = picker(page, kind === "list" ? "选择清单" : "选择分组");
      const id = kind === "list" ? list.id : group.id;
      await choice.selectOption(id);
      const preview = button(page, "预览范围");
      await preview.click();
      expect(
        (await savePreview(app, "before.json")).tasks.map((t) => t.id),
      ).toEqual([original.id]);
      await jump(second, "catalog");
      await button(
        second.locator("main"),
        kind === "list" ? "清单" : "分组",
      ).click();
      const row = second
        .locator("section.rows .line")
        .filter({ hasText: kind === "list" ? "资料" : "归档" });
      await button(row, "删除分类").click();
      await button(row, "确认删除").click();
      await expect(row).toHaveCount(0);
      await button(page, "刷新工作区").click();
      await expect(choice.locator('option[value="' + id + '"]')).toHaveCount(0);
      await expect(choice).toHaveValue("");
      await expect(preview).toBeDisabled();
      await expect(button(page, "保存 JSON…")).toHaveCount(0);
      if (kind === "list") {
        await scope.selectOption("filter");
        await expect(
          page.getByText("筛选中的清单已不可用", { exact: false }),
        ).toBeVisible();
        await expect(preview).toBeDisabled();
      }
      await scope.selectOption("list");
      await picker(page, "选择清单").selectOption("inbox");
      await preview.click();
      const snapshot = await savePreview(app, "after.json");
      expect(snapshot.scope.list_id).toBe("inbox");
      expect(snapshot.tasks.map((t) => t.id)).toEqual([other.id]);
      await second.close();
    },
  );
}

test("分组导出的副本不会夹带未归属清单任务", async ({ app }) => {
  const { page, call, files } = app;
  const group = await call("create_group", { name: "项目" });
  const former = await call("create_list", {
    name: "原成员",
    group_id: group.id,
  });
  const active = await call("create_list", {
    name: "组内",
    group_id: group.id,
  });
  const {
    tasks: [unassigned, member],
  } = await call("create_tasks", {
    tasks: [
      { title: "同名", list_id: former.id },
      { title: "同名", list_id: active.id },
    ],
  });
  await call("delete_list", { id: former.id });
  await page.reload();
  await jump(page, "unassigned");
  await expect(page.locator(".task-content")).toHaveCount(1);
  await jump(page, "data");
  await picker(page, "范围").selectOption("group");
  await picker(page, "选择分组").selectOption(group.id);
  await button(page, "预览范围").click();
  const doc = await savePreview(app, "group.json");
  expect(doc.tasks.map((t) => t.id)).toEqual([member.id]);
  expect(doc.lists.map((l) => l.id)).toEqual([active.id]);
  files.open = files.save;
  await button(page, "选择并预览…").click();
  await button(page, "导入为副本").click();
  await expect(importResult(page)).toHaveText("已导入 1 项任务。");
  await app.restart();
  const { tasks } = await call("snapshot");
  expect(tasks.filter((t) => t.source).map((t) => t.source.id)).toEqual([
    member.id,
  ]);
  expect(tasks.filter((t) => t.unassigned).map((t) => t.id)).toEqual([
    unassigned.id,
  ]);
});

test("导入预览说明实际状态、附件与冲突边界，拒绝重复标签后可以重选", async ({
  app,
}) => {
  const { page, call, directory, files } = app;
  const tag = await call("create_tag", { name: "测试" });
  const { id } = await call("save_task", {
    task: { title: "原文", tag_ids: [tag.id] },
  });
  const file = path.join(directory, "a.txt");
  await writeFile(file, "必读");
  await call("add_attachment", { id, path: file });
  await call("set_task_completed", { id, completed: true });
  await call("delete_task", { id });
  const { revision } = await call("workspace_meta");
  files.open = path.join(directory, "incoming.json");
  await call("file_export", {
    scope: "all",
    include_completed: true,
    include_deleted: true,
    include_attachments: true,
    expected_revision: revision,
    path: files.open,
  });
  const original = await readFile(files.open, "utf8");
  await jump(page, "data");
  const choose = button(page, "选择并预览…");
  const apply = button(page, "导入为副本");
  await choose.click();
  const panel = apply.locator("..");
  await expect(panel).toContainText("已完成 1 项");
  await expect(panel).toContainText("回收站 1 项");
  await expect(panel).toContainText("附件 1 个");
  await expect(panel).toContainText("导入会创建副本，不会覆盖已有任务");
  await expect(panel).toContainText("不包含冲突版本、历史记录和共享视图");
  await expect(panel).not.toContainText("snapshot_without_history");
  const bad = JSON.parse(original);
  bad.tasks[0].tag_ids.push(tag.id);
  await writeFile(files.open, JSON.stringify(bad));
  await choose.click();
  await expect(page.locator("main").getByRole("alert")).toContainText("重复");
  await expect(apply).toHaveCount(0);
  expect((await call("workspace_meta")).revision).toBe(revision);
  await writeFile(files.open, original);
  await choose.click();
  await apply.click();
  await expect(importResult(page)).toHaveText("已导入 1 项任务。");
  await app.restart();
  const { tasks } = await call("snapshot");
  const copy = tasks.find((t) => t.source?.id === id);
  expect(copy).toMatchObject({ deleted: true, state: "completed" });
  expect(copy.attachments).toHaveLength(1);
  expect(copy.tag_ids).toHaveLength(1);
});

test("从导入记录逐项恢复初始规则、标签及完成状态，保留后改备注", async ({
  app,
}) => {
  const { page, call, directory } = app;
  const tag = await call("create_tag", { name: "原标签" });
  const { id } = await call("save_task", {
    task: { title: "已完成的系列", tag_ids: [tag.id] },
  });
  const rule = {
    frequency: "weekly",
    interval: 2,
    start: "2026-12-10",
    timezone: "Asia/Hong_Kong",
    until: "2027-01-31",
  };
  await call("set_recurrence", { id, ...rule });
  const completed = await call("set_task_completed", { id, completed: true });
  const file = path.join(directory, "series.json");
  await call("file_export", {
    path: file,
    expected_revision: (await call("workspace_meta")).revision,
    scope: "all",
    include_completed: true,
    include_series: true,
  });
  await app.restart(true);
  const copy = (
    await call("file_import", {
      path: file,
      digest: (await call("file_preview", { path: file })).digest,
      job_id: "ui-restore",
    })
  ).ids[0];
  const projected = await call("get_task", { id: copy });
  expect(projected.tag_ids).toHaveLength(1);
  expect(projected.tag_ids).not.toContain(tag.id);
  await call("update_task", {
    id: copy,
    notes: "保留此备注",
    remove_tags: projected.tag_ids,
  });
  await call("set_task_completed", { id: copy, completed: false });
  await call("set_recurrence", { id: copy, ...rule, frequency: "monthly" });
  await app.restart();
  for (const field of ["recurrence", "tag_ids", "decision"]) {
    await page.locator(".tasks[aria-busy=false] .task-content").click();
    const d = page.getByRole("dialog");
    await d.getByText("历史与字段恢复", { exact: true }).click();
    const history = picker(d, "变更记录");
    const opt = history.locator('option[data-op="import_copy"]');
    await expect(opt).toHaveCount(1);
    await history.selectOption(await opt.getAttribute("value"));
    await picker(d, "字段").selectOption(field);
    await button(d, "恢复此字段").click();
    await expect(d).toHaveCount(0);
    await app.restart();
    const row = await call("get_task", { id: copy });
    expect(row.notes).toBe("保留此备注");
    expect(row.recurrence).toEqual(rule);
    expect(row.tag_ids).toEqual(
      field === "recurrence" ? [] : projected.tag_ids,
    );
    expect(row.state).toBe(field === "decision" ? "completed" : "open");
    if (field === "decision")
      expect(row.completed_at).toBe(completed.completed_at);
  }
});

test("同名清单的分组在选择、筛选和导出预览中可见，按显示范围写入文件", async ({
  app,
}) => {
  const { page, call } = app;
  const targets = [];
  for (const name of ["工作", "个人"]) {
    const group = await call("create_group", { name });
    const list = await call("create_list", {
      name: "项目",
      group_id: group.id,
    });
    const task = await call("save_task", {
      task: { title: name + "条目", list_id: list.id },
    });
    targets.push({ label: name + " / 项目", id: task.id, list: list.id });
  }
  await page.reload();
  const task = page.locator(".task-content").filter({ hasText: "工作条目" });
  await expect(task).toContainText("工作 / 项目");
  await task.click();
  const dialog = page.getByRole("dialog");
  await expect(button(dialog, "所属清单")).toHaveText("工作 / 项目");
  await button(dialog, "所属清单").click();
  await expect(
    dialog.getByRole("radio", { name: "个人 / 项目" }),
  ).toBeVisible();
  await button(dialog, "关闭").click();
  await button(page, "筛选").click();
  await button(page, "清单筛选").click();
  await page.getByRole("checkbox", { name: "个人 / 项目" }).check();
  await page.keyboard.press("Escape");
  await expect(page.locator(".task-content")).toHaveCount(1);
  await jump(page, "data");
  const scope = picker(page, "范围");
  await scope.selectOption("filter");
  await button(page, "预览范围").click();
  await expect(
    page.locator(".scope-terms").getByText("个人 / 项目", { exact: true }),
  ).toBeVisible();
  expect(
    (await savePreview(app, "filter.json")).tasks.map((t) => t.id),
  ).toEqual([targets[1].id]);
  await scope.selectOption("list");
  const choice = picker(page, "选择清单");
  for (const { label, list, id } of targets) {
    await choice.selectOption({ label });
    await expect(choice).toHaveValue(list);
    await expect(button(page, "保存 JSON…")).toHaveCount(0);
    await button(page, "预览范围").click();
    await expect(
      page.locator(".export-count strong").filter({ hasText: label }),
    ).toBeVisible();
    expect(
      (await savePreview(app, id + ".json")).tasks.map((t) => t.id),
    ).toEqual([id]);
  }
});
test("相同分组路径、分组重名和字面路径不能混淆，删除重名项后恢复简名", async ({
  app,
}) => {
  const { page, call } = app;
  const a = await call("create_group", { name: "组" });
  const b = await call("create_group", { name: "组" });
  for (const group_id of [a.id, b.id])
    await call("create_list", { name: "同名", group_id });
  const x = await call("create_list", { name: "A" });
  const y = await call("create_list", { name: "A" });
  await call("create_list", { name: "无分组 / A" });
  await call("create_list", { name: "收集箱" });
  await page.reload();
  await jump(page, "data");
  const scope = picker(page, "范围");
  for (const kind of ["group", "list"]) {
    await scope.selectOption(kind);
    const options = picker(
      page,
      kind === "group" ? "选择分组" : "选择清单",
    ).locator("option");
    const names = await options.allTextContents();
    expect(new Set(names).size).toBe(names.length);
    expect(names.join()).toContain(a.id.slice(0, 8));
    expect(names.join()).toContain(b.id.slice(0, 8));
    if (kind === "list") {
      expect(names.join()).toContain(y.id.slice(0, 8));
      await picker(page, "选择清单").selectOption(x.id);
      await call("delete_list", { id: y.id });
      await app.notify();
      await expect(
        picker(page, "选择清单").locator("option:checked"),
      ).toHaveText("A");
    }
  }
});

test("同名清单在预览前离线换组，不能拿旧名称确认新版本的导出", async ({
  app,
}) => {
  const { page, call } = app;
  const a = await call("create_group", { name: "工作" });
  const b = await call("create_group", { name: "私人" });
  const left = await call("create_list", { name: "项目", group_id: a.id });
  const right = await call("create_list", { name: "项目", group_id: b.id });
  const task = await call("save_task", {
    task: { title: "同名", list_id: right.id },
  });
  await call("save_task", { task: { title: "同名", list_id: left.id } });
  await call("test_prepare_peer", [
    { op: "rename_list", input: { id: left.id, group_id: b.id } },
    { op: "rename_list", input: { id: right.id, group_id: a.id } },
  ]);
  await page.reload();
  await jump(page, "data");
  await picker(page, "范围").selectOption("list");
  const list = picker(page, "选择清单");
  await list.selectOption({ label: "工作 / 项目" });
  await expect(list).toHaveValue(left.id);
  await call("test_merge_peer");
  const preview = button(page, "预览范围");
  await preview.click();
  await expect(page.getByRole("alert")).toContainText("重新预览");
  await expect(button(page, "保存 JSON…")).toHaveCount(0);
  await expect(list.locator("option:checked")).toHaveText("私人 / 项目");
  await list.selectOption({ label: "工作 / 项目" });
  await preview.click();
  await expect(page.locator(".export-count strong")).toContainText(
    "工作 / 项目",
  );
  await expect(page.locator(".member-review [data-member]")).toHaveAttribute(
    "data-member",
    task.id,
  );
  const doc = await savePreview(app, "work.json");
  expect(doc.groups.map((g) => g.id)).toEqual([a.id]);
  expect(doc.tasks.map((t) => t.id)).toEqual([task.id]);
});

async function prepareAdoption(app) {
  const { call, directory, files } = app;
  const backup = path.join(directory, "source.lcb");
  files.open = path.join(directory, "incoming.json");
  await call("save_task", { task: { title: "原任务" } });
  await call("backup", { path: backup });
  await call("file_export", {
    path: files.open,
    scope: "all",
    expected_revision: (await call("workspace_meta")).revision,
  });
  await app.restart(true);
  return backup;
}

for (const late of [false, true]) {
  test(
    "恢复后丢弃旧工作区" + (late ? "迟到的" : "已显示的") + "导入预览",
    async ({ app }) => {
      const { page, call, files } = app;
      const backup = await prepareAdoption(app);
      await jump(page, "data");
      const choose = button(page, "选择并预览…");
      const apply = button(page, "导入为副本");
      const read = app.observeReply("workspace_meta");
      if (late) {
        const hold = app.holdNextReply("file_preview");
        try {
          await choose.click();
          await hold.received;
          await call("restore_backup", { path: backup });
          await app.notify();
          await read;
        } finally {
          hold.release();
        }
        await hold.delivered;
      } else {
        await choose.click();
        await expect(apply).toBeVisible();
        const original = files.open;
        files.open = backup;
        await button(page, "选择备份…").click();
        await button(page, "恢复到本机").click();
        await read;
        await expect(page.getByRole("status")).toContainText("恢复完成");
        files.open = original;
      }
      await expect(apply).toHaveCount(0);
      await choose.click();
      await apply.click();
      await expect(importResult(page)).toHaveText("已导入 1 项任务。");
      await app.restart();
      expect((await call("snapshot")).tasks).toHaveLength(2);
    },
  );
}

for (const [op, label] of [
  ["save_view", "保存排序"],
  ["backup", "创建备份…"],
  ["file_import", "导入为副本"],
]) {
  test(
    label + "送达前切换工作区，原请求不得作用于恢复后的数据",
    async ({ app }) => {
      const { page, call, files, directory } = app;
      const backup = await prepareAdoption(app);
      const old = (await call("workspace_meta")).workspace_id;
      await jump(page, op === "save_view" ? "list/inbox" : "data");
      if (op === "save_view")
        await picker(page, "排序方式").selectOption("manual");
      if (op === "backup") files.save = path.join(directory, "target.lcb");
      if (op === "file_import") await button(page, "选择并预览…").click();
      const hold = app.holdNextRequest(op);
      let restored;
      try {
        await button(page, label).click();
        expect((await hold.received).expected_workspace_id).toBe(old);
        await call("restore_backup", { path: backup });
        restored = await call("workspace_meta");
        expect(restored.workspace_id).not.toBe(old);
      } finally {
        hold.release();
      }
      await expect(hold.delivered).rejects.toThrow("workspace_changed");
      await expect(page.getByRole("alert")).toContainText(/已切换|已更新/);
      if (op === "backup")
        await expect(readFile(files.save)).rejects.toMatchObject({
          code: "ENOENT",
        });
      await app.restart();
      expect(await call("workspace_meta")).toEqual(restored);
      expect((await call("snapshot")).tasks).toHaveLength(1);
      if (op === "file_import") await button(page, "选择并预览…").click();
      if (op === "save_view")
        await picker(page, "排序方式").selectOption("manual");
      const accepted = app.observeReply(op);
      await button(page, label).click();
      await accepted;
      if (op === "backup")
        expect((await readFile(files.save)).length).toBeGreaterThan(0);
      if (op === "save_view")
        expect((await call("workspace_meta")).views[0].sort).toBe("manual");
      if (op === "file_import")
        expect((await call("snapshot")).tasks).toHaveLength(2);
    },
  );
}

test("全部范围预览不依赖旧目录，但不能跨工作区执行", async ({ app }) => {
  const { page, call } = app;
  const backup = await prepareAdoption(app);
  await jump(page, "data");
  const hold = app.holdNextRequest("preview_export");
  const preview = button(page, "预览范围");
  try {
    await preview.click();
    await hold.received;
    await call("restore_backup", { path: backup });
  } finally {
    hold.release();
  }
  await expect(page.getByRole("alert")).toContainText("工作区已切换");
  await expect(button(page, "保存 JSON…")).toHaveCount(0);
  await jump(page, "all");
  await expect(page.locator(".task-content")).toHaveCount(1);
  await jump(page, "data");
  await call("save_task", { task: { title: "第二项" } });
  await preview.click();
  const doc = await savePreview(app, "all-current.json");
  expect(doc.tasks.map((t) => t.title).sort()).toEqual(
    ["原任务", "第二项"].sort(),
  );
});
