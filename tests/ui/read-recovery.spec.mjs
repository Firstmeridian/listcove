import { test, expect, jump } from "./fixture.mjs";
import { spawnSync } from "node:child_process";

const button = (p, name) => p.getByRole("button", { name, exact: true });
for (const view of ["today", "calendar", "catalog", "stats"]) {
  test(
    view + " 同一工作区版本读取失败只重试当前查询，恢复后显示真实结果",
    async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("create_tag", { name: "分类对照" });
      const day = (
        await call("desktop_clock", {
          timezone: "Asia/Hong_Kong",
          at: new Date().toISOString(),
        })
      ).day;
      await call("save_task", {
        task: { title: "读取对照", planned_date: day, tag_ids: [id] },
      });
      await page.reload();
      await expect(page.locator(".task-content")).toHaveCount(1);
      const revision = (await call("workspace_meta")).revision;
      await page.evaluate(
        (op) => {
          const invoke = window.__TAURI_INTERNALS__.invoke;
          window.reads = [];
          window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
            if (args?.op === op) {
              window.reads.push(args.input);
              if (window.reads.length === 1) throw Error("模拟首次读取失败");
            }
            return invoke(cmd, args);
          };
        },
        view === "stats" ? "stats" : "search_tasks",
      );
      await jump(page, view);
      await expect(page.getByRole("alert")).toContainText("模拟首次读取失败");
      await expect(page.getByText("当天没有符合条件的任务")).toHaveCount(0);
      await expect(page.getByText("0 项任务", { exact: true })).toHaveCount(0);
      await button(page, "重试").click();
      await expect(page.getByRole("alert")).toHaveCount(0);
      if (view === "stats")
        await expect(page.locator(".metrics strong").first()).toHaveText("1");
      else if (view === "catalog")
        await expect(page.getByText("1 项任务", { exact: true })).toBeVisible();
      else
        await expect(
          page.locator(view === "today" ? ".task-content" : ".calendar-task"),
        ).toContainText("读取对照");
      const reads = await page.evaluate(() => window.reads);
      expect(reads).toHaveLength(2);
      expect(reads[0]).toEqual(reads[1]);
      expect((await call("workspace_meta")).revision).toBe(revision);
    },
  );
}

async function issue(page, name) {
  await page.getByLabel("客户端名称").fill(name);
  await button(page, "添加只读客户端").click();
  await expect(
    page.locator("details.client summary").filter({ hasText: name }),
  ).toHaveCount(1);
  return JSON.parse(await page.getByLabel("MCP 客户端配置").inputValue())
    .mcpServers.listcove;
}
async function revoke(page, name) {
  const el = page.locator("details.client").filter({ hasText: name });
  await el.locator("summary").click();
  await button(el, "撤销客户端").click();
  await button(el, "确认撤销凭据").click();
  await expect(el).toHaveCount(0);
}
function readTool(profile, app, name) {
  const commands = [
    { id: 1, method: "initialize", params: {} },
    {
      id: 2,
      method: "tools/call",
      params: { name, arguments: {} },
    },
  ];
  const child = spawnSync(profile.command, profile.args, {
    cwd: app.directory,
    env: { ...process.env, ...profile.env },
    encoding: "utf8",
    timeout: 12000,
    input: commands
      .map((c) => JSON.stringify({ jsonrpc: "2.0", ...c }) + "\n")
      .join(""),
  });
  expect(child.status).toBe(0);
  const result = JSON.parse(child.stdout.trim().split("\n").at(-1));
  if (result.result?.isError || result.error) return null;
  return result.result.structuredContent;
}
function canRead(profile, app) {
  return (
    readTool(profile, app, "list_lists")?.lists.some((l) => l.id === "inbox") ??
    false
  );
}
test("撤销其他客户端保留当前配置并验证实际 MCP 权限", async ({ app }) => {
  const { page, call } = app;
  await jump(page, "ai");
  const config = page.getByLabel("MCP 客户端配置");
  const a = await issue(page, "甲");
  await button(page, "完成并隐藏").click();
  const b = await issue(page, "乙");
  const before = await config.inputValue();
  await call("test_start_mcp");
  expect(canRead(a, app)).toBe(true);
  await revoke(page, "甲");
  expect(canRead(a, app)).toBe(false);
  expect(canRead(b, app)).toBe(true);
  await expect(config).toBeVisible();
  expect((await config.inputValue()) === before).toBe(true);
  await revoke(page, "乙");
  await expect(config).toHaveCount(0);
  expect(canRead(b, app)).toBe(false);
});
test("签发前须处理上份配置，刷新后移除另一窗口已撤销的凭据", async ({
  app,
}) => {
  const { page, call } = app;
  await jump(page, "ai");
  await issue(page, "甲");
  await expect(button(page, "添加只读客户端")).toBeDisabled();
  await page.getByLabel("客户端名称").fill("乙");
  await page.getByLabel("客户端名称").press("Enter");
  const { clients } = await call("ai_state");
  expect(clients).toHaveLength(1);
  await call("ai_revoke", { id: clients[0].id });
  await button(page, "刷新状态").click();
  await expect(page.getByLabel("MCP 客户端配置")).toHaveCount(0);
  await expect(button(page, "添加只读客户端")).toBeEnabled();
  await issue(page, "乙");
  await jump(page, "all");
  await expect(page.locator("main h1")).toHaveText("全部任务");
  await jump(page, "ai");
  await expect(page.locator("details.client summary")).toHaveCount(1);
  await expect(page.getByLabel("MCP 客户端配置")).toHaveCount(0);
});

test("工作区首次读取失败后切页仍能重试，成功后移除错误", async ({ app }) => {
  const { page } = app;
  await expect(page.locator(".tasks[aria-busy=false]")).toBeVisible();
  app.failNextRead("workspace_meta");
  await page.reload();
  const error = page.getByRole("alert");
  await expect(error).toContainText("模拟读取失败");
  await jump(page, "today");
  await expect(page.locator("main h1")).toHaveText("今天");
  await expect(button(error, "重试")).toBeVisible();
  await expect(button(error, "关闭错误")).toHaveCount(0);
  await button(error, "重试").click();
  await expect(error).toHaveCount(0);
  await expect(page.locator(".tasks[aria-busy=false]")).toBeVisible();
});

test("重试回执晚于切换范围时不覆盖新清单", async ({ app }) => {
  const { page, call } = app;
  await call("save_task", { task: { title: "只在收集箱" } });
  await page.reload();
  await expect(page.locator(".task-content")).toHaveCount(1);
  app.failNextRead("search_tasks");
  await jump(page, "list/inbox");
  await expect(page.getByRole("alert")).toContainText("模拟读取失败");
  const hold = app.holdNextReply("search_tasks");
  try {
    await button(page, "重试").click();
    await hold.received;
    await jump(page, "important");
    await expect(page.locator("main h1")).toHaveText("重要");
    await expect(page.locator(".tasks[aria-busy=false] .empty")).toBeVisible();
  } finally {
    hold.release();
  }
  await page.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  await expect(page.locator(".task-content")).toHaveCount(0);
  await expect(page.locator(".tasks[aria-busy=false] .empty")).toBeVisible();
});

test("签发前的状态回执晚到不会隐藏刚签发的配置", async ({ app }) => {
  const { page } = app;
  const hold = app.holdNextReply("ai_state");
  try {
    await jump(page, "ai");
    await hold.received;
    await issue(page, "乙");
  } finally {
    hold.release();
  }
  await page.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  await expect(page.getByLabel("MCP 客户端配置")).toBeVisible();
  await expect(page.locator("details.client summary")).toHaveCount(1);
});

test("任务重试后仍显示已勾选的导出任务", async ({ app }) => {
  const { page, call } = app;
  await call("save_task", { task: { title: "选中项" } });
  await page.reload();
  await expect(page.locator(".task-content")).toHaveCount(1);
  await button(page, "选择").click();
  const selected = page.getByRole("checkbox", { name: "选择任务 选中项" });
  await selected.check();
  await expect(selected).toBeEnabled();
  app.failNextRead("search_tasks");
  await call("save_task", { task: { title: "新增项" } });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("alert")).toContainText("模拟读取失败");
  await button(page, "重试").click();
  await expect(page.locator(".task-content")).toHaveCount(2);
  await expect(selected).toBeChecked();
});

test("同名客户端可用配置中显示的 ID 对照授权，撤销前一项不影响后一项", async ({
  app,
}) => {
  const { page, call } = app;
  await jump(page, "ai");
  await issue(page, "同名");
  const [{ id: a }] = (await call("ai_state")).clients;
  await button(page, "完成并隐藏").click();
  await page.getByLabel("客户端名称").fill("同名");
  await button(page, "添加只读客户端").click();
  await expect(page.locator("details.client")).toHaveCount(2);
  const b = (await call("ai_state")).clients.find(
    (client) => client.id !== a,
  ).id;
  const entry = page
    .getByLabel("MCP 客户端配置")
    .locator("..")
    .locator("strong small");
  await expect(entry).toHaveText(b);
  await revoke(page, a);
  await expect(entry).toHaveText(b);
  await revoke(page, b);
  await expect(page.getByLabel("MCP 客户端配置")).toHaveCount(0);
});

test("同名清单授权按分组显示，修改权限后 MCP 仅能读到对应条目", async ({
  app,
}) => {
  const { page, call } = app;
  const targets = [];
  for (const group of ["工作", "个人"]) {
    const g = await call("create_group", { name: group });
    const list = await call("create_list", { name: "项目", group_id: g.id });
    const task = await call("save_task", {
      task: { title: group + "条目", list_id: list.id },
    });
    targets.push({ label: group + " / 项目", id: task.id, list: list.id });
  }
  await page.reload();
  await jump(page, "ai");
  const profile = await issue(page, "范围回读");
  await button(page, "完成并隐藏").click();
  await call("test_start_mcp");
  const client = page.locator("details.client");
  const choose = button(client, "可访问清单");
  for (const [i, { label, id, list }] of targets.entries()) {
    await client.locator("summary").click();
    await client.getByLabel("允许访问所有清单").uncheck();
    await choose.click();
    await expect(
      client.getByRole("checkbox", { name: "收集箱", exact: true }),
    ).toBeVisible();
    if (i)
      await client
        .getByRole("checkbox", { name: targets[0].label, exact: true })
        .uncheck();
    await client.getByRole("checkbox", { name: label, exact: true }).check();
    await page.keyboard.press("Escape");
    await expect(choose).toHaveText(label);
    await expect(
      client.getByText("授权范围 · " + label, { exact: true }),
    ).toBeVisible();
    const saved = app.observeReply("ai_grant");
    await button(client, "保存授权").click();
    await saved;
    await expect(client).not.toHaveAttribute("open");
    expect(app.requests("ai_grant").at(-1).list_ids).toEqual([list]);
    expect(
      readTool(profile, app, "search_tasks").tasks.map((x) => x.id),
    ).toEqual([id]);
  }
});

test("同名清单授权送达前所属分组改名须核对，无关任务变更仍允许", async ({
  app,
}) => {
  const { page, call } = app;
  const group = await call("create_group", { name: "对外" });
  const list = await call("create_list", { name: "项目", group_id: group.id });
  await call("create_list", { name: "项目" });
  const { id } = await call("ai_create", { name: "受限" });
  await call("ai_grant", { id, tools: [], list_ids: [] });
  await page.reload();
  await jump(page, "ai");
  const client = page.locator("details.client");
  await client.locator("summary").click();
  await button(client, "可访问清单").click();
  await client
    .getByRole("checkbox", { name: "对外 / 项目", exact: true })
    .check();
  await page.keyboard.press("Escape");
  const save = button(client, "保存授权");
  const hold = app.holdNextRequest("ai_grant");
  try {
    await save.click();
    await hold.received;
    await call("rename_group", { id: group.id, name: "内部" });
  } finally {
    hold.release();
  }
  await expect(page.getByRole("alert")).toContainText("授权范围已变化");
  expect((await call("ai_state")).clients[0].list_ids).toEqual([]);
  await expect(button(client, "可访问清单")).toHaveText("内部 / 项目");
  await call("save_task", { task: { title: "无关条目" } });
  await save.click();
  await expect(client).not.toHaveAttribute("open");
  expect((await call("ai_state")).clients[0].list_ids).toEqual([list.id]);
});
