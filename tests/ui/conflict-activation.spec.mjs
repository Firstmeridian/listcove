import { readFile } from "node:fs/promises";
import { reviewedList, test, expect, hold, jump } from "./fixture.mjs";
import { seed } from "./detail-actions.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const interrupted = (root) =>
  root.getByRole("status").filter({ hasText: "操作期间内容已更新" });

async function openDetail(app, panel = "任务步骤") {
  const data = await seed(app);
  const { page } = app;
  await page.reload();
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  if (panel) await dialog.locator("summary").filter({ hasText: panel }).click();
  await expect(button(dialog, "所属清单")).toHaveText(data.list.name);
  return { ...data, id: data.task.id, dialog };
}

// Verify a real conflict in the host before the press and after cancellation.
// A list rename changes only the directory, not the task or its candidates.
for (const [label, keyboard] of [
  ["确认移除", true],
  ["移除步骤", true],
  ["保留此版本", false],
]) {
  test(
    label +
      " · 按住" +
      (keyboard ? "空格" : "鼠标") +
      "期间清单改名必须重新激活",
    async ({ app }) => {
      const { page, call } = app;
      const { id, dialog, list, conflict, step, original } =
        await openDetail(app);
      const selected = button(dialog, label);
      const key = "step." + conflict.id;
      const remove = label === "移除步骤";
      const op = remove ? "remove_step" : "resolve_step";
      const candidate =
        label === "保留此版本"
          ? { title: conflict.title, completed: true }
          : null;
      const history = await call("history", { id });
      const release = await hold(page, selected, keyboard);
      const latest = await call("rename_list", { id: list.id, name: "现清单" });
      await app.notify();
      await expect(button(dialog, "所属清单")).toHaveText(latest.name);
      if (keyboard) await expect(selected).toBeFocused();
      const before = await call("get_task", { id });
      expect(before.version).toBe(original.version);
      expect(before.conflicts[key]).toHaveLength(2);
      await release();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      const after = await call("get_task", { id });
      expect({
        requests: app.requests(op).length,
        conflicts: after.conflicts[key]?.length ?? 0,
      }).toEqual({ requests: 0, conflicts: 2 });
      expect(after).toEqual(before);
      expect(await call("history", { id })).toEqual(history);
      await expect(interrupted(dialog)).toBeVisible();
      const saved = app.observeReply(op);
      await selected.click();
      await saved;
      expect(app.requests(op)).toEqual([
        {
          id,
          expected_version: before.version,
          ...(await app.owner()),
          ...reviewedList(latest, true),
          expected_list_version: latest.version,
          ...(remove
            ? { step_id: step.id }
            : { step_id: conflict.id, candidate }),
        },
      ]);
      await app.restart();
      const result = await call("get_task", { id });
      const changes = (await call("history", { id })).events.filter(
        (ev) => ev.op === op && !history.events.some((old) => old.id === ev.id),
      );
      expect(changes).toHaveLength(1);
      expect(
        changes[0].fields["step." + (remove ? step.id : conflict.id)],
      ).toEqual(candidate);
      if (remove) {
        expect(result.conflicts).toEqual(before.conflicts);
        expect(result.steps.some((s) => s.id === step.id)).toBe(false);
      } else {
        expect(result.conflicts).toEqual({});
        expect(result.steps.find((s) => s.id === step.id)).toEqual(step);
        expect(result.steps.find((s) => s.id === conflict.id)).toEqual(
          candidate ? { id: conflict.id, ...candidate } : undefined,
        );
      }
    },
  );
}

test("冲突候选不变时备注刷新不应中断长按，重复按键只保留一次决定", async ({
  app,
}) => {
  const { page, call } = app;
  const { id, dialog, conflict, list } = await openDetail(app);
  const keep = button(dialog, "保留此版本");
  const release = await hold(page, keep, true);
  const note = await call("update_task", { id, notes: "无关更新" });
  const read = app.observeReply("get_task", (input) => input.id === id);
  await app.notify();
  expect((await read).version).toBe(note.version);
  await expect(keep).toBeFocused();
  await page.keyboard.down("Space");
  expect(app.requests("resolve_step")).toEqual([]);
  const saved = app.observeReply("resolve_step");
  await release();
  await saved;
  const candidate = { title: conflict.title, completed: true };
  expect(app.requests("resolve_step")).toEqual([
    {
      id,
      step_id: conflict.id,
      candidate,
      expected_version: note.version,
      ...(await app.owner()),
      ...reviewedList(list, true),
      expected_list_version: list.version,
    },
  ]);
  await app.restart();
  const task = await call("get_task", { id });
  expect(task.notes).toEqual(note.notes);
  expect(task.conflicts).toEqual({});
  expect(task.steps).toContainEqual({ id: conflict.id, ...candidate });
});

test("另一端先解决步骤冲突，旧按键取消并提示，不能移除已保留的步骤", async ({
  app,
}) => {
  const { page, call } = app;
  const { id, dialog, conflict, original } = await openDetail(app);
  const release = await hold(page, button(dialog, "确认移除"), true);
  const before = await call("resolve_step", {
    id,
    step_id: conflict.id,
    expected_version: original.version,
    candidate: { title: conflict.title, completed: true },
  });
  const history = await call("history", { id });
  await app.notify();
  await expect(button(dialog, "确认移除")).toHaveCount(0);
  await release();
  await expect(
    dialog.getByRole("checkbox", { name: conflict.title }),
  ).toBeChecked();
  expect(app.requests("resolve_step")).toEqual([]);
  expect(app.requests("remove_step")).toEqual([]);
  expect((await call("get_task", { id })).version).toBe(before.version);
  expect(await call("history", { id })).toEqual(history);
  await expect(interrupted(dialog)).toBeVisible();
});

test("冲突决定已派发后清单改名，由宿主拒绝旧前提，重新核对后才可保留", async ({
  app,
}) => {
  const { page, call } = app;
  const { id, dialog, conflict, list } = await openDetail(app);
  const keep = button(dialog, "保留此版本");
  const request = app.holdNextRequest("resolve_step");
  await keep.focus();
  await page.keyboard.down("Enter");
  const attempted = await request.received;
  expect(attempted.expected_list_version).toBe(list.version);
  const latest = await call("rename_list", { id: list.id, name: "已改名" });
  await app.notify();
  await expect(button(dialog, "所属清单")).toHaveText(latest.name);
  const history = await call("history", { id });
  request.release();
  await expect(dialog.getByRole("alert")).toContainText("步骤未保存");
  await expect(keep).toBeEnabled();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(app.requests("resolve_step")).toHaveLength(1);
  expect(await call("history", { id })).toEqual(history);
  expect(
    (await call("get_task", { id })).conflicts["step." + conflict.id],
  ).toHaveLength(2);
  const saved = app.observeReply("resolve_step");
  await keep.press("Enter");
  await saved;
  expect(app.requests("resolve_step")).toEqual([
    attempted,
    {
      ...attempted,
      ...reviewedList(latest, true),
      expected_list_version: latest.version,
    },
  ]);
});

for (const label of [
  "完成 独立保存",
  "标记重要 独立保存",
  "选择任务 独立保存",
  "保存排序",
]) {
  test(label + " · 按住时所见清单改名，放开不沿用旧手势", async ({ app }) => {
    const { page, call } = app;
    const {
      task: { id },
      list,
    } = await seed(app);
    const sort = label === "保存排序";
    const select = label.startsWith("选择");
    const op = sort
      ? "save_view"
      : select
        ? "check_task_selection"
        : label.startsWith("完成")
          ? "set_task_completed"
          : "update_task";
    await page.reload();
    if (sort) {
      await jump(page, "list/" + list.id);
      await page.getByLabel("排序方式").selectOption("manual");
    }
    if (select) await button(page, "选择").click();
    const target = select
      ? page.getByRole("checkbox", { name: label })
      : button(page, label);
    const release = await hold(page, target);
    const latest = await call("rename_list", { id: list.id, name: "同一清单" });
    await app.notify();
    await expect(
      sort ? page.locator("h1") : page.locator(".task-meta"),
    ).toContainText(latest.name);
    await expect(page.locator(".tasks")).toHaveAttribute("aria-busy", "false");
    const before = await call("get_task", { id });
    await release();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(app.requests(op)).toEqual([]);
    expect(await call("get_task", { id })).toEqual(before);
    await expect(interrupted(page)).toBeVisible();
    const saved = app.observeReply(op);
    await target.click();
    await saved;
    expect(app.requests(op)).toHaveLength(1);
    if (select) await expect(target).toBeChecked();
    else if (sort)
      expect(
        (await call("workspace_meta")).views.find((v) => v.id === list.id)
          ?.sort,
      ).toBe("manual");
    else
      expect(await call("get_task", { id })).toMatchObject(
        op === "set_task_completed"
          ? { state: "completed" }
          : { priority: "important" },
      );
  });
}

test("按住恢复时目标标签改名，须重新核对同一 ID 的预览", async ({ app }) => {
  const { page, call } = app;
  const tag = await call("create_tag", { name: "旧名称" });
  const { id } = await call("save_task", {
    task: { title: "历史", add_tags: [tag.id] },
  });
  const initial = (await call("history", { id })).events[0];
  await call("update_task", { id, remove_tags: [tag.id] });
  await page.reload();
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("历史与字段恢复", { exact: true }).click();
  await dialog.getByLabel("变更记录").selectOption(initial.id);
  await dialog
    .getByRole("combobox", { name: "字段", exact: true })
    .selectOption("tag_ids");
  await expect(dialog.locator("pre")).toContainText("旧名称");
  const restore = button(dialog, "恢复此字段");
  const release = await hold(page, restore, true);
  await call("rename_tag", { id: tag.id, name: "新名称" });
  await app.notify();
  await expect(dialog.locator("pre")).toContainText("新名称");
  const before = await call("history", { id });
  await release();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(app.requests("restore_field")).toEqual([]);
  expect(await call("history", { id })).toEqual(before);
  await expect(interrupted(dialog)).toBeVisible();
  const done = app.observeReply("restore_field");
  await restore.press("Space");
  await done;
  await app.restart();
  expect((await call("get_task", { id })).tag_ids).toEqual([tag.id]);
});

for (const [panel, label, op] of [
  ["附件", "移除附件", "remove_attachment"],
  ["附件", "保存附件副本", "file_attachment"],
  ["重复任务", "保存重复规则", "set_recurrence"],
  ["重复任务", "生成实例", "generate_occurrences"],
  [null, "移至回收站", "delete_task"],
]) {
  test(
    label + " · 跨清单改名松手取消，无关更新后仍可重新激活",
    async ({ app }) => {
      const { page, call } = app;
      if (op === "generate_occurrences")
        await page.clock.setFixedTime(new Date("2026-11-30T05:00:00Z"));
      const { id, dialog, list } = await openDetail(app, panel);
      if (op === "delete_task") await button(dialog, "删除任务").click();
      if (op === "file_attachment")
        app.files.save = app.directory + "/copy.txt";
      if (op === "generate_occurrences")
        await dialog.getByLabel("生成实例至").fill("2026-12-01");
      const action = button(dialog, label);
      const release = await hold(page, action, true);
      await call("rename_list", { id: list.id, name: "改名后" });
      await app.notify();
      await expect(button(dialog, "所属清单")).toHaveText("改名后");
      const before = await call("history", { id });
      await release();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      expect(app.requests(op)).toEqual([]);
      expect(await call("history", { id })).toEqual(before);
      await expect(interrupted(dialog)).toBeVisible();
      if (op === "delete_task") {
        // Re-establish the first click under the new list name.
        await expect(action).toHaveCount(0);
        await button(dialog, "删除任务").click();
      }
      if (op === "generate_occurrences") {
        // A generation date that was entered by hand is still unsaved.
        // The old press is over. Check the renamed target before reusing it.
        await expect(action).toBeDisabled();
        await expect(dialog.getByLabel("生成实例至")).toHaveValue("2026-12-01");
        await button(dialog, "确认当前任务").press("Space");
        expect(app.requests(op)).toHaveLength(0);
        await expect(dialog.getByLabel("生成实例至")).toHaveValue("2026-12-01");
      }
      const retry = await hold(page, action, true);
      const read = app.observeReply("get_task");
      await call("create_tag", { name: "其他修改" });
      await app.notify();
      await read;
      await expect(action).toBeFocused();
      const sent = app.observeReply(op);
      await retry();
      await sent;
      expect(app.requests(op)).toHaveLength(1);
      if (op === "file_attachment")
        expect(await readFile(app.files.save, "utf8")).toBe("原件");
      if (op === "remove_attachment")
        expect((await call("get_task", { id })).attachments).toEqual([]);
      if (op === "delete_task")
        expect((await call("get_task", { id })).deleted).toBe(true);
      if (op === "generate_occurrences") {
        await app.restart();
        expect(
          (await call("snapshot")).tasks.filter((t) => t.series_id === id),
        ).toMatchObject([{ list_id: list.id, planned_date: "2026-12-01" }]);
      }
    },
  );
}

test("默认生成日没有独立草稿，清单改名后看清新名称即可直接生成", async ({
  app,
}) => {
  const { page, call } = app;
  await page.clock.setFixedTime(new Date("2026-12-01T05:00:00Z"));
  const { id, list, dialog } = await openDetail(app, "重复任务");
  const through = dialog.getByLabel("生成实例至");
  await expect(through).toHaveValue("2026-12-01");
  const action = button(dialog, "生成实例");
  const release = await hold(page, action, true);
  await call("rename_list", { id: list.id, name: "改名后" });
  await app.notify();
  await expect(button(dialog, "所属清单")).toHaveText("改名后");
  await release();
  await expect(interrupted(dialog)).toBeVisible();
  await expect(button(dialog, "确认当前任务")).toHaveCount(0);
  expect(app.requests("generate_occurrences")).toHaveLength(0);
  const reply = app.observeReply("generate_occurrences");
  await action.press("Space");
  await reply;
  expect(app.requests("generate_occurrences")).toHaveLength(1);
  await app.restart();
  expect(
    (await call("snapshot")).tasks.filter((t) => t.series_id === id),
  ).toMatchObject([{ list_id: list.id, planned_date: "2026-12-01" }]);
});

for (const timing of ["核对前", "派发后"]) {
  test(
    "生成实例 · 清单改名在" + timing + "，不能绕过归属核对或推进生成范围",
    async ({ app }) => {
      const { call } = app;
      const { id, list, dialog, original } = await openDetail(app);
      await dialog.getByLabel("步骤名称").fill("未提交步骤");
      await dialog.getByText("重复任务", { exact: true }).click();
      const through = "2026-12-01";
      await dialog.getByLabel("生成实例至").fill(through);
      const generate = button(dialog, "生成实例");
      const op = "generate_occurrences";
      const before = timing === "核对前";
      const request = !before && app.holdNextRequest(op);
      const initial = {
        ...(await app.owner()),
        id,
        through,
        expected_version: original.version,
      };
      if (request) {
        await generate.click();
        await request.received;
      }
      const renamed = await call("rename_list", {
        id: list.id,
        name: "另一名称",
      });
      const revision = (await call("workspace_meta")).revision;
      if (request) {
        request.release();
        await expect(request.delivered).rejects.toThrow(/stale_version/);
      }
      await app.notify();
      const review = button(dialog, "确认当前任务");
      await expect(review).toBeVisible();
      if (before) await generate.evaluate((el) => el.click());
      expect((await call("workspace_meta")).revision).toEqual(revision);
      const first = before
        ? []
        : [
            {
              ...initial,
              ...reviewedList(list, true),
              expected_list_version: list.version,
            },
          ];
      expect(app.requests(op)).toEqual(first);
      await expect(generate).toBeDisabled();
      if (request)
        await expect(dialog.getByRole("alert")).toContainText("未生成实例");
      await review.click();
      expect(app.requests(op)).toEqual(first);
      const done = app.observeReply(op);
      await generate.click();
      expect((await done).ids).toHaveLength(1);
      expect(app.requests(op)).toEqual([
        ...first,
        {
          ...initial,
          ...reviewedList(renamed, true),
          expected_list_version: renamed.version,
        },
      ]);
      await expect(dialog.getByLabel("步骤名称")).toHaveValue("未提交步骤");
      await app.restart();
      expect(
        (await call("snapshot")).tasks.filter((t) => t.series_id === id),
      ).toEqual([
        expect.objectContaining({
          list_id: list.id,
          original_date: through,
          steps: [],
        }),
      ]);
    },
  );
}

test("保留未变的删除选项也必须核对更新后的另一候选", async ({ app }) => {
  const { page, call } = app;
  const { id, dialog, conflict, original } = await openDetail(app);
  const item = { id, step_id: conflict.id, expected_version: original.version };
  const choice = button(dialog, "确认移除");
  const release = await hold(page, choice, true);
  await call("test_prepare_peer", [
    {
      op: "resolve_step",
      input: { ...item, candidate: { title: conflict.title, completed: true } },
    },
    { op: "set_step", input: { id, step_id: conflict.id, title: "新内容" } },
  ]);
  await call("resolve_step", { ...item, candidate: null });
  await call("test_merge_peer");
  await app.notify();
  await expect(dialog.locator(".conflict")).toContainText("新内容");
  const before = await call("get_task", { id });
  const history = await call("history", { id });
  expect(before.conflicts["step." + conflict.id]).toHaveLength(2);
  await release();
  await expect(interrupted(dialog)).toBeVisible();
  expect(app.requests("resolve_step")).toEqual([]);
  expect(await call("get_task", { id })).toEqual(before);
  expect(await call("history", { id })).toEqual(history);
  const written = app.observeReply("resolve_step");
  await choice.press("Space");
  await written;
  expect(app.requests("resolve_step")).toEqual([
    expect.objectContaining({
      ...item,
      expected_version: before.version,
      candidate: null,
    }),
  ]);
  await app.restart();
  expect((await call("get_task", { id })).conflicts).toEqual({});
});

for (const change of ["改名再改回", "需重新核对"]) {
  test("冲突决定按下后" + change + "，松开不能算作核对", async ({ app }) => {
    const { page, call } = app;
    const { id, dialog, list } = await openDetail(app);
    const choice = button(dialog, "保留此版本");
    const release = await hold(page, choice, true);
    if (change === "改名再改回") {
      for (const name of ["过渡名称", list.name]) {
        await call("rename_list", { id: list.id, name });
        await app.notify();
        await expect(button(dialog, "所属清单")).toHaveText(name);
      }
    } else {
      await call("update_task", { id, title: "新标题" });
      await app.notify();
      await expect(choice).toBeDisabled();
      await expect(button(dialog, "确认当前任务")).toBeVisible();
    }
    const history = await call("history", { id });
    await release();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(app.requests("resolve_step")).toEqual([]);
    await expect(interrupted(dialog)).toBeVisible();
    if (change === "需重新核对") await button(dialog, "确认当前任务").click();
    await expect(choice).toBeEnabled();
    expect(app.requests("resolve_step")).toEqual([]);
    expect(await call("history", { id })).toEqual(history);
    const write = app.observeReply("resolve_step");
    await choice.click();
    await write;
    expect(app.requests("resolve_step")).toHaveLength(1);
    expect((await call("get_task", { id })).conflicts).toEqual({});
  });
}

test("拖动开始后清单改名不能重排，再拖动可保存", async ({ app }) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "清单 A" });
  const items = [];
  for (const title of ["一", "二"])
    items.push(
      (await call("save_task", { task: { title, list_id: list.id } })).id,
    );
  await page.reload();
  await jump(page, "list/" + list.id);
  await page.getByLabel("排序方式").selectOption("manual");
  const rows = page.locator(".tasks[aria-busy=false] .task-row");
  const drag = rows.first().locator("[draggable=true]");
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await drag.dispatchEvent("pointerdown", { isPrimary: true, button: 0 });
  await drag.dispatchEvent("dragstart", { dataTransfer });
  expect(
    await dataTransfer.evaluate((data) =>
      data.getData("application/x-listcove-task"),
    ),
  ).toBe(items[0]);
  await call("rename_list", { id: list.id, name: "清单 B" });
  await app.notify();
  await expect(page.locator("h1")).toHaveText("清单 B");
  await rows.last().dispatchEvent("drop", { dataTransfer });
  await dataTransfer.dispose();
  expect(app.requests("reorder")).toEqual([]);
  await expect(interrupted(page)).toBeVisible();
  const done = app.observeReply("reorder");
  await drag.dragTo(rows.last());
  await done;
  expect(app.requests("reorder")).toHaveLength(1);
  await app.restart();
  expect(
    (await call("workspace_meta")).views.find((v) => v.id === list.id).order,
  ).toEqual(items.reverse());
});

test("回收站恢复后再合并独立恢复和重删，重启仍可核对冲突并单独解决", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "再合并" } });
  const read = () => call("get_task", { id });
  const history = async () => (await call("history", { id })).events;
  const offline = (...ops) =>
    call(
      "test_prepare_peer",
      ops.map((op) => ({ op, input: { id } })),
    );
  await offline("delete_task");
  // The original restore wins the native register but delete takes priority
  // in the UI. A restore here must create a decision of its own.
  for (let i = 0; i < 4; i++)
    await call("update_task", { id, notes: "原备注" + i });
  await call("delete_task", { id });
  await call("restore_task", { id });
  await call("test_merge_peer");
  const start = await read();
  expect(start.conflicts.deleted).toEqual([true, false]);
  expect(start.deleted).toBe(true);
  await offline("restore_task", "delete_task");
  await page.reload();
  await jump(page, "trash");
  const restore = button(page, "恢复任务");
  const row = page.locator(".tasks[aria-busy=false] .task-content");
  await expect(row).toContainText("有冲突待处理");
  const saved = app.observeReply("restore_task");
  await restore.press("Space");
  await saved;
  await expect(page.locator(".tasks .empty")).toBeVisible();
  const after = await read();
  expect(after.deleted).toBe(false);
  expect(after.conflicts.deleted).toBeUndefined();
  expect(app.requests("restore_task")).toMatchObject([
    { id, expected_version: start.version },
  ]);
  await call("test_merge_peer");
  const merged = await read();
  await call("test_merge_peer");
  await app.restart();
  expect(await read()).toEqual(merged);
  expect(merged.deleted).toBe(true);
  expect(merged.conflicts.deleted?.slice().sort()).toEqual([false, true]);
  await expect(row).toHaveAttribute("id", "task-entry-" + id);
  await expect(row).toContainText("有冲突待处理");
  const before = await history();
  expect(before.filter((e) => e.op === "restore_task")).toHaveLength(3);
  const decision = app.observeReply("restore_task");
  await restore.click();
  await decision;
  await expect(page.locator(".tasks .empty")).toBeVisible();
  await jump(page, "all");
  await expect(row).toHaveAttribute("id", "task-entry-" + id);
  await expect(row).not.toContainText("有冲突待处理");
  await row.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("备注")).toHaveValue("原备注3");
  await dialog.getByLabel("备注").fill("解决后继续编辑");
  const committed = app.observeReply("save_task");
  await button(dialog, "保存").click();
  await committed;
  expect(app.requests("restore_task")).toHaveLength(2);
  await app.restart();
  expect(await read()).toMatchObject({
    notes: "解决后继续编辑",
    deleted: false,
  });
  expect((await read()).conflicts.deleted).toBeUndefined();
  const final = await history();
  expect(final).toHaveLength(before.length + 2);
  expect(final).toEqual(expect.arrayContaining(before));
  expect(final.filter((e) => e.op === "restore_task")).toHaveLength(4);
});
