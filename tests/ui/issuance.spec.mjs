import { test, expect, jump } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const config = (page) => page.getByLabel("MCP 客户端配置");
const retry = (page) => button(page, "重试签发");
const replace = (page) => button(page, "撤销并重新签发");
const clients = async (app) => (await app.call("ai_state")).clients;

async function add(page) {
  await page.getByLabel("客户端名称").fill("测试");
  await button(page, "添加只读客户端").click();
}
async function lose(app) {
  const { page } = app;
  const dropped = app.dropNextReply("ai_create");
  await add(page);
  const { id } = await dropped;
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(config(page)).toHaveCount(0);
  await expect(page.getByLabel("客户端名称")).toHaveValue("测试");
  await expect(retry(page)).toBeEnabled();
  return id;
}
async function shown(page) {
  await expect(config(page)).toBeVisible();
  return config(page).locator("..").locator("strong small").innerText();
}

test("正常签发只显示一次，离开后重启仅保留客户端", async ({ app }) => {
  const { page } = app;
  await jump(page, "ai");
  await add(page);
  const id = await shown(page);
  expect(app.requests("ai_create")).toHaveLength(1);
  expect(
    await page.evaluate(() => {
      const token = JSON.parse(
        document.querySelector("textarea[readonly]").value,
      ).mcpServers.listcove.env.LISTCOVE_TOKEN;
      return ![sessionStorage, localStorage].some((store) =>
        JSON.stringify(store).includes(token),
      );
    }),
  ).toBe(true);
  await app.restart();
  await jump(page, "ai");
  await expect(page.locator("details.client")).toHaveCount(1);
  await expect(config(page)).toHaveCount(0);
  expect((await clients(app))[0].id).toBe(id);
});

test("发送前失败，原请求可以完成首次签发", async ({ app }) => {
  const { page } = app;
  await jump(page, "ai");
  app.failNextRead("ai_create");
  await add(page);
  await expect(retry(page)).toBeEnabled();
  expect(await clients(app)).toEqual([]);
  await retry(page).click();
  const id = await shown(page);
  const [first, again] = app.requests("ai_create");
  expect(first.request_id).toBeTruthy();
  expect(again).toEqual(first);
  await app.restart();
  expect((await clients(app)).map((c) => c.id)).toEqual([id]);
});

test(
  "提交后丢回执，重试保留唯一客户端并核对原 ID",
  { tag: "@required-client-retry" },
  async ({ app }) => {
    const { page } = app;
    await jump(page, "ai");
    const id = await lose(app);
    const replay = app.observeReply("ai_create");
    await retry(page).click();
    await replay;
    expect((await clients(app)).map((c) => c.id)).toEqual([id]);
    await expect(replace(page)).toBeEnabled();
    await expect(page.locator("strong small")).toHaveText(id);
    await expect(config(page)).toHaveCount(0);
    const calls = app.requests("ai_create");
    expect(calls).toHaveLength(2);
    expect(calls[0].request_id).toBeTruthy();
    expect(calls[0]).toEqual(calls[1]);
    await button(page, "保留现有客户端").click();
    await app.restart();
    expect(await clients(app)).toEqual([
      { id, name: "测试", list_ids: null, tools: [], revision: 0 },
    ]);
  },
);

test(
  "主动再次签发同名客户端使用独立请求",
  { tag: "@required-client-namesake" },
  async ({ app }) => {
    const { page } = app;
    await jump(page, "ai");
    await add(page);
    const a = await shown(page);
    await button(page, "完成并隐藏").click();
    const issued = app.observeReply("ai_create");
    await add(page);
    await issued;
    expect(await clients(app)).toHaveLength(2);
    const b = await shown(page);
    expect(a).not.toBe(b);
    const [first, second] = app.requests("ai_create");
    expect(second.request_id).not.toBe(first.request_id);
    await app.restart();
    expect((await clients(app)).map((c) => c.id).sort()).toEqual([a, b].sort());
  },
);

test("另一个窗口创建同名客户端，重启后仅替换丢回执的客户端", async ({
  app,
}) => {
  const { page } = app;
  const second = await app.openWindow();
  await jump(page, "ai");
  const original = await lose(app);
  await jump(second, "ai");
  await add(second);
  const other = await shown(second);
  await app.restart();
  await jump(page, "ai");
  await retry(page).click();
  await expect(page.locator("strong small")).toHaveText(original);
  await replace(page).click();
  const next = await shown(page);
  expect(next).not.toBe(original);
  expect((await clients(app)).map((c) => c.id).sort()).toEqual(
    [next, other].sort(),
  );
  await app.restart();
  expect((await clients(app)).map((c) => c.id).sort()).toEqual(
    [other, next].sort(),
  );
});

test("重复丢回执和再次提交旧替换请求都不复活旧客户端", async ({ app }) => {
  const { page } = app;
  await jump(page, "ai");
  const original = await lose(app);
  await retry(page).click();
  const dropped = app.dropNextReply("ai_create");
  await replace(page).click();
  const { id } = await dropped;
  expect(id).not.toBe(original);
  await retry(page).click();
  await expect(page.locator("strong small")).toHaveText(id);
  const [first, , third, fourth] = app.requests("ai_create");
  expect(third).toEqual(fourth);
  for (const req of [first, third]) {
    const result = await app.call("ai_create", req);
    expect(result.processed === true && !("token" in result)).toBe(true);
  }
  await app.restart();
  expect((await clients(app)).map((c) => c.id)).toEqual([id]);
});

test("另一窗口在替换请求送达前收窄权限，原授权保持不变", async ({ app }) => {
  const { page } = app;
  const second = await app.openWindow();
  await jump(page, "ai");
  const id = await lose(app);
  await retry(page).click();
  await expect(replace(page)).toBeEnabled();
  const hold = app.holdNextRequest("ai_create");
  try {
    await replace(page).click();
    await hold.received;
    await jump(second, "ai");
    const client = second.locator("details.client");
    await client.locator("summary").click();
    await client.getByLabel("允许访问所有清单").uncheck();
    await button(client, "保存授权").click();
    await expect.poll(async () => (await clients(app))[0].list_ids).toEqual([]);
  } finally {
    hold.release();
  }
  await expect(page.getByRole("alert")).toContainText("未重新签发");
  await expect(config(page)).toHaveCount(0);
  await app.restart();
  expect(await clients(app)).toEqual([
    { id, name: "测试", list_ids: [], tools: [], revision: 1 },
  ]);
});

test("撤销后重试原请求不会创建另一个客户端", async ({ app }) => {
  const { page } = app;
  await jump(page, "ai");
  const id = await lose(app);
  await app.call("ai_revoke", { id });
  await retry(page).click();
  await expect(page.getByText(/此客户端已撤销/)).toContainText(id);
  await expect(config(page)).toHaveCount(0);
  await expect(replace(page)).toHaveCount(0);
  await button(page, "关闭提示").click();
  await expect(button(page, "添加只读客户端")).toBeEnabled();
  await app.restart();
  expect(await clients(app)).toEqual([]);
});

test("丢回执后离页，权限已收窄时只可核对，保留后可主动添加", async ({
  app,
}) => {
  const { page } = app;
  await jump(page, "ai");
  const id = await lose(app);
  await jump(page, "all");
  await expect(page.locator("main h1")).toHaveText("全部任务");
  await app.call("ai_grant", { id, tools: [], list_ids: ["inbox"] });
  await jump(page, "ai");
  await retry(page).click();
  await expect(page.getByText(/权限已变更/)).toBeVisible();
  await expect(config(page)).toHaveCount(0);
  await expect(replace(page)).toHaveCount(0);
  await button(page, "保留现有客户端").click();
  await add(page);
  const fresh = await shown(page);
  expect(fresh).not.toBe(id);
  await app.restart();
  expect(await clients(app)).toEqual(
    expect.arrayContaining([
      { id, name: "测试", tools: [], list_ids: ["inbox"], revision: 1 },
      { id: fresh, name: "测试", tools: [], list_ids: null, revision: 0 },
    ]),
  );
});

test("签发回执晚于撤销，不展示失效配置", async ({ app }) => {
  const { page } = app;
  await jump(page, "ai");
  const hold = app.holdNextReply("ai_create");
  try {
    await add(page);
    const { id } = await hold.received;
    await app.call("ai_revoke", { id });
  } finally {
    hold.release();
  }
  await hold.delivered;
  await expect(page.getByText(/此客户端已撤销/)).toBeVisible();
  await expect(config(page)).toHaveCount(0);
  expect(await clients(app)).toEqual([]);
});

test("签发后核对读取失败，刷新只重读状态并展示首次配置", async ({ app }) => {
  const { page } = app;
  await jump(page, "ai");
  await expect(page.getByText(/服务可用/)).toBeVisible();
  app.failNextRead("ai_state");
  await add(page);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(config(page)).toHaveCount(0);
  await expect(button(page, "添加只读客户端")).toBeDisabled();
  await button(page, "刷新状态").click();
  const id = await shown(page);
  expect((await clients(app)).map((c) => c.id)).toEqual([id]);
  expect(app.requests("ai_create")).toHaveLength(1);
});

test("请求尚未送达时离页重试，旧请求晚到不影响首次取得的配置", async ({
  app,
}) => {
  const { page } = app;
  await jump(page, "ai");
  const hold = app.holdNextRequest("ai_create");
  let id;
  try {
    await add(page);
    await hold.received;
    await jump(page, "all");
    await expect(page.locator("main h1")).toHaveText("全部任务");
    await jump(page, "ai");
    await expect(page.locator("details.client")).toHaveCount(0);
    await retry(page).click();
    id = await shown(page);
  } finally {
    hold.release();
  }
  const replay = await hold.delivered;
  expect(
    replay.id === id && replay.processed === true && !("token" in replay),
  ).toBe(true);
  expect(await shown(page)).toBe(id);
  await app.restart();
  expect((await clients(app)).map((c) => c.id)).toEqual([id]);
});

for (const committed of [true, false]) {
  test(
    "撤销" +
      (committed
        ? "后丢回执，清除失效配置"
        : "前发送失败，保留仍有效的一次性配置"),
    async ({ app }) => {
      const { page } = app;
      await jump(page, "ai");
      await add(page);
      const id = await shown(page);
      const row = page.locator("details.client");
      await row.locator("summary").click();
      await button(row, "撤销客户端").click();
      const failure = committed
        ? app.dropNextReply("ai_revoke")
        : app.failNextRead("ai_revoke");
      await button(row, "确认撤销凭据").click();
      await failure;
      await expect(button(page, "刷新状态")).toBeEnabled();
      const active = (await clients(app)).some((client) => client.id === id);
      expect(active).toBe(!committed);
      expect(await config(page).isVisible()).toBe(active);
      expect(await row.count()).toBe(Number(active));
    },
  );
}

for (const scenario of ["已撤销", "未送达", "撤销其他客户端"]) {
  test(
    "撤销回执与读回同时失败，刷新核对目标 · " + scenario,
    async ({ app }) => {
      const { page } = app;
      const other = scenario === "撤销其他客户端";
      await jump(page, "ai");
      if (other) {
        await add(page);
        await shown(page);
        await button(page, "完成并隐藏").click();
      }
      await add(page);
      const id = await shown(page);
      const profile = await config(page).inputValue();
      const target = (await clients(app)).find((c) =>
        other ? c.id !== id : c.id === id,
      ).id;
      const row = page.locator("details.client").filter({ hasText: target });
      await row.locator("summary").click();
      await button(row, "撤销客户端").click();
      const committed = scenario !== "未送达";
      const fault = committed
        ? app.dropNextReply("ai_revoke")
        : app.failNextRead("ai_revoke");
      app.failNextRead("ai_state");
      await button(row, "确认撤销凭据").click();
      await fault;
      await expect(page.getByRole("alert")).toContainText("模拟读取失败");
      expect((await clients(app)).some((c) => c.id === target)).toBe(
        !committed,
      );
      expect(await config(page).isVisible()).toBe(other);
      await expect(row.getByText("授权待核对")).toBeVisible();
      await expect(button(row, "保存授权")).toBeDisabled();
      await expect(row.locator(".effective-grant")).toHaveCount(0);
      if (!other) await expect(page.getByText(/撤销结果待核对/)).toBeVisible();
      await expect(button(page, "添加只读客户端")).toBeDisabled();
      await button(page, "刷新状态").click();
      await expect(button(page, "刷新状态")).toBeEnabled();
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(page.getByText(/撤销结果待核对/)).toHaveCount(0);
      await expect(row).toHaveCount(Number(!committed));
      if (other || !committed) {
        expect(await shown(page)).toBe(id);
        expect((await config(page).inputValue()) === profile).toBe(true);
      } else {
        await expect(config(page)).toHaveCount(0);
        await expect(button(page, "添加只读客户端")).toBeEnabled();
      }
      expect(app.requests("ai_revoke")).toHaveLength(1);
    },
  );
}
