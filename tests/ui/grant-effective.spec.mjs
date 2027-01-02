import { test, expect, jump } from "./fixture.mjs";
import { readTool } from "./mcp.mjs";

const button = (scope, name) =>
  scope.getByRole("button", { name, exact: true });
const row = (page) => page.locator("details.client");
const config = (page) => page.getByLabel("MCP 客户端配置");
const effective = (page) =>
  config(page).locator("..").locator(".effective-grant");
const clients = async (app) => (await app.call("ai_state")).clients;
async function visit(page) {
  await jump(page, "ai");
  await expect(page.getByText(/服务可用/)).toBeVisible();
}
async function add(page) {
  await page.getByLabel("客户端名称").fill("外部助手");
  await button(page, "添加只读客户端").click();
}
async function issue(page) {
  await visit(page);
  await add(page);
  return JSON.parse(await config(page).inputValue()).mcpServers.listcove;
}
async function edit(page) {
  await row(page).locator("summary").click();
}
async function select(page, list) {
  await row(page).getByLabel("允许访问所有清单").uncheck();
  await button(row(page), "可访问清单").click();
  await row(page).getByRole("checkbox", { name: list, exact: true }).check();
  await page.keyboard.press("Escape");
}
async function refresh(page) {
  await button(page, "刷新状态").click();
  await expect(button(page, "刷新状态")).toBeEnabled();
}
function readable(profile, app) {
  return readTool(profile, app, "search_tasks")
    .tasks.map((t) => t.id)
    .sort();
}
for (const [expand, fault, applied] of [
  [false, "无关任务写入", true],
  [false, "清单改名", false],
  [false, "发送失败", false],
  [false, "回执丢失", true],
  [false, "读回失败", true],
  [true, "发送失败", false],
  [true, "回执丢失", true],
]) {
  test(
    (expand ? "放宽" : "收窄") +
      "授权，配置旁的生效范围与重启前后实际 MCP 一致 · " +
      fault,
    async ({ app }) => {
      const { page, call } = app;
      const list = await call("create_list", { name: "外部" });
      const included = await call("save_task", {
        task: { title: "项目", list_id: list.id },
      });
      const inbox = await call("save_task", { task: { title: "收集箱条目" } });
      await page.reload();
      const profile = await issue(page);
      await call("test_start_mcp");
      await edit(page);
      await select(page, "外部");
      const save = button(row(page), "保存授权");
      const all = row(page).getByLabel("允许访问所有清单");
      const write = row(page).getByLabel("修改任务");
      if (expand) {
        await save.click();
        await expect(row(page)).not.toHaveAttribute("open");
        await edit(page);
        await all.check();
      }
      await write.check();
      const control = [inbox.id];
      const reads = app.requests("ai_state").length;
      if (fault === "发送失败") app.failNextRead("ai_grant");
      if (fault === "回执丢失") app.dropNextReply("ai_grant");
      const gate = ["发送失败", "回执丢失"].includes(fault)
        ? undefined
        : app.holdNextRequest("ai_grant");
      try {
        await save.click();
        await gate?.received;
        if (fault === "清单改名")
          await call("rename_list", { id: list.id, name: "外部2" });
        if (fault === "无关任务写入")
          control.push(
            (await call("save_task", { task: { title: "无关条目" } })).id,
          );
        if (fault === "读回失败") app.failNextRead("ai_state");
      } finally {
        gate?.release();
      }
      await expect(button(page, "刷新状态")).toBeEnabled();
      if (fault === "读回失败") {
        await expect(config(page)).toHaveCount(0);
        await expect(page.getByText(/授权结果待核对/)).toBeVisible();
        await expect(save).toBeDisabled();
      }
      if (fault === "清单改名")
        await expect(button(row(page), "可访问清单")).toHaveText("外部2");
      const expectedAll = expand === applied;
      const expectedIds = [included.id, ...(expectedAll ? control : [])].sort();
      expect(readable(profile, app)).toEqual(expectedIds);
      await refresh(page);
      await expect(page.getByRole("alert")).toHaveCount(0);
      const current = expectedAll ? "所有清单" : "指定清单（1）外部";
      await expect(effective(page)).toContainText("生效范围 · " + current);
      await expect(effective(page)).toContainText(
        applied ? "修改任务" : "只读",
      );
      if (applied) await edit(page);
      await expect(row(page).locator(".effective-grant")).toContainText(
        "生效范围 · " + current,
      );
      await expect(all).toBeChecked({ checked: expand });
      await expect(write).toBeChecked();
      await expect(row(page).getByText(/选择尚未保存/)).toHaveCount(
        applied ? 0 : 1,
      );
      expect(app.requests("ai_state")).toHaveLength(reads + 2);
      expect(app.requests("ai_grant")).toHaveLength(expand ? 2 : 1);
      expect(readable(profile, app)).toEqual(expectedIds);
      await app.restart();
      await call("test_start_mcp");
      expect(readable(profile, app)).toEqual(expectedIds);
    },
  );
}
for (const mode of ["按一次", "按住不放", "两次按下"]) {
  test("撤销客户端须独立确认 · " + mode, async ({ app }) => {
    const { page } = app;
    await issue(page);
    await edit(page);
    await button(page, "撤销客户端").focus();
    await page.evaluate(() => {
      window.repeats = [];
      document.addEventListener(
        "keydown",
        (e) => {
          if (e.isTrusted) window.repeats.push(e.repeat);
        },
        true,
      );
    });
    await page.keyboard.down("Enter");
    await expect(button(page, "确认撤销凭据")).toBeFocused();
    expect(app.requests("ai_revoke")).toHaveLength(0);
    if (mode === "两次按下") await page.keyboard.up("Enter");
    if (mode !== "按一次") await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    const revoke = mode === "两次按下";
    await expect(button(page, "刷新状态")).toBeEnabled();
    expect(await page.evaluate(() => window.repeats)).toEqual(
      mode === "按一次" ? [false] : [false, !revoke],
    );
    expect(app.requests("ai_revoke")).toHaveLength(Number(revoke));
    await app.restart();
    expect(await clients(app)).toHaveLength(Number(!revoke));
  });
}

for (const phase of ["签发", "首次核对", "首次核对且补读失败"]) {
  test("另一窗口已撤销，旧回执不能重新展示凭据 · " + phase, async ({ app }) => {
    const { page } = app;
    const other = await app.openWindow();
    await visit(page);
    const hold = app.holdNextReply(phase === "签发" ? "ai_create" : "ai_state");
    try {
      await add(page);
      await hold.received;
      await visit(other);
      await edit(other);
      await button(other, "撤销客户端").click();
      if (phase.endsWith("失败")) app.failNextRead("ai_state");
      await button(other, "确认撤销凭据").click();
      await expect(row(other)).toHaveCount(0);
    } finally {
      hold.release();
    }
    await hold.delivered;
    await expect(button(page, "刷新状态")).toBeEnabled();
    await expect(config(page)).toHaveCount(0);
    if (phase.endsWith("失败")) {
      await expect(page.getByRole("alert")).toContainText("模拟读取失败");
      await refresh(page);
    }
    await expect(page.getByText(/此客户端已撤销/)).toBeVisible();
    await expect(row(page)).toHaveCount(0);
    await expect(config(page)).toHaveCount(0);
    expect(await clients(app)).toHaveLength(0);
  });
}
test("另一窗口收窄授权后保留旧草稿，载入核对不会扩大权限", async ({ app }) => {
  const { page, call } = app;
  const other = await app.openWindow();
  await call("save_task", { task: { title: "收集箱条目" } });
  const profile = await issue(page);
  await call("test_start_mcp");
  await edit(page);
  await row(page).getByLabel("修改任务").check();
  await button(page, "撤销客户端").click();
  await visit(other);
  await edit(other);
  await row(other).getByLabel("允许访问所有清单").uncheck();
  const held = app.holdNextReply("ai_grant", undefined, other);
  try {
    await button(other, "保存授权").click();
    await held.received;
    await expect(effective(page)).toContainText("无可访问清单");
    await expect(row(page).locator("summary")).toContainText("草稿待核对");
  } finally {
    held.release();
  }
  await held.delivered;
  await edit(page);
  await expect(button(page, "撤销客户端")).toBeEnabled();
  await expect(button(page, "保存授权")).toBeDisabled();
  await button(page, "载入旧选择").click();
  await expect(row(page).getByLabel("修改任务")).toBeChecked();
  await expect(row(page).getByLabel("允许访问所有清单")).toBeChecked();
  await expect(row(page).getByText(/选择尚未保存/)).toBeVisible();
  await expect(effective(page)).toContainText("只读");
  expect(app.requests("ai_grant")).toHaveLength(0);
  expect(readable(profile, app)).toEqual([]);
});

test("另一窗口新增同名客户端，核对期间保留原输入、焦点和有效配置", async ({
  app,
}) => {
  const { page } = app;
  const other = await app.openWindow();
  await issue(page);
  const profile = await config(page).inputValue();
  const [{ id }] = await clients(app);
  await visit(other);
  await edit(page);
  const client = row(page).filter({ hasText: id });
  const toggle = client.getByLabel("修改任务");
  await toggle.check();
  await toggle.focus();
  const hold = app.holdNextReply("ai_state");
  try {
    await add(other);
    await hold.received;
    await expect(config(page)).toHaveCount(0);
    await expect(button(client, "保存授权")).toBeDisabled();
    await expect(toggle).toBeFocused();
    await expect(toggle).toBeChecked();
  } finally {
    hold.release();
  }
  await hold.delivered;
  await expect(row(page)).toHaveCount(2);
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeChecked();
  expect((await config(page).inputValue()) === profile).toBe(true);
  await expect(effective(page)).toContainText("只读");
  await expect(button(client, "保存授权")).toBeEnabled();
  expect(app.requests("ai_grant")).toHaveLength(0);
});
for (const mode of ["同一客户端", "其他客户端", "离页后重新打开"]) {
  test("放宽授权待送达时改回原值 · " + mode, async ({ app }) => {
    const { page, call } = app;
    const same = mode !== "其他客户端";
    const other = mode === "离页后重新打开" ? page : await app.openWindow();
    const { id: inbox } = await call("save_task", {
      task: { title: "收件" },
    });
    await page.reload();
    const profile = await issue(page);
    await call("test_start_mcp");
    await edit(page);
    await row(page).getByLabel("允许访问所有清单").uncheck();
    await button(page, "保存授权").click();
    await expect(row(page)).not.toHaveAttribute("open");
    const [{ id }] = await clients(app);
    expect(readable(profile, app)).toEqual([]);
    const peer = same
      ? id
      : (await call("ai_create", { name: "另一客户端" })).id;
    if (other !== page) await visit(other);
    await edit(page);
    await row(page).getByLabel("允许访问所有清单").check();
    const gate = app.holdNextRequest("ai_grant");
    try {
      await button(page, "保存授权").click();
      await gate.received;
      if (other === page) {
        await jump(page, "all");
        await visit(page);
      }
      const target = row(other).filter({ hasText: peer });
      for (const checked of [true, false]) {
        await target.locator("summary").click();
        await target
          .getByLabel(other === page ? "允许访问所有清单" : "修改任务")
          .setChecked(checked);
        await button(target, "保存授权").click();
        await expect(target).not.toHaveAttribute("open");
      }
    } finally {
      gate.release();
    }
    const result = await gate.delivered.then(
      () => "saved",
      (error) => error.message,
    );
    await expect(button(page, "刷新状态")).toBeEnabled();
    expect(readable(profile, app)).toEqual(same ? [] : [inbox]);
    expect(result).toContain(same ? "stale_permissions" : "saved");
    if (same && other !== page) {
      await expect(page.getByRole("alert")).toContainText("授权已变更");
      await expect(effective(page)).toContainText("无可访问清单");
    }
    await app.restart();
    await call("test_start_mcp");
    expect(readable(profile, app)).toEqual(same ? [] : [inbox]);
  });
}

test("授权在途出现同名清单，核对后实际读取只包含所选 ID", async ({ app }) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "报销" });
  const one = await call("save_task", {
    task: { title: "回执", list_id: list.id },
  });
  await page.reload();
  const profile = await issue(page);
  await call("test_start_mcp");
  await edit(page);
  await select(page, list.name);
  const save = button(row(page), "保存授权");
  const pending = app.holdNextRequest("ai_grant");
  const before = await clients(app);
  await save.click();
  await pending.received;
  const other = await call("create_list", { name: list.name });
  const two = await call("save_task", {
    task: { title: "回执", list_id: other.id },
  });
  pending.release();
  await expect(pending.delivered).rejects.toThrow("stale_scope");
  expect(await clients(app)).toEqual(before);
  expect(readable(profile, app)).toEqual([one.id, two.id].sort());
  await expect(button(row(page), "可访问清单")).toHaveText(
    "无分组 / 报销 · " + list.id.slice(0, 8),
  );
  const applied = app.observeReply("ai_grant");
  await save.click();
  await applied;
  await app.restart();
  await call("test_start_mcp");
  expect(readable(profile, app)).toEqual([one.id]);
  expect(app.requests("ai_grant")).toHaveLength(2);
});

test("选择摘要 · 授权区分未选择、字面提示与包含顿号的清单，重启核实可读范围", async ({
  app,
}) => {
  const { page, call } = app;
  const lists = [],
    tasks = [];
  for (const name of [
    "未选择清单",
    "甲",
    "甲、甲",
    "甲、甲、甲",
    "甲、甲、甲、甲",
    '"未选择清单"',
    "乙",
    "甲、乙",
  ]) {
    const item = await call("create_list", { name });
    lists.push(item);
    tasks.push(
      (
        await call("save_task", {
          task: { list_id: item.id, title: "可读" + tasks.length },
        })
      ).id,
    );
  }
  await page.reload();
  const profile = await issue(page);
  await call("test_start_mcp");
  const captions = [];
  let last = [];
  for (const next of [[0], [5], [7], [1, 6], [1, 4], [2, 3]]) {
    await edit(page);
    const client = row(page);
    if (!last.length) await client.getByLabel("允许访问所有清单").uncheck();
    const pick = button(client, "可访问清单");
    const empty = await pick.innerText();
    await pick.click();
    for (const i of [...last, ...next])
      await client
        .getByRole("checkbox", { name: lists[i].name, exact: true })
        .press("Space");
    await page.keyboard.press("Escape");
    if (!last.length) expect.soft(await pick.innerText()).not.toEqual(empty);
    const draft = await client.getByText(/^所选清单/).innerText();
    await button(client, "保存授权").click();
    await expect(client).not.toHaveAttribute("open");
    const active = await effective(page).locator("p").first().innerText();
    captions.push({ draft, active });
    expect(readable(profile, app)).toEqual(next.map((i) => tasks[i]).sort());
    last = next;
  }
  await app.restart();
  await call("test_start_mcp");
  expect(readable(profile, app)).toEqual(last.map((i) => tasks[i]).sort());
  for (const field of ["draft", "active"]) {
    expect.soft(captions[0][field]).not.toEqual(captions[1][field]);
    expect.soft(captions[2][field]).not.toEqual(captions[3][field]);
    expect.soft(captions[4][field]).not.toEqual(captions[5][field]);
  }
});
