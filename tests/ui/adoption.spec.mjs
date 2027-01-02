import path from "node:path";
import { access } from "node:fs/promises";
import {
  test as base,
  expect,
  jump,
  quick,
  newTask,
  pasteInvitation,
  startHost,
} from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const test = base.extend({
  peer: async ({ app }, use) => {
    const host = startHost(path.join(app.directory, "source"));
    try {
      const { id } = await host.command("save_task", {
        task: { title: "来源任务" },
      });
      const { workspace_id } = await host.command("workspace_meta");
      await use({ call: host.command, id, workspace_id });
    } finally {
      await host.stop();
    }
  },
});

// Two isolated Rust hosts with the actual LAN protocol on loopback. Only
// the workspace-changed delivery to the observing page is test-controlled.
async function invite(app, peer, viaUI = false) {
  for (const call of [peer.call, app.call])
    await call("sync_auto", { enabled: false });
  const { invitation } = await peer.call("sync_invite");
  const args = {
    invitation,
    expected_workspace_id: (await app.call("workspace_meta")).workspace_id,
  };
  if (viaUI) {
    await jump(app.page, "devices");
    await pasteInvitation(app.page, invitation);
    await expect(
      app.page.getByText(/快速新增草稿仅供核对和复制/),
    ).toBeVisible();
    await button(app.page, "请求加入").click();
    await expect(button(app.page, "完成配对")).toBeEnabled();
  } else {
    expect((await app.call("sync_join", args)).status).toBe("pending");
  }
  const { pending } = await peer.call("sync_status");
  expect(pending).toHaveLength(1);
  await peer.call("sync_confirm", pending[0]);
  return args;
}

async function adopt(app, peer, mode) {
  if (mode === "join") {
    const args = await invite(app, peer);
    expect((await app.call("sync_join", args)).status).toBe("paired");
  } else {
    const file = { path: path.join(app.directory, "source.lcb") };
    await peer.call("backup", file);
    await app.call("restore_backup", file);
  }
  expect((await app.call("workspace_meta")).workspace_id).toBe(
    peer.workspace_id,
  );
}

async function notified(app, peer) {
  const read = app.observeReply("workspace_meta");
  await app.notify();
  expect((await read).workspace_id).toBe(peer.workspace_id);
}

async function effects(app, peer) {
  const { revision, workspace_id } = await app.call("workspace_meta");
  expect(workspace_id).toBe(peer.workspace_id);
  return {
    revision,
    tasks: (await app.call("snapshot")).tasks.map((t) => t.id),
    history: await app.call("history", { id: peer.id }),
    clients: (await app.call("ai_state")).clients.map((c) => c.id),
    enabled: (await app.call("reminder_state")).enabled,
  };
}

test("通过设备页加入后快速草稿只读，明确放弃后新建可同步", async ({
  app,
  peer,
}) => {
  const { page, call } = app;
  const form = quick(page),
    title = form.getByLabel("添加待办");
  await title.fill("留在原库");
  await form.getByRole("button", { name: "更多", exact: true }).click();
  await form.locator("textarea").fill("复制这段");
  await invite(app, peer, true);
  await button(page, "完成配对").click();
  await expect(page.getByText("已配对", { exact: true })).toBeVisible();
  await jump(page, "all");
  await expect(page.locator(".task-content")).toHaveText(/来源任务/);
  await expect(title).toHaveValue("留在原库");
  await expect(title).not.toBeEditable();
  const notes = form.locator("textarea");
  await expect(notes).toHaveValue("复制这段");
  await expect(notes).not.toBeEditable();
  await expect(notes).toBeEnabled();
  await title.press("Enter");
  expect(app.requests("save_task")).toHaveLength(0);
  await button(form, "放弃旧草稿并新建").click();
  await newTask(page, "加入后的任务");
  expect(
    app.requests("save_task").map((input) => input.expected_workspace_id),
  ).toEqual([peer.workspace_id]);
  await call("sync_now");
  await app.restart();
  for (const read of [call, peer.call])
    expect((await read("snapshot")).tasks.map((t) => t.title).sort()).toEqual(
      ["来源任务", "加入后的任务"].sort(),
    );
});

test("已有本机任务时配对不能覆盖，原工作区的快速草稿仍可保存", async ({
  app,
  peer,
}) => {
  const { page, call } = app;
  await newTask(page, "原有任务");
  const title = quick(page).getByLabel("添加待办");
  await title.fill("第二条");
  const before = await call("workspace_meta");
  const args = await invite(app, peer);
  await expect(call("sync_join", args)).rejects.toThrow(
    "restore_requires_fresh_workspace",
  );
  expect(await call("workspace_meta")).toEqual(before);
  expect((await call("sync_status")).peers).toHaveLength(0);
  await expect(title).toBeEditable();
  await expect(title).toHaveValue("第二条");
  await title.press("Enter");
  await expect(page.locator(".task-content")).toHaveCount(2);
  await app.restart();
  expect((await call("snapshot")).tasks.map((t) => t.title).sort()).toEqual(
    ["原有任务", "第二条"].sort(),
  );
});

test(
  "原工作区合并无关任务后，已发出的快速新增仍可写入一次",
  { tag: "@required-workspace-allow" },
  async ({ app, peer }) => {
    const { page, call } = app;
    await adopt(app, peer, "join");
    await notified(app, peer);
    await expect(page.locator(".task-content")).toContainText("来源任务");
    const title = quick(page).getByLabel("添加待办");
    await title.fill("合并期间");
    const save = app.holdNextRequest("save_task");
    try {
      await title.press("Enter");
      expect((await save.received).expected_workspace_id).toBe(
        peer.workspace_id,
      );
      await peer.call("save_task", { task: { title: "另一项" } });
      await call("sync_now");
      await notified(app, peer);
      await expect(page.locator(".task-content")).toHaveCount(2);
    } finally {
      save.release();
    }
    await save.delivered;
    await expect(page.locator(".task-content")).toHaveCount(3);
    expect(app.requests("save_task")).toHaveLength(1);
    await app.restart();
    expect((await call("snapshot")).tasks.map((t) => t.title).sort()).toEqual(
      ["来源任务", "合并期间", "另一项"].sort(),
    );
  },
);

for (const mode of ["join", "restore"]) {
  test(
    mode + " 切换工作区与日历在途保存交错，旧输入只读，原命令无副作用",
    mode === "join" ? { tag: "@required-workspace-reject" } : {},
    async ({ app, peer }) => {
      const { page, call } = app;
      const original = await call("workspace_meta");
      await jump(page, "calendar");
      const add = button(page, "添加任务");
      await add.click();
      const dialog = page.getByRole("dialog");
      const title = dialog.getByLabel("任务标题");
      await title.fill("旧日历草稿");
      const save = app.holdNextRequest("save_task");
      let before;
      try {
        await button(dialog, "保存").click();
        expect((await save.received).expected_workspace_id).toBe(
          original.workspace_id,
        );
        await adopt(app, peer, mode);
        before = await effects(app, peer);
        if (mode === "join") {
          await notified(app, peer);
          await expect(dialog.getByText(/上一工作区的草稿/)).toBeVisible();
        }
      } finally {
        save.release();
      }
      await expect(save.delivered).rejects.toThrow("workspace_changed");
      await expect(dialog.getByText(/上一工作区的草稿/)).toBeVisible();
      await expect(title).toHaveValue("旧日历草稿");
      await expect(title).toBeEnabled();
      await expect(title).not.toBeEditable();
      await title.press("Enter");
      expect(app.requests("save_task")).toHaveLength(1);
      expect(await effects(app, peer)).toEqual(before);
      await button(dialog, "放弃旧草稿并关闭").click();
      await add.click();
      await title.fill("新日历任务");
      await button(dialog, "保存").click();
      await expect(dialog).toHaveCount(0);
      await app.restart();
      expect((await call("snapshot")).tasks.map((t) => t.title).sort()).toEqual(
        ["来源任务", "新日历任务"].sort(),
      );
    },
  );
}

test("配对完成后延迟的客户端签发与备份都不能作用于新库", async ({
  app,
  peer,
}) => {
  const { page } = app;
  const files = await app.openWindow();
  await jump(files, "data");
  await jump(page, "ai");
  await page.getByLabel("客户端名称").fill("旧客户端");
  app.files.save = path.join(app.directory, "old.lcb");
  const create = app.holdNextRequest("ai_create");
  const backup = app.holdNextRequest("backup", () => true, files);
  let before;
  try {
    await button(page, "添加只读客户端").click();
    await create.received;
    await button(files, "创建备份…").click();
    await backup.received;
    await adopt(app, peer, "join");
    before = await effects(app, peer);
    await notified(app, peer);
  } finally {
    create.release();
    backup.release();
  }
  for (const pending of [create, backup]) {
    // Never include a credential in a failure message.
    expect(
      await pending.delivered.then(
        () => false,
        (e) => e.message === "workspace_changed",
      ),
    ).toBe(true);
  }
  await expect(access(app.files.save)).rejects.toMatchObject({
    code: "ENOENT",
  });
  await app.restart();
  expect(await effects(app, peer)).toEqual(before);
});

test("工作区切换后，旧提醒状态迟到也不能重新显示已启用", async ({
  app,
  peer,
}) => {
  const { call, page } = app;
  await call("test_enable_local_reminders");
  const old = app.holdNextReply("reminder_state");
  try {
    await jump(page, "settings");
    expect((await old.received).enabled).toBe(true);
    await adopt(app, peer, "join");
    await notified(app, peer);
  } finally {
    old.release();
  }
  await old.delivered;
  expect((await call("reminder_state")).enabled).toBe(false);
  const toggle = page.getByRole("checkbox", { name: "启用此设备提醒" });
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
});

test("恢复后才送达的启用提醒请求被拒绝，新工作区可重新启用", async ({
  app,
  peer,
}) => {
  const { call, page } = app;
  const { workspace_id } = await call("workspace_meta");
  await jump(page, "settings");
  const toggle = page.getByRole("checkbox", { name: "启用此设备提醒" });
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  const request = app.holdNextRequest("reminder_set");
  let before;
  try {
    await toggle.click();
    expect((await request.received).expected_workspace_id).toBe(workspace_id);
    await adopt(app, peer, "restore");
    before = await effects(app, peer);
  } finally {
    request.release();
  }
  await expect(request.delivered).rejects.toThrow("workspace_changed");
  await expect
    .poll(() => app.requests("reminder_state").at(-1)?.expected_workspace_id)
    .toBe(peer.workspace_id);
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  expect(await effects(app, peer)).toEqual(before);
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(
    app.requests("reminder_set").map((input) => input.expected_workspace_id),
  ).toEqual([workspace_id, peer.workspace_id]);
  await app.restart();
  expect((await call("reminder_state")).enabled).toBe(true);
});

test("只切换工作区的提醒设置，不打断本机时区搜索", async ({ app, peer }) => {
  const { page, call } = app;
  await call("test_enable_local_reminders");
  await jump(page, "settings");
  const toggle = page.getByRole("checkbox", { name: "启用此设备提醒" });
  await expect(toggle).toBeChecked();
  const picker = button(page, "显示时区");
  await picker.click();
  const search = page.getByRole("textbox", { name: "搜索选项" });
  await search.fill("UTC");
  await adopt(app, peer, "restore");
  await notified(app, peer);
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("UTC");
  await page.getByRole("radio", { name: "UTC", exact: true }).click();
  await expect(picker).toHaveText("UTC");
});

for (const [label, wasEnabled, lost] of [
  ["正常启用", false, false],
  ["启用后回执丢失", false, true],
  ["关闭后回执丢失", true, true],
]) {
  test(
    label + "，提醒状态核对失败后只能刷新，不得再用旧开关",
    async ({ app }) => {
      const { page, call } = app;
      if (wasEnabled) await call("test_enable_local_reminders");
      await jump(page, "settings");
      const toggle = page.getByRole("checkbox", { name: "启用此设备提醒" });
      await expect(toggle).toBeVisible();
      await expect(toggle).toBeChecked({ checked: wasEnabled });
      const receipt = lost
        ? app.dropNextReply("reminder_set")
        : app.observeReply("reminder_set");
      app.failNextRead("reminder_state");
      await toggle.click();
      expect((await receipt).enabled).toBe(!wasEnabled);
      await expect(
        page.getByRole("alert").filter({ hasText: "reminder_state" }),
      ).toBeVisible();
      expect((await call("reminder_state")).enabled).toBe(!wasEnabled);
      expect(await toggle.count()).toBe(0);
      await expect(button(page, "测试通知")).toBeDisabled();
      const reads = app.requests("reminder_state").length;
      await button(page, "刷新提醒状态").click();
      await expect(toggle).toBeVisible();
      await expect(toggle).toBeChecked({ checked: !wasEnabled });
      await expect(page.getByRole("alert")).toHaveCount(0);
      expect(app.requests("reminder_state")).toHaveLength(reads + 1);
      expect(app.requests("reminder_set")).toHaveLength(1);
      await app.restart();
      expect((await call("reminder_state")).enabled).toBe(!wasEnabled);
    },
  );
}
