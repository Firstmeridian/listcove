import path from "node:path";
import {
  test as base,
  expect,
  jump,
  newTask,
  pasteInvitation,
  startHost,
} from "./fixture.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const automatic = (page) => page.getByRole("checkbox", { name: "自动同步" });
const titles = async (call) =>
  (await call("snapshot")).tasks.map((task) => task.title).sort();

const test = base.extend({
  peer: async ({ app }, use) => {
    const host = startHost(path.join(app.directory, "source"));
    try {
      for (const call of [app.call, host.command])
        await call("sync_auto", { enabled: false });
      await host.command("save_task", { task: { title: "已备份" } });
      const file = path.join(app.directory, "source.lcb");
      await host.command("backup", { path: file });
      await host.command("save_task", { task: { title: "仅源端" } });
      await use({ call: host.command, file });
    } finally {
      await host.stop();
    }
  },
});

async function confirm(app, peer) {
  const { page } = app;
  const { invitation } = await peer.call("sync_invite");
  await jump(page, "devices");
  await pasteInvitation(page, invitation);
  await button(page, "请求加入").click();
  await expect(button(page, "完成配对")).toBeEnabled();
  const { pending } = await peer.call("sync_status");
  expect(pending).toHaveLength(1);
  await peer.call("sync_confirm", pending[0]);
  return invitation;
}

async function restore(app, page, file) {
  await jump(page, "data");
  app.files.open = file;
  await button(page, "选择备份…").click();
  await button(page, "恢复到本机").click();
  await expect(page.getByText(/恢复完成/)).toBeVisible();
}

test("恢复同源备份后拒绝晚到的完成配对，重启后仅主动重新配对才能传播数据", async ({
  app,
  peer,
}) => {
  const { page, call } = app;
  const origin = (await call("workspace_meta")).workspace_id;
  const invitation = await confirm(app, peer);
  const held = app.holdNextRequest("sync_join");
  try {
    await button(page, "完成配对").click();
    await held.received;
    await restore(app, page, peer.file);
    await jump(page, "all");
    await expect(page.locator(".task-content")).toHaveText(/已备份/);
    await newTask(page, "恢复后新建");
    await jump(page, "devices");
    await expect(automatic(page)).not.toBeChecked();
    await automatic(page).click();
    await expect(automatic(page)).toBeChecked();
    await expect(automatic(page)).toBeEnabled();
    expect((await call("sync_status")).auto_sync).toBe(true);
  } finally {
    held.release();
  }
  await expect(held.delivered).rejects.toThrow("workspace_changed");
  expect((await held.received).expected_workspace_id).toBe(origin);
  // Exercise both real directions, including the inviter that already
  // confirmed this device. Don't infer isolation just from a quiet timer.
  await expect(call("sync_now")).rejects.toThrow("no paired device");
  await expect(peer.call("sync_now")).rejects.toThrow();
  await app.restart();
  const restored = (await call("workspace_meta")).workspace_id;
  expect(restored).not.toBe(origin);
  expect((await call("sync_status")).peers).toEqual([]);
  expect(await titles(call)).toEqual(["已备份", "恢复后新建"].sort());
  expect(await titles(peer.call)).toEqual(["已备份", "仅源端"].sort());
  await jump(page, "devices");
  await expect(automatic(page)).toBeChecked();
  await automatic(page).press("Space");
  await expect(automatic(page)).not.toBeChecked();
  await expect(automatic(page)).toBeEnabled();
  await pasteInvitation(page, invitation);
  const retry = app.holdNextRequest("sync_join");
  try {
    await button(page, "请求加入").click();
    expect((await retry.received).expected_workspace_id).toBe(restored);
    await call("save_task", { task: { title: "同库无关编辑" } });
  } finally {
    retry.release();
  }
  expect((await retry.delivered).status).toBe("paired");
  await expect(page.getByText("已配对", { exact: true })).toBeVisible();
  await call("sync_now");
  for (const read of [call, peer.call])
    expect(await titles(read)).toEqual(
      ["已备份", "仅源端", "恢复后新建", "同库无关编辑"].sort(),
    );
});

test("另一窗口恢复后旧邀请、确认和在途自动同步开关均失效", async ({
  app,
  peer,
}) => {
  const { page, call } = app;
  const second = await app.openWindow();
  await confirm(app, peer);
  const held = app.holdNextRequest("sync_auto");
  try {
    await automatic(page).click();
    await held.received;
    await restore(app, second, peer.file);
    await app.notify();
    await expect(button(page, "请求加入")).toBeDisabled();
    expect(
      (await page.getByLabel("在新设备粘贴邀请").inputValue()).length,
    ).toBe(0);
    await expect(automatic(page)).toBeEnabled();
  } finally {
    held.release();
  }
  await expect(held.delivered).rejects.toThrow("workspace_changed");
  expect((await call("sync_status")).auto_sync).toBe(false);
  await expect(automatic(page)).not.toBeChecked();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await second.close();
});

for (const enabled of [true, false])
  test(
    (enabled ? "开启" : "关闭") +
      "自动同步后旧轮询不能覆盖新值，按实际传输和重启核对",
    async ({ app, peer }) => {
      const { call, page } = app;
      await page.clock.install();
      await confirm(app, peer);
      await button(page, "完成配对").click();
      await expect(page.getByText("已配对", { exact: true })).toBeVisible();
      const toggle = automatic(page);
      if (!enabled) {
        await page.getByText("自动同步", { exact: true }).click();
        await expect(toggle).toBeChecked();
        await expect(toggle).toBeEnabled();
      }
      await expect(toggle).toBeChecked({ checked: !enabled });
      const old = app.holdNextReply("sync_status");
      try {
        await page.clock.fastForward(5100);
        expect((await old.received).auto_sync).toBe(!enabled);
        if (enabled)
          await peer.call("save_task", { task: { title: "新任务" } });
        await toggle.click();
        await expect(toggle).toBeEnabled();
        await expect(toggle).toBeChecked({ checked: enabled });
      } finally {
        old.release();
      }
      await old.delivered;
      // Assert immediately. Waiting here could let the next five-second
      // poll repair a stale rollback and make the old behavior pass.
      expect(await toggle.isChecked()).toBe(enabled);
      expect((await call("sync_status")).auto_sync).toBe(enabled);
      if (!enabled) {
        // Disabling local initiation still permits an authenticated peer
        // to initiate a transfer, and manual sync remains available.
        await peer.call("save_task", { task: { title: "新任务" } });
        await peer.call("sync_now");
      }
      await expect.poll(() => titles(call)).toContain("新任务");
      await app.restart();
      expect((await call("sync_status")).auto_sync).toBe(enabled);
      expect(await titles(call)).toContain("新任务");
    },
  );

for (const [mode, enabled] of [
  ["写入成功", true],
  ["回执丢失", true],
  ["未送达", false],
])
  test(
    mode + "且自动同步状态核对失败，旧读不能恢复开关，重试仅重读",
    async ({ app }) => {
      const { call, page } = app;
      await page.clock.install();
      await call("sync_auto", { enabled: false });
      await jump(page, "devices");
      const toggle = automatic(page);
      await expect(toggle).toBeEnabled();
      const old = app.holdNextReply("sync_status");
      try {
        await page.clock.fastForward(5100);
        expect((await old.received).auto_sync).toBe(false);
        if (mode === "回执丢失") app.dropNextReply("sync_auto");
        if (mode === "未送达") app.failNextRead("sync_auto");
        app.failNextRead("sync_status");
        await toggle.click();
        await expect(page.getByText(/尚未核对同步状态/)).toBeVisible();
      } finally {
        old.release();
      }
      await old.delivered;
      expect((await call("sync_status")).auto_sync).toBe(enabled);
      await expect(toggle).toHaveCount(0);
      await expect(button(page, "立即同步")).toBeDisabled();
      await button(page, "重试").click();
      await expect(toggle).toBeEnabled();
      await expect(toggle).toBeChecked({ checked: enabled });
      expect(app.requests("sync_auto")).toHaveLength(1);
      await expect(page.getByText(/尚未核对同步状态/)).toHaveCount(0);
      if (enabled) await expect(page.getByRole("alert")).toHaveCount(0);
      else await expect(page.getByRole("alert")).toContainText("sync_auto");
      await app.restart();
      expect((await call("sync_status")).auto_sync).toBe(enabled);
    },
  );

test("同库重新配对又移除后，早先的完成请求不能恢复信任", async ({
  app,
  peer,
}) => {
  const { page, call } = app;
  await restore(app, page, peer.file);
  const invitation = await confirm(app, peer);
  const held = app.holdNextRequest("sync_join");
  try {
    await button(page, "完成配对").click();
    await held.received;
    await jump(page, "all");
    await jump(page, "devices");
    await pasteInvitation(page, invitation);
    await button(page, "请求加入").click();
    await expect(page.getByText("已配对", { exact: true })).toBeVisible();
    await button(page, "移除").click();
    await button(page, "确认移除此直连设备").click();
    await expect(page.getByText("尚无配对设备")).toBeVisible();
    await call("save_task", { task: { title: "移除后新建" } });
  } finally {
    held.release();
  }
  await expect(held.delivered).rejects.toThrow("stale_pairing");
  await expect(peer.call("sync_now")).rejects.toThrow();
  await app.restart();
  expect((await call("sync_status")).peers).toEqual([]);
  expect(await titles(call)).toContain("移除后新建");
  expect(await titles(peer.call)).not.toContain("移除后新建");
});

for (const changed of [true, false])
  test(
    changed
      ? "开关回到原值，旧的自动同步请求不得覆盖后续关闭"
      : "页面重开后，无关编辑不妨碍待送达的自动同步生效",
    async ({ app, peer }) => {
      const { page, call } = app;
      await page.clock.install();
      await confirm(app, peer);
      await button(page, "完成配对").click();
      await expect(page.getByText("已配对", { exact: true })).toBeVisible();
      const toggle = automatic(page);
      const held = app.holdNextRequest("sync_auto");
      try {
        await toggle.click();
        await held.received;
        await jump(page, "all");
        await jump(page, "devices");
        await expect(toggle).toBeEnabled();
        await expect(toggle).not.toBeChecked();
        if (changed) {
          await peer.call("save_task", { task: { title: "首轮传输" } });
          for (const enabled of [true, false]) {
            await toggle.click();
            await expect(toggle).toBeChecked({ checked: enabled });
            await expect(toggle).toBeEnabled();
            if (enabled) {
              await expect.poll(() => titles(call)).toContain("首轮传输");
              await expect
                .poll(async () => (await call("sync_status")).peers[0].state)
                .toBe("synced");
            }
          }
        }
        await call("save_task", { task: { title: "后续任务" } });
        expect((await call("sync_status")).auto_sync).toBe(false);
        expect(await titles(peer.call)).not.toContain("后续任务");
      } finally {
        held.release();
      }
      if (changed)
        await expect(held.delivered).rejects.toThrow("stale_auto_sync");
      else expect((await held.delivered).enabled).toBe(true);
      const poll = app.observeReply("sync_status");
      await page.clock.fastForward(5100);
      expect((await poll).auto_sync).toBe(!changed);
      await expect(toggle).toBeChecked({ checked: !changed });
      if (!changed)
        await expect.poll(() => titles(peer.call)).toContain("后续任务");
      await app.restart();
      expect((await call("sync_status")).auto_sync).toBe(!changed);
      expect((await titles(peer.call)).includes("后续任务")).toBe(!changed);
    },
  );

test("首次读取失败可重试，键盘等待自动同步核对时保留焦点且不重复写入", async ({
  app,
}) => {
  const { page, call } = app;
  await call("sync_auto", { enabled: false });
  app.failNextRead("sync_status");
  await jump(page, "devices");
  await expect(page.getByRole("alert")).toContainText("sync_status");
  await button(page, "重试").click();
  const toggle = automatic(page);
  await expect(toggle).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const held = app.holdNextReply("sync_status");
  try {
    await toggle.press("Space");
    expect((await held.received).auto_sync).toBe(true);
    await expect(toggle).toBeDisabled();
    await expect(toggle).toBeFocused();
    await expect(page.getByText("正在核对自动同步设置…")).toBeVisible();
    await page.keyboard.press("Space");
  } finally {
    held.release();
  }
  await held.delivered;
  await expect(toggle).toBeEnabled();
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeChecked();
  expect(app.requests("sync_auto")).toHaveLength(1);
});

for (const startWhileBusy of [false, true]) {
  test(
    "自动同步按键遇到独立同步操作 · " +
      (startWhileBusy ? "等待时按下不补发" : "两端可用且设置未变只写一次"),
    async ({ app }) => {
      const { page, call } = app;
      await call("sync_auto", { enabled: false });
      await jump(page, "devices");
      const toggle = automatic(page);
      await expect(toggle).toBeEnabled();
      await toggle.focus();
      if (!startWhileBusy) await page.keyboard.down("Space");
      const read = app.holdNextReply("sync_status");
      try {
        // No peer is paired. Trigger the independent action without moving
        // focus and hold its final state check, not the automatic switch.
        await button(page, "立即同步").evaluate((el) => el.click());
        await read.received;
        await expect(toggle).toHaveAttribute("aria-disabled", "true");
        await expect(toggle).toBeFocused();
        if (startWhileBusy) await page.keyboard.down("Space");
      } finally {
        read.release();
      }
      await read.delivered;
      await expect(toggle).toBeEnabled();
      await expect(toggle).toBeFocused();
      await page.keyboard.up("Space");
      if (startWhileBusy)
        await expect(page.getByText(/本次操作未执行/)).toBeVisible();
      else await expect(toggle).toBeChecked();
      expect(app.requests("sync_now")).toHaveLength(1);
      expect(app.requests("sync_auto")).toHaveLength(startWhileBusy ? 0 : 1);
      await app.restart();
      expect((await call("sync_status")).auto_sync).toBe(!startWhileBusy);
    },
  );
}
