import { join } from "node:path";
import { test, expect, hold, jump } from "./fixture.mjs";

const tabs = { tag: "标签", list: "清单", group: "分组" };
const button = (root, name) => root.getByRole("button", { name, exact: true });
const tab = (page, kind) =>
  button(page.locator("main .segmented"), tabs[kind]).click();
const createForm = (page) => {
  const form = page.locator(".category-create");
  return {
    form,
    name: form.getByRole("textbox"),
    group: form.getByRole("combobox"),
    retry: button(form, "重试创建"),
  };
};
const stored = async (app, kind, name) =>
  (await app.call("workspace_meta"))[kind + "s"].filter(
    (row) => row.name === name,
  );
const saved = (page) => page.getByText("本机已保存", { exact: true });

// Corrupt exactly one renderer reply. The unmodified Rust receipt and
// persisted row are independent controls, even when the browser sees null.
async function corrupt(page, op, mode) {
  await page.evaluate(
    ([op, mode]) => {
      const original = window.listcoveTestTransport;
      window.listcoveTestTransport = async (cmd, args) => {
        if (cmd !== "dispatch" || args.op !== op) return original(cmd, args);
        window.listcoveTestTransport = original;
        if (mode === "未送达") return { result: null };
        const reply = await original(cmd, args);
        if (mode === "空回执") reply.result = null;
        if (mode === "缺字段") reply.result = {};
        if (mode === "错名") reply.result.name += "x";
        if (mode === "错组") reply.result.group_id = null;
        if (mode === "空版本") reply.result.version = "";
        if (mode === "无身份") delete reply.result.id;
        return reply;
      };
    },
    [op, mode],
  );
}

for (const [kind, mode] of [
  ["tag", "空回执"],
  ["list", "缺字段"],
  ["group", "错名"],
  ["list", "错组"],
  ["tag", "空版本"],
  ["group", "无身份"],
  ["tag", "未送达"],
]) {
  test("分类创建回执 · " + tabs[kind] + " · " + mode, async ({ app }) => {
    const { page, call } = app;
    const parent =
      kind === "list" ? await call("create_group", { name: "原分组" }) : null;
    const op = "create_" + kind;
    await page.reload();
    await jump(page, "catalog");
    await tab(page, kind);
    const { name, group, retry, form } = createForm(page);
    await name.fill("交付  核对");
    if (parent) await group.selectOption(parent.id);
    await corrupt(page, op, mode);
    await name.press("Enter");
    await expect(retry).toBeEnabled();
    await expect(form.getByRole("alert")).toContainText("创建结果尚未确认");
    await expect(name).toHaveValue("交付  核对");
    await expect(saved(page)).toHaveCount(0);
    const initial = await stored(app, kind, "交付  核对");
    expect(initial).toHaveLength(mode === "未送达" ? 0 : 1);
    await jump(page, "settings");
    await jump(page, "catalog");
    await expect(name).toHaveAccessibleName("新" + tabs[kind] + "名称");
    await expect(name).toBeDisabled();
    await expect(name).toHaveValue("交付  核对");
    if (parent) await expect(group).toHaveValue(parent.id);
    const done = app.observeReply(op);
    await retry.click();
    const recovered = await done;
    if (initial.length) expect(recovered.id).toBe(initial[0].id);
    await expect(name).toHaveValue("");
    await expect(saved(page)).toBeVisible();
    const requests = app.requests(op);
    expect(requests).toHaveLength(initial.length + 1);
    expect(requests[0].idempotency_key).toBeTruthy();
    expect(requests.at(-1)).toEqual(requests[0]);
    await app.restart();
    expect(await stored(app, kind, "交付  核对")).toEqual([recovered]);
  });
}

test("创建未送达时离开再返回 · 防止重发，其他分类和后续主动同名创建可用", async ({
  app,
}) => {
  const { page } = app,
    { name, form } = createForm(page);
  await jump(page, "catalog");
  const gate = app.holdNextRequest("create_tag");
  try {
    await name.fill("重名");
    await name.press("Enter");
    await gate.received;
    await jump(page, "all");
    await jump(page, "catalog");
    await expect(name).toBeDisabled();
    await expect(name).toHaveValue("重名");
    // Native submission and the primary button both point at a busy slot.
    await form.evaluate((node) => node.requestSubmit());
    expect(app.requests("create_tag")).toHaveLength(1);
    await tab(page, "group");
    await expect(
      button(page.locator("main .segmented"), "标签"),
    ).toHaveAccessibleDescription("正在创建…");
    await name.fill("独立请求");
    const other = app.observeReply("create_group");
    await name.press("Enter");
    await other;
    await expect(name).toHaveValue("");
    await name.fill("分组草稿");
  } finally {
    gate.release();
  }
  const first = await gate.delivered;
  await expect(name).toHaveValue("分组草稿");
  await tab(page, "tag");
  await expect(name).toHaveValue("");
  await name.fill("重名");
  const next = app.observeReply("create_tag");
  await name.press("Enter");
  const second = await next;
  const requests = app.requests("create_tag");
  expect(requests).toHaveLength(2);
  expect(requests[1].idempotency_key).not.toBe(requests[0].idempotency_key);
  expect(second.id).not.toBe(first.id);
  await app.restart();
  expect((await stored(app, "tag", "重名")).map((r) => r.id).sort()).toEqual(
    [first.id, second.id].sort(),
  );
  expect(await stored(app, "group", "独立请求")).toHaveLength(1);
});

test("两个分类同名请求待核对 · 按下后换页签不放弃另一请求，分别按原键重放", async ({
  app,
}) => {
  const { page } = app,
    { name, form, retry } = createForm(page);
  await jump(page, "catalog");
  const savedIds = new Map();
  for (const kind of ["tag", "group"]) {
    await tab(page, kind);
    await name.fill("双份");
    const first = app.dropNextReply("create_" + kind);
    await name.press("Enter");
    savedIds.set(kind, (await first).id);
    await expect(retry).toBeEnabled();
  }
  const release = await hold(page, button(form, "放弃重试"), true);
  try {
    // An assistive activation can change the tab without moving focus.
    await button(page.locator("main .segmented"), "标签").evaluate((el) =>
      el.click(),
    );
    await expect(name).toHaveAccessibleName("新标签名称");
  } finally {
    await release();
  }
  await expect(retry).toBeEnabled();
  await jump(page, "settings");
  await jump(page, "catalog");
  for (const kind of ["group", "tag"]) {
    await tab(page, kind);
    await expect(name).toHaveValue("双份");
    const op = "create_" + kind;
    const replay = app.observeReply(op);
    await retry.click();
    expect((await replay).id).toBe(savedIds.get(kind));
    const requests = app.requests(op);
    expect(requests).toEqual([requests[0], requests[0]]);
  }
  await app.restart();
  for (const [kind, id] of savedIds)
    expect(await stored(app, kind, "双份")).toMatchObject([{ id }]);
});

test("清单回执在分类页卸载后损坏 · 原分组已删、清单已改名仍按原键取回", async ({
  app,
}) => {
  const { page, call } = app;
  const parent = await call("create_group", { name: "原分组" });
  await page.reload();
  await jump(page, "catalog");
  await tab(page, "list");
  const { name, group, retry } = createForm(page);
  await name.fill("清单草稿");
  await group.selectOption(parent.id);
  await corrupt(page, "create_list", "空回执");
  const gate = app.holdNextReply("create_list");
  let first;
  try {
    await name.press("Enter");
    first = await gate.received;
    await jump(page, "settings");
    await call("delete_group", { id: parent.id });
    await call("rename_list", { id: first.id, name: "现在的名称" });
  } finally {
    gate.release();
  }
  await gate.delivered;
  await jump(page, "catalog");
  await expect(name).toHaveValue("清单草稿");
  await expect(group.locator("option:checked")).toContainText("分组已删除");
  await expect(retry).toBeEnabled();
  const done = app.observeReply("create_list");
  await retry.click();
  expect(await done).toEqual(first);
  await expect(name).toHaveValue("");
  const requests = app.requests("create_list");
  expect(requests).toEqual([requests[0], requests[0]]);
  await app.restart();
  expect(await stored(app, "list", "清单草稿")).toHaveLength(0);
  expect(await stored(app, "list", "现在的名称")).toMatchObject([
    { id: first.id },
  ]);
});

test("新建清单离页后原分组改名被明确拒绝，带回输入并按新选择提交", async ({
  app,
}) => {
  const { page, call } = app,
    { name, group, form } = createForm(page);
  const parent = await call("create_group", { name: "旧名称" });
  await page.reload();
  await jump(page, "catalog");
  await tab(page, "list");
  await name.fill("清单草稿");
  await group.selectOption(parent.id);
  const gate = app.holdNextRequest("create_list");
  try {
    await name.press("Enter");
    await gate.received;
    await jump(page, "settings");
    await call("rename_group", { id: parent.id, name: "新名称" });
  } finally {
    gate.release();
  }
  await expect(gate.delivered).rejects.toThrow("stale_version");
  await jump(page, "catalog");
  await expect(name).toHaveValue("清单草稿");
  await expect(name).toBeEnabled();
  await expect(group.locator("option:checked")).toContainText("重新选择");
  await expect(button(form, "创建")).toBeDisabled();
  expect(await stored(app, "list", "清单草稿")).toHaveLength(0);
  await group.selectOption({ label: "新名称" });
  const done = app.observeReply("create_list");
  await button(form, "创建").click();
  const created = await done;
  expect(created.group_id).toBe(parent.id);
  await app.restart();
  expect(await stored(app, "list", "清单草稿")).toEqual([created]);
});

for (const sameRevision of [false, true]) {
  test(
    "拒绝所选分组后不可重交旧选择 · " +
      (sameRevision ? "已提前刷新，失败后同修订重读" : "等到新目录再允许重选"),
    async ({ app }) => {
      const { page, call } = app;
      const parent = await call("create_group", { name: "旧组" });
      await page.reload();
      await jump(page, "catalog");
      await tab(page, "list");
      const { name, group, form } = createForm(page);
      const create = button(form, "创建");
      await name.fill("原输入");
      await group.selectOption(parent.id);
      const held = app.holdNextRequest("create_list");
      let revision;
      try {
        await create.click();
        await held.received;
        await call("rename_group", { id: parent.id, name: "新组" });
        revision = (await call("workspace_meta")).revision;
        if (sameRevision) {
          // The old write is already doomed. Even if the resulting revision
          // has been shown, only a fresh read can settle the subsequent refusal.
          const early = app.observeReply("workspace_meta");
          await app.notify();
          expect((await early).revision).toBe(revision);
          await expect(
            group.locator('option[value="' + parent.id + '"]'),
          ).toHaveText("新组");
          app.failNextRead("workspace_meta");
        }
      } catch (error) {
        held.release();
        throw error;
      }
      const read = app.holdNextReply("workspace_meta");
      try {
        held.release();
        await expect(held.delivered).rejects.toThrow("stale_version");
        if (sameRevision) {
          const retry = button(page, "重试");
          await expect(retry).toBeEnabled();
          await expect(group).toBeDisabled();
          await expect(name).toHaveValue("原输入");
          await retry.click();
        }
        expect((await read.received).revision).toBe(revision);
        await expect(group).toBeDisabled();
        await expect(group.locator("option:checked")).toContainText("等待刷新");
        await expect(create).toBeDisabled();
        await form.evaluate((node) => node.requestSubmit());
        expect(app.requests("create_list")).toHaveLength(1);
      } finally {
        read.release();
      }
      await read.delivered;
      await expect(group).toBeEnabled();
      await expect(group.locator("option:checked")).toContainText("重新选择");
      await expect(create).toBeDisabled();
      await expect(name).toHaveValue("原输入");
      await group.selectOption({ label: "新组" });
      const done = app.observeReply("create_list");
      await create.click();
      const result = await done;
      expect(app.requests("create_list")).toHaveLength(2);
      await app.restart();
      expect(await stored(app, "list", "原输入")).toMatchObject([
        { id: result.id, group_id: parent.id },
      ]);
    },
  );
}

for (const sameId of [false, true]) {
  test(
    "分类创建回执迟到 · " + (sameId ? "原库换写入者" : "切库"),
    async ({ app }) => {
      const path = join(app.directory, "initial.lcb");
      if (sameId) await app.call("backup", { path });
      const page = await app.openWindow();
      try {
        const { name } = createForm(page);
        await jump(page, "catalog");
        await name.fill("仅旧库");
        const owner = await app.owner(),
          gate = app.holdNextReply("create_tag", () => true, page);
        try {
          await name.press("Enter");
          await gate.received;
          await app.restart(true, { keepOtherWindows: true });
          if (sameId) await app.call("restore_backup", { path });
          const now = await app.owner();
          expect(
            now.expected_workspace_id === owner.expected_workspace_id,
          ).toBe(sameId);
          expect(now.expected_writer_id).not.toBe(owner.expected_writer_id);
          const read = app.observeReply("workspace_meta", () => true, page);
          await app.notify(page);
          await read;
          await expect(name).toBeEnabled();
          await name.fill("新草稿");
        } finally {
          gate.release();
        }
        await gate.delivered;
        // Delivery is acknowledged after two renderer frames. A retrying
        // negative assertion could merely wait out the wrong success toast.
        expect(await saved(page).isVisible()).toBe(false);
        await expect(name).toHaveValue("新草稿");
        expect(await stored(app, "tag", "仅旧库")).toHaveLength(0);
        const done = app.observeReply("create_tag", () => true, page);
        await name.press("Enter");
        const created = await done;
        await expect(saved(page)).toBeVisible();
        expect(await stored(app, "tag", "新草稿")).toEqual([created]);
      } finally {
        await page.close();
      }
    },
  );
}
test("原始名称回执按 Rust 裁剪边界空白，保留字面 BOM 和内部空格", async ({
  app,
}) => {
  const { page } = app,
    { name } = createForm(page);
  await jump(page, "catalog");
  const original = "\uFEFF项目  核对\uFEFF";
  await name.fill("\u0085" + original + "\u3000");
  const done = app.observeReply("create_tag");
  await name.press("Enter");
  expect((await done).name).toEqual(original);
  await expect(name).toHaveValue("");
  await expect(saved(page)).toBeVisible();
  expect(app.requests("create_tag")).toHaveLength(1);
  await app.restart();
  expect(await stored(app, "tag", original)).toHaveLength(1);
});
