import { test, expect, jump } from "./fixture.mjs";
import { callTool } from "./mcp.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const narrow = async (page) => {
  await page.setViewportSize({ width: 340, height: 360 });
  await expect
    .poll(() =>
      page.locator("main").evaluate((el) => el.scrollWidth - el.clientWidth),
    )
    .toBe(0);
};

for (const en of [false, true]) {
  test(
    "设备状态与最近成功时间独立呈现 · " + (en ? "en" : "zh"),
    async ({ app }) => {
      const { page } = app;
      if (en) {
        await jump(page, "settings");
        await page.getByLabel("界面语言").selectOption("en");
        await page.emulateMedia({
          colorScheme: "dark",
          reducedMotion: "reduce",
        });
      }
      // Preserve the local status and inject only observed peer states. Do
      // not connect to any endpoint or put actual invitations in the report.
      await page.evaluate(() => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
          const status = await invoke(cmd, args);
          if (args?.op === "sync_status")
            status.peers = ["waiting", "syncing", "synced", "unreachable"].map(
              (state, i) => ({
                id: "peer-" + i,
                endpoint: "127.0.0.1:1234",
                name: i < 2 ? "One" : "Other " + i,
                state,
                last_sync: i < 2 ? null : 1798881377,
                last_error: i === 3 ? "test_unreachable" : null,
              }),
            );
          return status;
        };
      });
      await jump(page, "devices");
      const peers = page.locator(".device");
      await expect(peers).toHaveCount(4);
      const waiting = en ? "Waiting for peer" : "等待对端";
      const recent = en ? "Last synced" : "最近同步";
      expect(
        (await peers.allInnerTexts()).join(" ").split(waiting),
      ).toHaveLength(2);
      for (const i of [0, 1])
        expect(await peers.nth(i).innerText()).toContain("peer-" + i);
      for (const i of [2, 3])
        expect(await peers.nth(i).innerText()).toContain(recent);
      const problem = peers.nth(3);
      expect(await problem.innerText()).not.toContain("test_unreachable");
      await problem.locator("summary").press("Enter");
      expect(await problem.innerText()).toContain("test_unreachable");
      expect(await problem.innerText()).toContain("peer-3");
      const peer = peers.nth(2);
      expect(await peer.innerText()).not.toContain("peer-2");
      await button(peer, en ? "Remove" : "移除").click();
      expect(await peer.innerText()).toContain("peer-2");
      await button(peer, en ? "Cancel" : "取消").click();
      expect(app.requests("sync_remove")).toEqual([]);
      await narrow(page);
    },
  );
}

test("授权面向用户说明权限，原始工具名可查，授权前后由真实客户端核验", async ({
  app,
}) => {
  const { page, call } = app;
  await jump(page, "ai");
  await page.getByLabel("客户端名称").fill("助理");
  await button(page, "添加只读客户端").click();
  const config = page.getByLabel("MCP 客户端配置");
  const profile = JSON.parse(await config.inputValue()).mcpServers.listcove;
  await button(page, "完成并隐藏").click();
  await expect(config).toHaveCount(0);
  const row = page.locator("details.client");
  const {
    clients: [{ id }],
    executable,
  } = await call("ai_state");
  const summary = row.locator("summary");
  await expect(summary).toContainText("只读");
  expect(await summary.innerText()).not.toContain(id);
  expect(await page.locator("main").innerText()).not.toContain(executable);
  const technical = page
    .locator("details")
    .filter({ hasText: "服务与工具详情" });
  await technical.locator("summary").press("Enter");
  await expect(technical).toContainText(executable);
  await expect(technical).toContainText("stdio");
  await expect(technical).toContainText("get_task");
  await technical.locator("summary").press("Enter");
  await summary.press("Enter");
  await call("test_start_mcp");
  const create = () =>
    callTool(profile, app, "create_tasks", {
      idempotency_key: "management-test",
      tasks: [{ title: "允许", list_id: "inbox" }],
    });
  expect(create()).toBeNull();
  for (const [label, tool] of [
    ["创建任务", "create_tasks"],
    ["修改任务", "update_task"],
    ["完成或重开任务", "set_task_completed"],
    ["创建清单", "create_list"],
    ["创建标签", "create_tag"],
  ]) {
    const choice = row.getByRole("checkbox", { name: label, exact: true });
    await expect(choice).toHaveAccessibleDescription(tool);
    await expect(choice).not.toBeChecked();
    await expect(technical).toContainText(tool);
  }
  await row.getByLabel("创建任务").check();
  await expect(summary).toContainText("只读");
  await expect(summary).toContainText("待保存");
  expect(create()).toBeNull();
  await button(row, "保存授权").click();
  await expect(summary).toContainText("创建任务");
  expect(app.requests("ai_grant").map((x) => x.tools)).toEqual([
    ["create_tasks"],
  ]);
  expect(create()).not.toBeNull();
  await summary.press("Enter");
  await button(row, "撤销客户端").click();
  expect(await row.innerText()).toContain(id);
  await button(row, "确认撤销凭据").click();
  await expect(row).toHaveCount(0);
  expect(create()).toBeNull();
  await app.restart();
  expect((await call("snapshot")).tasks.map((t) => t.title)).toEqual(["允许"]);
});

test("同名客户端仍可在授权前核对身份，窄窗英文长名称无需横向滚动", async ({
  app,
}) => {
  const { call, page } = app;
  const name = "Same".repeat(60);
  const a = (await call("ai_create", { name })).id;
  const b = (await call("ai_create", { name })).id;
  await jump(page, "settings");
  await page.getByLabel("界面语言").selectOption("en");
  await jump(page, "ai");
  const clients = page.locator("details.client");
  await expect(clients).toHaveCount(2);
  for (const id of [a, b]) {
    const summary = clients.filter({ hasText: id }).locator("summary");
    expect(await summary.innerText()).toContain(id);
    expect(await summary.innerText()).toContain("read-only");
  }
  await narrow(page);
  await clients.first().locator("summary").press("Enter");
  await expect(
    clients
      .first()
      .getByRole("checkbox", { name: "Create tasks", exact: true }),
  ).toHaveAccessibleDescription("create_tasks");
  await narrow(page);
  expect(app.requests("ai_grant")).toEqual([]);
});
