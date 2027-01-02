import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { test as base, expect, jump, startHost } from "./fixture.mjs";

const title = "同名安排";
const button = (root, name) => root.getByRole("button", { name, exact: true });
const entry = (page, id) => page.locator("#task-entry-" + id);
const ready = (page) => page.locator(".tasks[aria-busy=false] .task-content");
const directory = (page) =>
  page.getByTitle("个人清单", { exact: true }).first();
const test = base.extend({
  source: async ({ app }, use) => {
    const { command, stop } = startHost(join(app.directory, "source"));
    try {
      const rows = [];
      for (const name of ["工作清单", "个人清单"]) {
        const list = await command("create_list", { name });
        const { id } = await command("save_task", {
          task: { title, list_id: list.id, planned_date: "2026-11-30" },
        });
        rows.push({ id, list });
      }
      const backup = { path: join(app.directory, "tasks.lcb") };
      await command("backup", backup);
      await use({ rows, command, backup });
    } finally {
      await stop();
    }
  },
});

async function verifyRows(app, rows, completed = -1) {
  for (const [index, { id, list }] of rows.entries()) {
    expect(await app.call("get_task", { id })).toMatchObject({
      title,
      list_id: list.id,
      state: index === completed ? "completed" : "open",
    });
    const { events } = await app.call("history", { id });
    expect(events.filter((e) => e.op === "set_task_completed")).toHaveLength(
      index === completed ? 1 : 0,
    );
  }
}

async function useVerifiedRows(app, source) {
  const { page } = app;
  await expect(directory(page)).toBeVisible();
  await page.getByLabel("搜索任务").fill(title);
  await expect(ready(page)).toHaveCount(2);
  for (const { id, list } of source.rows)
    await expect(entry(page, id)).toContainText(list.name);
  await verifyRows(app, source.rows);
  const { id } = source.rows[1];
  const saved = app.observeReply("set_task_completed");
  await entry(page, id).locator("..").locator(".toggle-complete").click();
  await saved;
  expect(app.requests("set_task_completed")).toMatchObject([
    { id, completed: true },
  ]);
  await app.restart();
  await expect(ready(page)).toHaveCount(2);
  await verifyRows(app, source.rows, 1);
}

// Settle the actual old query before looking at the page. An absent row
// during the debounce, an empty result or a permanently inert list is not
// evidence of a safe recovery.
async function checkBlocked(app, source, pending) {
  const { page } = app;
  pending.release();
  const result = await pending.delivered.then(
    () => "accepted",
    (e) =>
      e.message.includes("workspace_changed")
        ? "wrong workspace"
        : "unexpected error",
  );
  await expect(ready(page).or(page.getByRole("alert")).first()).toBeVisible();
  const displayed = await ready(page).allTextContents();
  const unsafe = ready(page).filter({ hasText: "未归属清单" });
  if (await unsafe.count()) {
    const sent = app.observeReply("set_task_completed");
    await unsafe.first().locator("..").locator(".toggle-complete").click();
    await sent;
  }
  expect({
    result,
    displayed,
    writes: app.requests("set_task_completed").length,
    states: await Promise.all(
      source.rows.map(
        async ({ id }) => (await app.call("get_task", { id })).state,
      ),
    ),
  }).toEqual({
    result: "wrong workspace",
    displayed: [],
    writes: 0,
    states: ["open", "open"],
  });
  await verifyRows(app, source.rows);
}

async function search(app) {
  const pending = app.holdNextRequest(
    "search_tasks",
    (input) => input.text === title,
  );
  await app.page.getByLabel("搜索任务").fill(title);
  await pending.received;
  return pending;
}

for (const failure of [false, true]) {
  test(
    "切库核对 · 单窗口恢复后搜索 · " + (failure ? "目录失败" : "目录就绪"),
    async ({ app, source }) => {
      const { page } = app;
      await jump(page, "data");
      app.files.open = source.backup.path;
      await button(page, "选择备份…").click();
      if (failure) app.failNextRead("workspace_meta");
      await button(page, "恢复到本机").click();
      await expect(page.getByText(/恢复完成。请重新/)).toBeVisible();
      if (failure)
        await expect(page.getByRole("alert")).toContainText(
          "模拟读取失败 workspace_meta",
        );
      else await expect(directory(page)).toBeVisible();
      await jump(page, "all");
      if (failure) {
        await button(page, "关闭错误").click();
        await checkBlocked(app, source, await search(app));
        await button(page.getByRole("alert"), "重试").click();
      }
      await useVerifiedRows(app, source);
    },
  );
}

for (const order of [
  "目录先到",
  "目录迟到",
  "目录失败后关闭提示",
  "旧回复最后到",
]) {
  test("切库核对 · 搜索和恢复交错 · " + order, async ({ app, source }) => {
    const { page } = app;
    await expect(page.locator(".tasks[aria-busy=false]")).toBeVisible();
    const late = order === "旧回复最后到";
    const failed = order === "目录失败后关闭提示";
    const held = late
      ? app.holdNextReply("search_tasks", (q) => q.text === title)
      : failed
        ? null
        : await search(app);
    if (late) {
      await page.getByLabel("搜索任务").fill(title);
      expect((await held.received).tasks).toEqual([]);
    }
    await app.call("restore_backup", source.backup);
    const meta = failed ? null : app.holdNextReply("workspace_meta");
    if (failed) app.failNextRead("workspace_meta");
    try {
      await app.notify();
      if (failed) {
        await expect(page.getByRole("alert")).toContainText(
          "模拟读取失败 workspace_meta",
        );
        await button(page, "关闭错误").click();
        await expect(page.getByRole("alert")).toHaveCount(0);
        await checkBlocked(app, source, await search(app));
        await button(page.getByRole("alert"), "重试").click();
      } else {
        await meta.received;
        if (order === "目录迟到") await checkBlocked(app, source, held);
        meta.release();
        await meta.delivered;
        await expect(directory(page)).toBeVisible();
        if (order !== "目录迟到") {
          await expect(ready(page)).toHaveCount(2);
          held.release();
          if (late) await held.delivered;
          else
            await held.delivered.catch((error) => {
              if (!error.message.includes("workspace_changed")) throw error;
            });
        }
      }
    } finally {
      held?.release();
      meta?.release();
    }
    await useVerifiedRows(app, source);
  });
}

for (const change of ["改名", "删除", "无关清单", "只变更分组"]) {
  test("行操作送达前所属清单变化 · " + change, async ({ app, source }) => {
    const { page } = app;
    await app.call("restore_backup", source.backup);
    await page.reload();
    await expect(ready(page)).toHaveCount(2);
    const [first, second] = source.rows;
    const { id } = first;
    const star = entry(page, id).locator("..").locator(".star");
    const pending = app.holdNextRequest("update_task");
    await star.click();
    await pending.received;
    const other = change === "无关清单";
    const group =
      change === "只变更分组"
        ? await app.call("create_group", { name: "分组" })
        : null;
    try {
      if (group)
        await app.call("rename_list", {
          id: first.list.id,
          group_id: group.id,
        });
      else if (change === "删除")
        await app.call("delete_list", { id: first.list.id });
      else
        await app.call("rename_list", {
          id: (other ? second : first).list.id,
          name: "新清单",
        });
    } finally {
      pending.release();
    }
    if (other || group) await pending.delivered;
    else {
      await expect(pending.delivered).rejects.toThrow("stale_version");
      expect((await app.call("get_task", { id })).priority).toBe("normal");
      if (change === "删除") await jump(page, "unassigned");
      await expect(entry(page, id)).toContainText(
        change === "删除" ? "未归属清单" : "新清单",
      );
      const accepted = app.observeReply("update_task");
      await star.click();
      await accepted;
    }
    expect(app.requests("update_task")).toHaveLength(other || group ? 1 : 2);
    await app.restart();
    if (group)
      expect(
        (await app.call("workspace_meta")).lists.find(
          (x) => x.id === first.list.id,
        ).group_id,
      ).toBe(group.id);
    expect((await app.call("get_task", { id })).priority).toBe("important");
    expect((await app.call("get_task", { id: second.id })).priority).toBe(
      "normal",
    );
    const { events } = await app.call("history", { id });
    expect(events.filter((e) => e.op === "update_task")).toHaveLength(1);
  });
}

test("配对加入期间日历与分类都要等新目录，重读后能打开并保存目标", async ({
  app,
  source,
}) => {
  const { page } = app;
  const task = source.rows[0];
  await page.clock.setFixedTime(new Date("2026-11-30T12:00:00Z"));
  await page.reload();
  await expect(page.locator(".eyeline")).toHaveText("2026年11月30日");
  for (const call of [source.command, app.call])
    await call("sync_auto", { enabled: false });
  const { invitation } = await source.command("sync_invite");
  const args = {
    invitation,
    expected_workspace_id: (await app.owner()).expected_workspace_id,
  };
  expect((await app.call("sync_join", args)).status).toBe("pending");
  const { pending } = await source.command("sync_status");
  expect(pending).toHaveLength(1);
  await source.command("sync_confirm", pending[0]);
  expect((await app.call("sync_join", args)).status).toBe("paired");
  // The join has committed, but the original directory is still in use.
  for (const route of ["calendar", "catalog"]) {
    const read = app.holdNextRequest("search_tasks");
    await jump(page, route);
    await read.received;
    read.release();
    await expect(read.delivered).rejects.toThrow("workspace_changed");
    await expect(page.getByRole("alert")).toContainText("工作区已更新");
    await expect(page.locator(".calendar-task")).toHaveCount(0);
    await expect(page.getByText("当天没有符合条件的任务")).toHaveCount(0);
  }
  await button(page.getByRole("alert"), "重试").click();
  await expect(directory(page)).toBeVisible();
  await button(page, "清单").click();
  await expect(
    page.locator(".category-list .line").filter({ hasText: "工作清单" }),
  ).toContainText("1 项任务");
  await jump(page, "calendar");
  await expect(page.locator(".calendar-task")).toHaveCount(2);
  await page.locator("#calendar-planned-2026-11-30-" + task.id).click();
  const dialog = page.getByRole("dialog");
  await expect(button(dialog, "所属清单")).toHaveText(task.list.name);
  await dialog.getByLabel("备注").fill("配对核对");
  const saved = app.observeReply("save_task");
  await button(dialog, "保存").click();
  await saved;
  expect(app.requests("save_task")).toHaveLength(1);
  await app.restart();
  expect((await app.call("get_task", { id: task.id })).notes).toBe("配对核对");
  expect((await app.call("get_task", { id: source.rows[1].id })).notes).toBe(
    "",
  );
});

for (const operation of [
  "search_tasks",
  "set_task_completed",
  "get_task",
  "save_task",
]) {
  test(
    "同一备份换写入者 · 旧窗口不能沿用 " + operation,
    async ({ app, source }) => {
      await app.call("restore_backup", source.backup);
      const owner = await app.owner();
      const old = await app.openWindow();
      const { id } = source.rows[0];
      await expect(ready(old)).toHaveCount(2);
      const row = entry(old, id);
      const dialog = old.getByRole("dialog");
      if (operation === "save_task") {
        await row.click();
        await dialog.getByLabel("备注").fill("只能留在原库");
      }
      const request = app.holdNextRequest(operation, () => true, old);
      if (operation === "search_tasks")
        await old.getByLabel("搜索任务").fill(title);
      if (operation === "get_task") await row.click();
      if (operation === "save_task") await button(dialog, "保存").click();
      if (operation === "set_task_completed")
        await row.locator("..").locator(".toggle-complete").click();
      const before = await app.call("workspace_meta");
      await request.received;
      try {
        await app.restart(true, { keepOtherWindows: true });
        await app.call("restore_backup", source.backup);
        const next = await app.call("workspace_meta");
        expect(next.revision).toBe(before.revision);
        expect(next.workspace_id).toBe(before.workspace_id);
        expect(next.writer_id).not.toBe(owner.expected_writer_id);
      } finally {
        request.release();
      }
      await expect(request.delivered).rejects.toThrow("workspace_changed");
      expect((await app.call("workspace_meta")).revision).toBe(before.revision);
      await verifyRows(app, source.rows);
      expect((await app.call("get_task", { id })).notes).toBe("");
      await app.notify();
      await useVerifiedRows(app, source);
    },
  );
}

test("本库新增清单并移入任务早于目录通知，查询必须重新取得归属", async ({
  app,
  source,
}) => {
  const { page } = app;
  await app.call("restore_backup", source.backup);
  await page.reload();
  await expect(ready(page)).toHaveCount(2);
  const list = await app.call("create_list", { name: "异步新增清单" });
  const { id } = source.rows[0];
  await app.call("update_task", { id, list_id: list.id });
  source.rows[0].list = list;
  const pending = await search(app);
  const meta = app.holdNextReply("workspace_meta");
  pending.release();
  const result = await pending.delivered;
  try {
    expect(result.tasks.find((t) => t.id === id).list_id).toBe(list.id);
    expect(result.directory_versions?.lists).toContainEqual([
      list.id,
      list.version,
    ]);
    await meta.received;
    await expect(ready(page)).toHaveCount(0);
    await expect(page.getByRole("alert")).toContainText("工作区已更新");
  } finally {
    meta.release();
  }
  await meta.delivered;
  await expect(entry(page, id)).toContainText(list.name);
  await useVerifiedRows(app, source);
});

// Same UUID, task IDs and heads. The renderer still belongs to the first
// installation even when these values happen to match after the restart.
for (const mode of ["backup", "file_import", "预览迟到", "选择备份后切库"]) {
  test("文件目标核对 · " + mode, async ({ app, source }) => {
    const { files, directory } = app;
    const restoring = mode === "选择备份后切库";
    if (!restoring) await app.call("restore_backup", source.backup);
    const before = await app.call("workspace_meta");
    files.open = restoring ? source.backup.path : join(directory, "input.json");
    files.save = join(directory, "output.lcb");
    if (!restoring)
      await app.call("file_export", {
        path: files.open,
        scope: "all",
        expected_revision: before.revision,
      });
    const old = await app.openWindow();
    await jump(old, "data");
    const preview = button(old, "选择并预览…");
    const apply = button(old, "导入为副本");
    const backup = button(old, "创建备份…");
    const restore = button(old, "恢复到本机");
    const late = mode === "预览迟到";
    if (restoring) {
      await button(old, "选择备份…").click();
      await expect(restore).toBeVisible();
    } else if (mode === "file_import") await preview.click();
    const held = late
      ? app.holdNextReply("file_preview", () => true, old)
      : restoring
        ? null
        : app.holdNextRequest(mode, () => true, old);
    if (held) {
      await (late ? preview : mode === "file_import" ? apply : backup).click();
      await held.received;
    }
    const refreshed = app.observeReply("workspace_meta", () => true, old);
    let next;
    try {
      await app.restart(true, { keepOtherWindows: true });
      if (!restoring) await app.call("restore_backup", source.backup);
      next = await app.call("workspace_meta");
      if (!restoring) {
        expect(next.revision).toBe(before.revision);
        expect(next.workspace_id).toBe(before.workspace_id);
      }
      expect(next.writer_id).not.toBe(before.writer_id);
      if (late || restoring) {
        await app.notify(old);
        expect(await refreshed).toEqual(next);
      }
    } finally {
      held?.release();
    }
    if (restoring) {
      expect(await restore.count()).toBe(0);
      expect(app.requests("restore_backup", old)).toHaveLength(0);
    } else if (late) {
      await held.delivered;
      expect(await apply.count()).toBe(0);
      expect(app.requests("file_import", old)).toHaveLength(0);
    } else {
      await expect(held.delivered).rejects.toThrow("workspace_changed");
      expect(await refreshed).toEqual(next);
      expect(app.requests(mode, old)).toHaveLength(1);
      await expect(old.getByRole("alert")).toContainText("工作区已切换");
      await expect(readFile(files.save)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    expect(await app.call("workspace_meta")).toEqual(next);
    if (restoring) {
      await button(old, "选择备份…").click();
      await restore.click();
      await expect(old.getByText(/恢复完成/)).toBeVisible();
    } else if (mode === "backup") {
      const saved = app.observeReply(mode, () => true, old);
      await backup.click();
      await saved;
      const peer = startHost(join(directory, "restored"));
      try {
        await peer.command("restore_backup", { path: files.save });
        expect((await peer.command("workspace_meta")).revision).toBe(
          next.revision,
        );
      } finally {
        await peer.stop();
      }
    } else {
      await preview.click();
      await apply.click();
      await expect(
        old.getByText("已导入 2 项任务。", { exact: true }),
      ).toBeVisible();
    }
    await app.restart();
    await verifyRows(app, source.rows);
    expect((await app.call("snapshot")).tasks).toHaveLength(
      restoring || mode === "backup" ? 2 : 4,
    );
  });
}

test("选择备份路径时恢复已被窗口看到，返回后不再发令，另选一次可恢复实际文件", async ({
  app,
  source,
}) => {
  const { files, page } = app;
  await jump(page, "data");
  const backup = button(page, "创建备份…");
  files.save = join(app.directory, "reviewed.lcb");
  files.beforeSave = async () => {
    await app.call("restore_backup", source.backup);
    await app.notify();
    await expect(directory(page)).toBeVisible();
  };
  await backup.click();
  await expect(backup).toBeEnabled();
  expect(app.requests("backup")).toHaveLength(0);
  await expect(readFile(files.save)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(page.getByRole("alert")).toContainText("工作区已切换");
  const accepted = app.observeReply("backup");
  await backup.click();
  await accepted;
  expect(app.requests("backup")).toHaveLength(1);
  await app.restart(true);
  await app.call("restore_backup", { path: files.save });
  await app.restart();
  await verifyRows(app, source.rows);
});

for (const [route, op, label] of [
  ["ai", "ai_create", "添加只读客户端"],
  ["settings", "reminder_set", "启用此设备提醒"],
  ["devices", "sync_auto", "自动同步"],
  ["devices", "sync_invite", "创建限时邀请"],
]) {
  test(
    "同快照换写入者 · 本机操作不可跨目录生效 · " + op,
    async ({ app, source }) => {
      const { call } = app;
      await call("restore_backup", source.backup);
      const initial = await call("workspace_meta");
      const old = await app.openWindow();
      try {
        const toggle = op === "reminder_set" || op === "sync_auto";
        const control = toggle
          ? old.getByRole("checkbox", { name: label, exact: true })
          : button(old, label);
        const activate = async () => {
          if (route === "ai") await old.getByLabel("客户端名称").fill("校对");
          await control.click();
        };
        const state = async () => {
          switch (op) {
            case "reminder_set":
              return (await call("reminder_state")).enabled;
            case "sync_auto":
              return (await call("sync_status")).auto_sync;
            case "sync_invite":
              return !!(await call("sync_status")).active_invitation;
            default:
              return (await call("ai_state")).clients.map((c) => c.name);
          }
        };
        const before = await state();
        await jump(old, route);
        await expect(control).toBeEnabled();
        const pending = app.holdNextRequest(op, () => true, old);
        await activate();
        await pending.received;
        let next;
        try {
          await app.restart(true, { keepOtherWindows: true });
          await call("restore_backup", source.backup);
          next = await call("workspace_meta");
          expect(next.workspace_id).toBe(initial.workspace_id);
          expect(next.revision).toBe(initial.revision);
          expect(next.writer_id).not.toBe(initial.writer_id);
          expect(await state()).toEqual(before);
        } finally {
          pending.release();
        }
        const rejected = await pending.delivered.then(
          () => false,
          (e) => e.message === "workspace_changed",
        );
        expect({ rejected, state: await state() }).toEqual({
          rejected: true,
          state: before,
        });
        expect(app.requests(op, old)).toHaveLength(1);
        const read =
          route === "ai"
            ? "ai_state"
            : route === "settings"
              ? "reminder_state"
              : "sync_status";
        await expect
          .poll(() => app.requests(read, old).at(-1)?.expected_writer_id)
          .toBe(next.writer_id);
        await expect(control).toBeEnabled();
        const applied = app.observeReply(op, () => true, old);
        await activate();
        await applied;
        expect(app.requests(op, old)).toHaveLength(2);
        const after = route === "ai" ? ["校对"] : !before;
        expect(await state()).toEqual(after);
        if (op === "sync_invite") {
          await expect
            .poll(() => old.locator("textarea[readonly]").count())
            .toBe(1);
          const invitation = await old.evaluate(
            () => document.querySelector("textarea[readonly]")?.value,
          );
          expect(!!invitation).toBe(true);
          expect(
            (
              await source.command("sync_join", {
                invitation,
                expected_workspace_id: next.workspace_id,
              })
            ).status,
          ).toBe("pending");
        } else {
          await old.close();
          await app.restart();
          expect(await state()).toEqual(after);
        }
      } finally {
        if (!old.isClosed()) await old.close();
      }
    },
  );
}

for (const late of ["旧成功", "旧拒绝"]) {
  test("备份等待只绑定原写入者 · " + late, async ({ app, source }) => {
    const { call, files, directory } = app;
    await call("restore_backup", source.backup);
    const previous = await app.owner();
    const old = await app.openWindow();
    await jump(old, "data");
    const create = button(old, "创建备份…");
    const earlier = join(directory, "original.lcb");
    const current = join(directory, "current.lcb");
    files.save = earlier;
    const held =
      late === "旧成功"
        ? app.holdNextReply("backup", () => true, old)
        : app.holdNextRequest("backup", () => true, old);
    try {
      await create.click();
      await held.received;
      await expect(create).toBeDisabled();
      await app.restart(true, { keepOtherWindows: true });
      await call("restore_backup", source.backup);
      const now = await app.owner();
      expect(now.expected_workspace_id).toBe(previous.expected_workspace_id);
      expect(now.expected_writer_id).not.toBe(previous.expected_writer_id);
      await call("create_list", { name: "后到目录" });
      await app.notify(old);
      await expect(
        old.getByTitle("后到目录", { exact: true }).first(),
      ).toBeVisible();
      expect(await create.isEnabled()).toBe(true);
      files.save = current;
      const saved = app.observeReply("backup", () => true, old);
      await create.click();
      await saved;
      await expect(
        old
          .getByRole("status")
          .filter({ hasText: "已保存完整备份" })
          .locator("bdi"),
      ).toHaveText(current);
    } finally {
      held.release();
    }
    if (late === "旧成功") {
      await held.delivered;
      expect(await readFile(earlier)).toEqual(
        await readFile(source.backup.path),
      );
    } else {
      await expect(held.delivered).rejects.toThrow("workspace_changed");
      await expect(readFile(earlier)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(
      old
        .getByRole("status")
        .filter({ hasText: "已保存完整备份" })
        .locator("bdi"),
    ).toHaveText(current);
    await expect(create).toBeEnabled();
    expect(app.requests("backup", old).map((x) => x.path)).toEqual([
      earlier,
      current,
    ]);
    const copy = startHost(join(directory, "recheck"));
    try {
      await copy.command("restore_backup", { path: current });
      expect((await copy.command("workspace_meta")).revision).toBe(
        (await call("workspace_meta")).revision,
      );
    } finally {
      await copy.stop();
    }
  });
}
