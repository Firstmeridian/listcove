import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, jump, newTask } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const panel = (d) => d.getByText("历史与字段恢复", { exact: true });
const events = (d) =>
  d.getByRole("combobox", { name: "变更记录", exact: true });
const entries = (d) => events(d).locator("[data-op]");
async function selectField(d, event, field) {
  await events(d).selectOption(event);
  await d
    .getByRole("combobox", { name: "字段", exact: true })
    .selectOption(field);
}
async function open(app) {
  const { page, call } = app;
  await newTask(page, "原来的标题");
  const { id } = (await call("snapshot")).tasks[0];
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog");
  await expect(d.locator("#detail-title")).toHaveValue("原来的标题");
  return { d, id };
}
test("历史随普通保存和步骤更新，撤回旧确认，保留未提交的草稿", async ({
  app,
}) => {
  const { d, id } = await open(app);
  await panel(d).click();
  await expect(entries(d)).toHaveCount(1);
  const initial = await entries(d).first().getAttribute("value");
  await selectField(d, initial, "title");
  await expect(d.locator("pre")).toHaveText("原来的标题");
  await d.locator("summary").filter({ hasText: "任务步骤" }).click();
  await d.getByLabel("步骤名称").fill("后提交的步骤");
  await d.locator("#detail-title").fill("新标题");
  await button(d, "保存").click();
  await expect(d).toContainText("任务已保存");
  await expect(entries(d)).toHaveCount(2);
  await expect(events(d)).toHaveValue("");
  await expect(d.locator("pre")).toHaveCount(0);
  await expect(d.getByLabel("步骤名称")).toHaveValue("后提交的步骤");
  await button(d, "添加").click();
  await expect(entries(d)).toHaveCount(3);
  await selectField(d, initial, "title");
  await button(d, "恢复此字段").click();
  await expect(d).toHaveCount(0);
  await app.restart();
  expect(await app.call("get_task", { id })).toMatchObject({
    title: "原来的标题",
    steps: [{ title: "后提交的步骤" }],
  });
});
test("历史读取原位重试，成功后清掉旧错误，不重复写任务", async ({ app }) => {
  const { d, id } = await open(app);
  const before = await app.call("workspace_meta");
  app.failNextRead("history");
  await panel(d).click();
  await expect(d.getByRole("alert")).toContainText("模拟读取失败");
  await expect(events(d)).toHaveCount(0);
  const read = app.holdNextReply("history");
  try {
    await button(d, "重试").click();
    expect((await read.received).events).toHaveLength(1);
    await expect(d.getByRole("alert")).toHaveCount(0);
    await expect(events(d)).toHaveCount(0);
  } finally {
    read.release();
  }
  await expect(entries(d)).toHaveCount(1);
  await panel(d).click();
  app.failNextRead("history");
  await panel(d).click();
  await expect(d.getByRole("alert")).toContainText("模拟读取失败");
  await panel(d).click();
  await panel(d).click();
  await expect(entries(d)).toHaveCount(1);
  await expect(d.getByRole("alert")).toHaveCount(0);
  expect((await app.call("workspace_meta")).revision).toEqual(before.revision);
  expect((await app.call("history", { id })).events).toHaveLength(1);
});
test("迟到的旧历史不能覆盖重开面板后的新记录和选择", async ({ app }) => {
  const { d } = await open(app);
  await app.page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.historyReplies = 0;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      const v = await invoke(cmd, args);
      if (args?.op === "history") window.historyReplies++;
      return v;
    };
  });
  const first = app.holdNextReply("history");
  try {
    await panel(d).click();
    await first.received;
    await panel(d).click();
    await d.locator("summary").filter({ hasText: "任务步骤" }).click();
    await d.getByLabel("步骤名称").fill("添加一步");
    await button(d, "添加").click();
    await expect(d.getByRole("checkbox", { name: "添加一步" })).toBeVisible();
    await panel(d).click();
    await expect(entries(d)).toHaveCount(2);
    await selectField(
      d,
      await entries(d).filter({ hasText: "创建任务" }).getAttribute("value"),
      "title",
    );
  } finally {
    first.release();
  }
  await app.page.waitForFunction(() => window.historyReplies === 2);
  await app.page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  await expect(entries(d)).toHaveCount(2);
  await expect(d.locator("pre")).toHaveText("原来的标题");
});
test("历史先于详情看到外部修改时不允许用旧详情确认恢复", async ({ app }) => {
  const { d, id } = await open(app);
  await app.call("update_task", { id, title: "外部新标题" });
  await panel(d).click();
  await expect(d).toContainText("重新打开任务后再恢复");
  await expect(entries(d)).toHaveCount(2);
  await selectField(
    d,
    await entries(d).filter({ hasText: "创建任务" }).getAttribute("value"),
    "title",
  );
  await expect(button(d, "恢复此字段")).toHaveCount(0);
  expect((await app.call("get_task", { id })).title).toBe("外部新标题");
});
test("两次完成使用实际完成时刻区分候选和预览，恢复后保留后续备注", async ({
  app,
}) => {
  const { page, call } = app,
    file = join(app.directory, "past.json");
  const earlier = "2023-06-12T02:55:39.017+08:00";
  const task = await call("save_task", { task: { title: "完成决定" } });
  await call("set_task_completed", { id: task.id, completed: true });
  await call("file_export", {
    path: file,
    scope: "all",
    include_completed: true,
    expected_revision: (await call("workspace_meta")).revision,
  });
  const doc = JSON.parse(await readFile(file, "utf8"));
  Object.assign(doc.tasks[0], {
    created_at: "2023-06-11T02:55:39+08:00",
    completed_at: earlier,
    updated_at: earlier,
  });
  await writeFile(file, JSON.stringify(doc));
  await app.restart(true);
  const [id] = (
    await call("file_import", {
      path: file,
      digest: (await call("file_preview", { path: file })).digest,
      job_id: "ui-completion",
    })
  ).ids;
  const [initial] = (await call("history", { id })).events;
  await call("set_task_completed", { id, completed: false });
  await call("test_prepare_peer", [
    {
      op: "restore_field",
      input: { id, field: "decision", event_id: initial.id },
    },
  ]);
  const latest = await call("set_task_completed", { id, completed: true });
  await call("test_merge_peer");
  await call("update_task", { id, notes: "保留备注" });
  await app.restart();
  const merged = await call("get_task", { id });
  expect(merged.conflicts.decision).toHaveLength(2);
  await jump(page, "all");
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog");
  await panel(d).click();
  const choices = d.locator(".conflict li");
  await expect(choices).toHaveCount(2);
  const oldLabel = "已完成 · 2023-06-12 02:55:39.017 UTC+08:00";
  const newLabel =
    "已完成 · " + latest.completed_at.slice(0, -1).replace("T", " ") + " UTC";
  expect((await choices.allInnerTexts()).sort()).toEqual(
    [oldLabel, newLabel].sort(),
  );
  const records = (await call("history", { id })).events.filter(
    (e) => e.fields.decision?.completed_at && e.op !== "import_copy",
  );
  for (const same of [true, false]) {
    const ev = records.find(
      (e) => (e.fields.decision.completed_at === merged.completed_at) === same,
    );
    await selectField(d, ev.id, "decision");
    await expect(d.locator("pre")).toHaveText(
      ev.fields.decision.completed_at === earlier ? oldLabel : newLabel,
    );
  }
  await button(d, "恢复此字段").click();
  await expect(d).toHaveCount(0);
  await app.restart();
  const after = await call("get_task", { id });
  expect(after.completed_at).toBe(
    merged.completed_at === earlier ? latest.completed_at : earlier,
  );
  expect(after.conflicts.decision).toBeUndefined();
  expect(after.notes).toBe("保留备注");
});
for (const tag of [false, true]) {
  test(
    "失效" + (tag ? "标签" : "清单") + "不允许覆盖后续归属",
    async ({ app }) => {
      const { page, call } = app;
      const old = await call(tag ? "create_tag" : "create_list", {
        name: "已失效",
      });
      const { id } = await call("save_task", {
        task: {
          title: "归属核对",
          ...(tag ? { tag_ids: [old.id] } : { list_id: old.id }),
        },
      });
      const initial = (await call("history", { id })).events[0];
      if (!tag) await call("update_task", { id, list_id: "inbox" });
      const current = await call("create_tag", { name: "新标签" });
      await call("update_task", { id, add_tags: [current.id] });
      await page.reload();
      await page.locator(".task-content").click();
      const d = page.getByRole("dialog");
      await panel(d).click();
      await selectField(d, initial.id, tag ? "tag_ids" : "list_id");
      await expect(d.locator("pre")).toHaveText(old.name);
      await d.locator(".history-facts summary").click();
      await expect(d.locator(".history-facts code").last()).toHaveText(
        JSON.stringify(tag ? [old.id] : old.id),
      );
      await call(tag ? "delete_tag" : "delete_list", { id: old.id });
      const before = await call("workspace_meta");
      await button(d, "恢复此字段").click();
      await expect(d.getByRole("alert")).toContainText(
        tag ? "原标签已不可用" : "原清单已不可用",
      );
      await app.restart();
      expect((await call("workspace_meta")).revision).toEqual(before.revision);
      expect(await call("get_task", { id })).toMatchObject({
        tag_ids: [current.id],
        list_id: "inbox",
      });
    },
  );
}
test("清单删除后旧窗口及未归属视图都不能生成，重选后仍可生成原日期", async ({
  app,
}) => {
  const { page, call } = app;
  const a = await call("create_list", { name: "初始清单" });
  const { id } = await call("save_task", {
    task: { title: "来源模板", list_id: a.id },
  });
  await call("set_recurrence", {
    id,
    frequency: "daily",
    start: "2026-12-01",
    timezone: "Asia/Hong_Kong",
  });
  await page.reload();
  const d = page.getByRole("dialog");
  async function prepare() {
    await page.locator(".task-content").click();
    await d.getByText("重复任务", { exact: true }).click();
    await d.getByLabel("生成实例至").fill("2026-12-02");
  }
  await prepare();
  const generate = button(d, "生成实例");
  await call("delete_list", { id: a.id });
  const revision = (await call("workspace_meta")).revision;
  await generate.click();
  await expect(d.getByRole("alert")).toContainText("重新选择清单");
  await expect(generate).toBeDisabled();
  await app.restart();
  expect((await call("workspace_meta")).revision).toEqual(revision);
  await jump(page, "unassigned");
  await prepare();
  await expect(generate).toBeDisabled();
  await button(d, "所属清单").click();
  await d.getByRole("radio", { name: "收集箱", exact: true }).click();
  await expect(generate).toBeDisabled();
  await button(d, "保存").click();
  await expect(d.getByLabel("生成实例至")).toHaveValue("2026-12-02");
  await expect(d).toContainText("任务已保存。请核对生成截止日");
  expect((await call("get_task", { id })).list_id).toBe("inbox");
  await generate.click();
  await expect(d).toContainText("本机已保存");
  await app.restart();
  const rows = (await call("snapshot")).tasks.filter((t) => t.series_id === id);
  expect(rows.map((t) => t.original_date).sort()).toEqual([
    "2026-12-01",
    "2026-12-02",
  ]);
  expect(rows.every((t) => t.list_id === "inbox")).toBe(true);
});
test("详情尚未获知其他窗口的写入时，恢复需在提交时核对旧版本", async ({
  app,
}) => {
  const { d, id } = await open(app);
  await panel(d).click();
  await expect(entries(d)).toHaveCount(1);
  await selectField(d, await entries(d).getAttribute("value"), "title");
  await app.call("update_task", { id, title: "后改标题" });
  await button(d, "恢复此字段").click();
  await expect(d.getByRole("alert")).toContainText("本次操作未执行");
  await expect(entries(d)).toHaveCount(2);
  await expect(d.locator("pre")).toHaveCount(0);
  await app.restart();
  expect((await app.call("get_task", { id })).title).toBe("后改标题");
});

for (const which of [
  "删除任务",
  "恢复标题",
  "恢复清单",
  "恢复标签",
  "无关清单",
]) {
  test("详情确认送达前改名 · " + which, async ({ app }) => {
    const { call, page } = app;
    const old = await call("create_list", { name: "原始清单" });
    const live = await call("create_list", { name: "当前清单" });
    const tag = await call("create_tag", { name: "原始标签" });
    const { id } = await call("save_task", {
      task: { title: "原始标题", list_id: old.id, tag_ids: [tag.id] },
    });
    const initial = (await call("history", { id })).events[0];
    await call("update_task", {
      id,
      title: "新标题",
      list_id: live.id,
      remove_tags: [tag.id],
    });
    const deleteTask = which === "删除任务",
      tags = which === "恢复标签",
      list = which === "恢复清单",
      allow = which === "无关清单";
    const target = tags ? tag : list || allow ? old : live;
    const op = deleteTask ? "delete_task" : "restore_field";
    const d = page.getByRole("dialog");
    const prepare = async () => {
      await page.locator(".task-content").click();
      if (deleteTask) await button(d, "删除任务").click();
      else {
        await panel(d).click();
        await selectField(
          d,
          initial.id,
          tags ? "tag_ids" : list ? "list_id" : "title",
        );
        if (tags || list) {
          await d.locator(".history-facts summary").click();
          await expect(d.locator(".history-facts code").last()).toHaveText(
            JSON.stringify(tags ? [target.id] : target.id),
          );
        } else await expect(d.locator("pre")).toHaveText("原始标题");
      }
    };
    const action = button(d, deleteTask ? "移至回收站" : "恢复此字段");
    await page.reload();
    await prepare();
    const pending = app.holdNextRequest(op);
    await action.click();
    await pending.received;
    let before;
    try {
      await call(tags ? "rename_tag" : "rename_list", {
        id: target.id,
        name: "改名后",
      });
      before = await call("workspace_meta");
    } finally {
      pending.release();
    }
    if (allow) await pending.delivered;
    else {
      await expect(pending.delivered).rejects.toThrow("stale_version");
      await expect(d.getByRole("alert")).toContainText("本次操作未执行");
      expect(await call("workspace_meta")).toEqual(before);
      expect((await call("history", { id })).events).toHaveLength(2);
      await app.restart();
      await prepare();
      await expect(
        tags || list ? d.locator("pre") : button(d, "所属清单"),
      ).toContainText("改名后");
      const applied = app.observeReply(op);
      await action.click();
      await applied;
    }
    await app.restart();
    expect(await call("get_task", { id })).toMatchObject({
      title: deleteTask || tags || list ? "新标题" : "原始标题",
      deleted: deleteTask,
      list_id: list ? old.id : live.id,
      tag_ids: tags ? [tag.id] : [],
    });
    expect(
      (await call("history", { id })).events.filter((e) => e.op === op),
    ).toHaveLength(1);
  });
}

for (const field of ["list_id", "title"]) {
  test("历史恢复在途出现同名清单 · " + field, async ({ app }) => {
    const { page, call } = app;
    const old = await call("create_list", { name: "旧清单" });
    const live = await call("create_list", { name: "新清单" });
    const { id } = await call("save_task", {
      task: { title: "先前", list_id: old.id },
    });
    const initial = (await call("history", { id })).events[0];
    await call("update_task", {
      id,
      title: "当下",
      list_id: live.id,
      notes: "保留",
    });
    const before = await call("history", { id });
    const d = page.getByRole("dialog");
    const prepare = async () => {
      await page.locator(".task-content").click();
      await panel(d).click();
      await selectField(d, initial.id, field);
    };
    await page.reload();
    await prepare();
    const action = button(d, "恢复此字段");
    const target = field === "list_id" ? old : live;
    const pending = app.holdNextRequest("restore_field");
    await action.click();
    await pending.received;
    await call("create_list", { name: target.name });
    pending.release();
    await expect(pending.delivered).rejects.toThrow("stale_version");
    await app.restart();
    expect(await call("history", { id })).toEqual(before);
    await prepare();
    await expect(
      field === "list_id" ? d.locator("pre") : button(d, "所属清单"),
    ).toContainText("无分组 / " + target.name + " · " + target.id.slice(0, 8));
    const restored = app.observeReply("restore_field");
    await action.click();
    await restored;
    expect(app.requests("restore_field")).toHaveLength(2);
    await app.restart();
    expect(await call("get_task", { id })).toMatchObject({
      list_id: field === "list_id" ? old.id : live.id,
      title: field === "title" ? "先前" : "当下",
      notes: "保留",
    });
    expect((await call("history", { id })).events).toHaveLength(
      before.events.length + 1,
    );
  });
}
