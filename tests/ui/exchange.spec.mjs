import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const picker = (page, name) =>
  page.getByRole("combobox", { name, exact: true });

async function savePreview(app, name) {
  const { page, files, directory } = app;
  files.save = path.join(directory, name);
  await button(page, "保存 JSON…").click();
  await expect(page.locator("main").getByRole("status")).toContainText(name);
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
  await expect(page.locator("main").getByRole("status")).toContainText(
    "导入完成",
  );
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
  await expect(page.locator("main").getByRole("status")).toContainText(
    "导入完成",
  );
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
