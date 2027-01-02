import { readFile } from "node:fs/promises";
import { test, expect, jump } from "./fixture.mjs";
import { refreshDuringInput } from "./input-refresh.mjs";
import { readTool } from "./mcp.mjs";

const button = (scope, name) =>
  scope.getByRole("button", { name, exact: true });

async function append(app, field, prefix, suffix) {
  await field.fill(prefix);
  await refreshDuringInput(app, field);
  await app.page.keyboard.insertText(suffix);
  await expect(field).toHaveAttribute("data-native-input", prefix + suffix);
  await expect(field).toHaveValue(prefix + suffix);
}

test("输入客户端名称时后台刷新，签发与重启仍保留完整名称", async ({ app }) => {
  const { page, call } = app;
  await jump(page, "ai");
  await expect(page.getByText(/服务可用/)).toBeVisible();
  const name = page.getByLabel("客户端名称");
  await append(app, name, "助手", "甲");
  await button(page, "添加只读客户端").click();
  await expect(page.locator("details.client")).toHaveCount(1);
  await expect(name).toHaveValue("");
  expect(app.requests("ai_create")).toMatchObject([{ name: "助手甲" }]);
  await app.restart();
  expect((await call("ai_state")).clients).toMatchObject([{ name: "助手甲" }]);
});

for (const label of ["允许访问所有清单", "update_task"]) {
  for (const phase of ["pointerdown", "click"]) {
    test(`取消勾选「${label}」时 ${phase} 收到回执，重启后实际授权仍已收窄`, async ({
      app,
    }) => {
      const { page, call } = app;
      await jump(page, "ai");
      await expect(page.getByText(/服务可用/)).toBeVisible();
      await page.getByLabel("客户端名称").fill("助手");
      await button(page, "添加只读客户端").click();
      const config = page.getByLabel("MCP 客户端配置");
      const profile = JSON.parse(await config.inputValue()).mcpServers.listcove;
      const row = page.locator("details.client");
      await row.locator("summary").click();
      const write = row.getByLabel("修改任务");
      const all = row.getByLabel("允许访问所有清单");
      await write.check();
      const limitLists = label === "允许访问所有清单";
      if (!limitLists) {
        await button(row, "保存授权").click();
        await expect(row).not.toHaveAttribute("open");
        await row.locator("summary").click();
        await expect(write).toBeChecked();
      }
      const field = limitLists ? all : write;
      await refreshDuringInput(app, field, "workspace_meta", phase);
      await field.click();
      await expect(field).toHaveAttribute(
        "data-native-checked",
        String(phase === "pointerdown"),
      );
      await expect(all).toBeChecked({ checked: !limitLists });
      await expect(write).toBeChecked({ checked: limitLists });
      await button(row, "保存授权").click();
      await expect(button(page, "刷新状态")).toBeEnabled();
      const current = config.locator("..").locator(".effective-grant");
      await expect(current).toContainText(
        limitLists ? "无可访问清单" : "所有清单",
      );
      await expect(current).toContainText(limitLists ? "修改任务" : "只读");
      const requests = app.requests("ai_grant");
      expect(requests).toHaveLength(limitLists ? 1 : 2);
      const check = (grant) => {
        expect(grant.list_ids).toEqual(limitLists ? [] : null);
        expect(grant.tools.includes("update_task")).toBe(limitLists);
      };
      check(requests.at(-1));
      await app.restart();
      check((await call("ai_state")).clients[0]);
      await call("test_start_mcp");
      expect(
        readTool(profile, app, "search_tasks").tasks.map((task) => task.title),
      ).toEqual(limitLists ? [] : ["后台新增"]);
    });
  }
}

test("取消包含已完成任务时后台刷新，预览与实际 JSON 均只保留未完成任务", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "不应导出" } });
  await call("set_task_completed", { id, completed: true });
  await jump(page, "data");
  const completed = page.getByLabel("包含已完成任务");
  await refreshDuringInput(app, completed);
  await completed.click();
  await expect(completed).toHaveAttribute("data-native-checked", "false");
  await expect(completed).not.toBeChecked();
  await button(page, "预览范围").click();
  app.files.save = app.directory + "/selected.json";
  await button(page, "保存 JSON…").click();
  await expect(page.locator("main").getByRole("status")).toContainText(
    "selected.json",
  );
  for (const op of ["preview_export", "file_export"]) {
    expect(app.requests(op)).toMatchObject([{ include_completed: false }]);
  }
  const output = JSON.parse(await readFile(app.files.save, "utf8"));
  expect(output.tasks.map((task) => task.title)).toEqual(["后台新增"]);
});

test("输入邀请与手工端点时后台刷新，提交保留末位且失败后仍可编辑", async ({
  app,
}) => {
  const { page } = app;
  await jump(page, "devices");
  await expect(page.getByLabel("自动同步")).toBeEnabled();
  const join = page.getByLabel("在新设备粘贴邀请");
  await page.getByText("连接设置", { exact: true }).click();
  const endpoint = page.getByLabel("手工端点");
  await append(app, join, "test-", "8");
  await append(app, endpoint, "127.0.0.1:500", "8");
  // Inspect the actual command without contacting any endpoint.
  app.failNextRead("sync_join");
  await button(page, "请求加入").click();
  await expect(page.getByRole("alert")).toContainText("sync_join");
  expect(app.requests("sync_join")).toMatchObject([
    { invitation: "test-8", endpoint: "127.0.0.1:5008" },
  ]);
  await expect(join).toHaveValue("test-8");
  await expect(endpoint).toHaveValue("127.0.0.1:5008");
  await expect(join).toBeEditable();
});

for (const [label, route, op] of [
  ["启用此设备提醒", "settings", "reminder_set"],
  ["自动同步", "devices", "sync_auto"],
]) {
  test(`「${label}」关闭时后台刷新，失败和等待期间仍显示已确认值，重试只生效一次`, async ({
    app,
  }) => {
    const { page, call } = app;
    if (op === "sync_auto") await call(op, { enabled: true });
    else
      await call(op, {
        enabled: true,
        expected_revision: (await call("reminder_state")).revision,
      });
    await jump(page, route);
    const toggle = page.getByLabel(label);
    await expect(toggle).toBeChecked();
    app.failNextRead(op);
    await toggle.click();
    await expect(page.getByRole("alert")).toContainText(op);
    await expect(toggle).toBeEnabled();
    await expect(toggle).toBeChecked();

    const pending = app.holdNextRequest(op);
    try {
      await refreshDuringInput(app, toggle);
      await toggle.click();
      await expect(toggle).toHaveAttribute("data-native-checked", "false");
      await expect(toggle).toHaveAttribute("aria-disabled", "true");
      await pending.received;
      await expect(toggle).toBeChecked();
      await toggle.press("Space");
      await expect(toggle).toBeChecked();
    } finally {
      pending.release();
    }
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toBeEnabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(app.requests(op)).toMatchObject([
      { enabled: false },
      { enabled: false },
    ]);
    await app.restart();
    expect(
      op === "sync_auto"
        ? (await call("sync_status")).auto_sync
        : (await call("reminder_state")).enabled,
    ).toBe(false);
  });
}

test("切换语言时后台刷新，实际界面与重启后的显示选项一致", async ({ app }) => {
  const { page } = app;
  await jump(page, "settings");
  const language = page.getByLabel(/界面语言|Language/);
  await refreshDuringInput(app, language);
  await language.press("e");
  await expect(language).toHaveAttribute("data-native-input", "en");
  await expect(language).toHaveValue("en");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await app.restart();
  await jump(page, "settings");
  await expect(language).toHaveValue("en");
});

for (const kind of ["list", "group"]) {
  const label = kind === "list" ? "清单" : "分组";
  for (const [deleted, description] of [
    ["original", "原选项"],
    ["target", "刚选中的选项"],
    ["other", "无关选项"],
  ]) {
    test(`选择导出${label}时删除${description}，不得改用其他范围`, async ({
      app,
    }) => {
      const { page, call } = app;
      const ids = {};
      for (const name of ["original", "target", "other"])
        ids[name] = (await call("create_" + kind, { name })).id;
      await page.reload();
      await jump(page, "data");
      await page
        .getByRole("combobox", { name: "范围", exact: true })
        .selectOption(kind);
      const choice = page.getByRole("combobox", {
        name: "选择" + label,
        exact: true,
      });
      await choice.selectOption(ids.original);
      await call("delete_" + kind, { id: ids[deleted] });
      await refreshDuringInput(app, choice);
      await choice.press("t");
      await expect(choice).toHaveAttribute("data-native-input", ids.target);
      await expect(
        choice.locator('option[value="' + ids[deleted] + '"]:enabled'),
      ).toHaveCount(0);
      const preview = button(page, "预览范围");
      if (deleted === "target") {
        await expect(choice).toHaveValue("");
        await expect(preview).toBeDisabled();
        const replacement = await call("create_" + kind, { name: "target" });
        await app.notify();
        await expect(
          choice.locator('option[value="' + replacement.id + '"]'),
        ).toHaveCount(1);
        await expect(preview).toBeDisabled();
        await choice.selectOption(replacement.id);
        ids.target = replacement.id;
      }
      await expect(choice).toHaveValue(ids.target);
      await preview.click();
      await expect(button(page, "保存 JSON…")).toBeVisible();
      expect(app.requests("preview_export")).toMatchObject([
        { [kind + "_id"]: ids.target },
      ]);
    });
  }
}
