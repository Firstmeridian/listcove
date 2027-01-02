import { reviewedList, test, expect, jump } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const catalog = async ({ page }, label) => {
  await page.reload();
  await jump(page, "catalog");
  await button(page.locator("main .segmented"), label).click();
  return page.locator(".category-list");
};
const byId = async ({ call }, list) =>
  (await call("workspace_meta")).lists.find((l) => l.id === list.id);

for (const edited of [false, true])
  for (const moveHere of [true, false]) {
    test(
      "离线" +
        (moveHere ? "移组并收到改名" : "改名并收到移组") +
        (edited ? "，已有编辑" : "，首次编辑"),
      async ({ app }) => {
        const { call } = app;
        const from = await call("create_group", { name: "旧分组" }),
          to = await call("create_group", { name: "新分组" });
        let list = await call("create_list", {
          name: edited ? "草稿" : "原名称",
          group_id: edited ? null : from.id,
        });
        if (edited)
          list = await call("rename_list", {
            id: list.id,
            name: "原名称",
            group_id: from.id,
          });
        const task = await call("save_task", {
          task: { title: "随清单移动的任务", list_id: list.id },
        });
        const original = {
          id: list.id,
          name: list.name,
          group_id: list.group_id,
          expected_version: list.version,
        };
        // Include both fields on the peer, just as an older desktop caller would.
        await call("test_prepare_peer", [
          {
            op: "rename_list",
            input: {
              ...original,
              ...(moveHere ? { name: "新名称" } : { group_id: to.id }),
            },
          },
        ]);
        const rows = await catalog(app, "清单");
        await button(rows, "编辑分类").click();
        if (moveHere) await rows.getByRole("combobox").selectOption(to.id);
        else await rows.getByLabel("新名称").fill("新名称");
        await button(rows, "保存").click();
        await expect(button(rows, "编辑分类")).toBeVisible();
        await call("test_merge_peer");
        const merged = await byId(app, list);
        await call("test_merge_peer");
        await app.restart();
        expect(await byId(app, list)).toEqual(merged);
        expect(merged).toMatchObject({ name: "新名称", group_id: to.id });
        expect(merged.conflicts).toEqual({});
        for (const group of [from, to]) {
          const exported = await call("export_json", {
            scope: "group",
            group_id: group.id,
          });
          expect(exported.tasks.map((t) => t.id)).toEqual(
            group === from ? [] : [task.id],
          );
        }
        if (!edited)
          expect(app.requests("rename_list")).toEqual([
            {
              ...(await app.owner()),
              id: list.id,
              expected_version: list.version,
              expected_lists: {
                ...reviewedList(list).expected_lists,
                ...(moveHere && {
                  group: { id: to.id, name: to.name, label: to.name },
                }),
              },
              ...(moveHere ? { group_id: to.id } : { name: "新名称" }),
            },
          ]);
      },
    );
  }

for (const [kind, label] of [
  ["tag", "标签"],
  ["group", "分组"],
  ["list", "清单"],
])
  for (const lost of [false, true]) {
    test(
      "创建" +
        label +
        (lost ? "后回执丢失" : "前发送失败") +
        "，重试与同名新建分开",
      async ({ app }) => {
        const { page, call } = app;
        const field = kind + "s",
          op = "create_" + kind;
        const parent =
          kind === "list" ? await call("create_group", { name: "工作" }) : null;
        const rows = (await catalog(app, label))
          .locator(".line")
          .filter({ hasText: "整理" });
        const form = page.locator(".category-create");
        const input = form.getByLabel("新" + label + "名称");
        await input.fill("整理");
        if (parent) await form.getByRole("combobox").selectOption(parent.id);
        const first = lost ? app.dropNextReply(op) : app.failNextRead(op);
        await button(form, "创建").click();
        const receipt = await first;
        await expect(page.getByRole("alert")).toBeVisible();
        const read = app.observeReply("workspace_meta");
        await app.notify();
        await read;
        await expect(rows).toHaveCount(Number(lost));
        await expect(input).toHaveValue("整理");
        const again = app.observeReply(op);
        await form.getByRole("button", { name: /^(重试)?创建$/ }).click();
        const response = await again;
        if (lost) expect(response.id).toEqual(receipt.id);
        await expect(input).toHaveValue("");
        await expect(rows).toHaveCount(1);
        await input.fill("整理");
        const next = app.observeReply(op);
        await input.press("Enter");
        const other = await next;
        expect(response.id).not.toBe(other.id);
        const [original, replay, fresh] = app.requests(op);
        expect(replay).toEqual(original);
        if (lost) {
          expect(original.idempotency_key).toBeTruthy();
          expect(fresh.idempotency_key).not.toEqual(original.idempotency_key);
        }
        await app.restart();
        const stored = (await call("workspace_meta"))[field].filter(
          (t) => t.name === "整理",
        );
        expect(stored.map((t) => t.id).sort()).toEqual(
          [response.id, other.id].sort(),
        );
        if (parent)
          expect(stored.map((t) => t.group_id)).toEqual([parent.id, parent.id]);
      },
    );
  }

async function concurrentList(app) {
  const { call } = app;
  const left = await call("create_group", { name: "工作" });
  const right = await call("create_group", { name: "个人" });
  const list = await call("create_list", { name: "初始" });
  await call("test_prepare_peer", [
    {
      op: "rename_list",
      input: { id: list.id, name: "右", group_id: right.id },
    },
  ]);
  await call("rename_list", { id: list.id, name: "左", group_id: left.id });
  await call("test_merge_peer");
  return { list, left, right };
}

test("逐字段核对分类冲突，改名保留分组候选，旧确认不能覆盖后续调整", async ({
  app,
}) => {
  const { call, page } = app;
  const { list, left } = await concurrentList(app);
  const current = await byId(app, list);
  const rows = await catalog(app, "清单");
  const name = button(rows, "确认名称"),
    group = button(rows, "确认分组");
  await expect(name).toBeDisabled();
  await expect(group).toBeDisabled();
  await rows.getByRole("radio", { name: current.name, exact: true }).check();
  await name.click();
  await expect(name).toHaveCount(0);
  const afterName = await byId(app, list);
  expect(afterName.name).toBe(current.name);
  expect(afterName.conflicts).toEqual({ group_id: current.conflicts.group_id });
  await button(rows, "编辑分类").click();
  await expect(rows.getByRole("combobox")).toBeDisabled();
  await rows.getByLabel("新名称").fill("本地核对");
  await button(rows, "保存").click();
  // A conflict can reappear while the directory still has the previous
  // name. Make this decision on the post-rename row before changing it again.
  await expect(rows).toContainText("本地核对");
  await expect(group).toBeVisible();
  expect((await byId(app, list)).conflicts).toEqual(afterName.conflicts);
  await rows.getByRole("radio", { name: "工作" }).check();
  await expect(group).toBeEnabled();
  const newer = await call("rename_list", {
    id: list.id,
    name: "更新后的清单",
  });
  await group.click();
  await expect(page.getByRole("alert")).toContainText("分类已更改");
  await expect(rows).toContainText("更新后的清单");
  await expect(group).toBeDisabled();
  expect(await byId(app, list)).toEqual(newer);
  await rows.getByRole("radio", { name: "工作" }).check();
  await group.click();
  await expect(group).toHaveCount(0);
  await call("test_merge_peer");
  await app.restart();
  const final = await byId(app, list);
  expect(final.conflicts).toEqual({});
  expect(final).toMatchObject({ name: "更新后的清单", group_id: left.id });
});

test("并发分组全部失效后可明确选择无分组，真实同名选项可区分", async ({
  app,
}) => {
  const { page, call } = app;
  const { list, left, right } = await concurrentList(app);
  await call("create_group", { name: "无分组" });
  const rows = await catalog(app, "清单");
  const live = rows.getByRole("radio", { name: "工作" });
  await live.check();
  await call("delete_group", { id: left.id });
  await call("delete_group", { id: right.id });
  await app.notify();
  await expect(live).toHaveCount(0);
  await expect(button(rows, "确认分组")).toBeDisabled();
  await rows.getByRole("radio", { name: "无分组", exact: true }).check();
  await button(rows, "确认分组").click();
  await expect(button(rows, "确认分组")).toHaveCount(0);
  expect((await byId(app, list)).group_id).toBeNull();
  await expect(page.locator(".category-create option")).toHaveText([
    "无分组",
    /^无分组 · /,
  ]);
});

test("明确拒绝可直接更正，结果未知时放弃重试不会自动重新创建", async ({
  app,
}) => {
  const { page, call } = app;
  const rows = await catalog(app, "标签");
  const name = page.getByLabel("新标签名称");
  await name.fill("a".repeat(2049));
  await name.press("Enter");
  await expect(page.getByRole("alert")).toContainText("2048");
  await expect(name).toBeEnabled();
  await name.fill("更正");
  const result = app.dropNextReply("create_tag");
  await name.press("Enter");
  const original = await result;
  await expect(name).toBeDisabled();
  await button(page, "放弃重试").click();
  await expect(name).toBeEnabled();
  await expect(name).toHaveValue("");
  await expect(rows).toContainText("更正");
  await app.restart();
  expect((await call("workspace_meta")).tags).toEqual([original]);
});

test("清单创建后分组被删除，丢失的回执仍可确认且不会重新创建", async ({
  app,
}) => {
  const { page, call } = app;
  const group = await call("create_group", { name: "离线分组" });
  const rows = await catalog(app, "清单");
  const form = page.locator(".category-create");
  await form.getByRole("combobox").selectOption(group.id);
  const first = app.dropNextReply("create_list");
  await form.getByLabel("新清单名称").fill("日程");
  await button(form, "创建").click();
  const original = await first;
  await expect(button(form, "重试创建")).toBeEnabled();
  await call("delete_group", { id: group.id });
  await app.notify();
  await expect(
    form.getByRole("combobox").locator("option:checked"),
  ).toContainText("分组已删除");
  await button(form, "重试创建").click();
  await expect(form.getByLabel("新清单名称")).toHaveValue("");
  await expect(rows).toContainText("日程");
  await app.restart();
  const copies = (await call("workspace_meta")).lists.filter(
    (l) => l.name === "日程",
  );
  expect(copies).toEqual([original]);
});

test("确认期间分组候选改名，松开空格后必须重新选择", async ({ app }) => {
  const { page, call } = app;
  const { list, left } = await concurrentList(app);
  const rows = await catalog(app, "清单");
  await rows.getByRole("radio", { name: "工作", exact: true }).check();
  const confirm = button(rows, "确认分组");
  await confirm.focus();
  await page.keyboard.down("Space");
  try {
    await call("rename_group", { id: left.id, name: "旅行" });
    const update = app.observeReply("workspace_meta");
    await app.notify();
    await update;
    await expect(
      rows.getByRole("radio", { name: "旅行", exact: true }),
    ).toBeVisible();
  } finally {
    await page.keyboard.up("Space");
  }
  await expect(confirm).toBeDisabled();
  expect(app.requests("resolve_category")).toHaveLength(0);
  await rows.getByRole("radio", { name: "旅行", exact: true }).check();
  // A rename not yet seen by the UI must be caught in the write host.
  const pending = app.holdNextRequest("resolve_category");
  try {
    await confirm.click();
    await pending.received;
    await call("rename_group", { id: left.id, name: "差旅" });
  } finally {
    pending.release();
  }
  await expect(page.getByRole("alert")).toContainText("分类已更改");
  await expect(confirm).toBeDisabled();
  await rows.getByRole("radio", { name: "差旅", exact: true }).check();
  await confirm.click();
  await expect(confirm).toHaveCount(0);
  expect((await byId(app, list)).group_id).toBe(left.id);
});

for (const remove of [true, false]) {
  test(
    "分类操作在途出现同名清单 · " + (remove ? "删除" : "编辑"),
    async ({ app }) => {
      const { call, page } = app;
      const list = await call("create_list", { name: "旧清单" });
      const { id } = await call("save_task", {
        task: { title: "回执", list_id: list.id },
      });
      const rows = await catalog(app, "清单");
      const op = remove ? "delete_list" : "rename_list";
      const act = async (label) => {
        const row = rows.locator(":scope > .line").filter({ hasText: label });
        await button(row, remove ? "删除分类" : "编辑分类").click();
        if (!remove) await rows.getByLabel("新名称").fill("按此修改");
        await button(rows, remove ? "确认删除" : "保存").click();
      };
      const pending = app.holdNextRequest(op);
      await act(list.name);
      await pending.received;
      const other = await call("create_list", { name: list.name });
      pending.release();
      await expect(pending.delivered).rejects.toThrow("stale_version");
      await app.restart();
      expect((await byId(app, list)).version).toBe(list.version);
      await catalog(app, "清单");
      const saved = app.observeReply(op);
      await act("无分组 / 旧清单 · " + list.id.slice(0, 8));
      await saved;
      await app.restart();
      expect(await byId(app, list)).toMatchObject(
        remove ? { deleted: true } : { name: "按此修改" },
      );
      expect(await byId(app, other)).toMatchObject({
        name: list.name,
        deleted: false,
      });
      expect(!!(await call("get_task", { id })).unassigned).toBe(remove);
      expect(app.requests(op)).toHaveLength(2);
    },
  );
}

for (const create of [true, false])
  for (const scenario of ["在途交换", "只改无关组", "限定变化又撤回"]) {
    test(
      "清单明确选组 · " + (create ? "新建" : "移组") + " · " + scenario,
      async ({ app }) => {
        const { call, page } = app;
        const left = await call("create_group", { name: "工作" });
        const right = await call("create_group", { name: "个人" });
        const initial = create
          ? null
          : await call("create_list", { name: "项目" });
        const rows = await catalog(app, "清单");
        if (!create) await button(rows, "编辑分类").click();
        const form = create ? page.locator(".category-create") : rows;
        if (create) await form.getByLabel("新清单名称").fill("项目");
        const select = form.getByRole("combobox");
        await select.selectOption(left.id);
        const submit = button(form, create ? "创建" : "保存");
        const op = create ? "create_list" : "rename_list";
        const result = async () =>
          (await call("workspace_meta")).lists.filter((l) => l.name === "项目");
        const rejected = scenario !== "只改无关组";
        const observed = scenario === "限定变化又撤回";
        if (observed) {
          await submit.focus();
          await page.keyboard.down("Space");
          try {
            await call("rename_group", { id: right.id, name: "工作" });
            await app.notify();
            await expect(
              select.locator("option[value='" + left.id + "']"),
            ).toContainText("工作 · ");
            await call("rename_group", { id: right.id, name: "个人" });
            await app.notify();
            await expect(
              select.locator("option[value='" + left.id + "']"),
            ).toHaveText("工作");
          } finally {
            await page.keyboard.up("Space");
          }
        } else {
          const pending = app.holdNextRequest(op);
          try {
            await submit.click();
            await pending.received;
            if (rejected)
              await call("rename_group", { id: left.id, name: "个人" });
            await call("rename_group", {
              id: right.id,
              name: rejected ? "工作" : "其他",
            });
          } finally {
            pending.release();
          }
          if (rejected) {
            await expect(pending.delivered).rejects.toThrow("stale_version");
            await expect(page.getByRole("alert")).toContainText("分类已更改");
          } else await pending.delivered;
        }
        if (rejected) {
          expect(app.requests(op)).toHaveLength(Number(!observed));
          expect(await result()).toEqual(initial ? [initial] : []);
          if (create)
            await expect(form.getByLabel("新清单名称")).toHaveValue("项目");
          await expect(select.locator("option:checked")).toContainText(
            "重新选择",
          );
          await expect(submit).toBeDisabled();
          await select.selectOption({ label: "工作" });
          const saved = app.observeReply(op);
          await submit.click();
          await saved;
        }
        await app.restart();
        const stored = await result();
        expect(stored).toHaveLength(1);
        expect(stored[0].group_id).toBe(
          scenario === "在途交换" ? right.id : left.id,
        );
        if (initial) expect(stored[0].id).toBe(initial.id);
        expect(app.requests(op)).toHaveLength(
          1 + Number(scenario === "在途交换"),
        );
      },
    );
  }

test("清单明确选组 · 分组冲突在途新增同名候选", async ({ app }) => {
  const { call } = app;
  const { left, list } = await concurrentList(app);
  const rows = await catalog(app, "清单");
  await rows.getByRole("radio", { name: "工作", exact: true }).check();
  const confirm = button(rows, "确认分组");
  const pending = app.holdNextRequest("resolve_category");
  try {
    await confirm.click();
    await pending.received;
    await call("create_group", { name: "工作" });
  } finally {
    pending.release();
  }
  await expect(pending.delivered).rejects.toThrow("stale_version");
  expect((await byId(app, list)).conflicts.group_id).toContain(left.id);
  await expect(confirm).toBeDisabled();
  await rows
    .getByRole("radio", { name: "工作 · " + left.id.slice(0, 8), exact: true })
    .check();
  await confirm.click();
  await expect(confirm).toHaveCount(0);
  await app.restart();
  const stored = await byId(app, list);
  expect(stored.group_id).toBe(left.id);
  expect(stored.conflicts).not.toHaveProperty("group_id");
  expect(app.requests("resolve_category")).toHaveLength(2);
});

for (const remove of [false, true]) {
  test(
    "按住分类入口时新增同名清单 · " + (remove ? "删除" : "编辑"),
    async ({ app }) => {
      const { page, call } = app;
      const list = await call("create_list", { name: "项目" });
      const rows = await catalog(app, "清单");
      const action = remove ? "删除分类" : "编辑分类";
      const op = remove ? "delete_list" : "rename_list";
      const confirm = button(rows, remove ? "确认删除" : "保存");
      await button(rows, action).focus();
      await page.keyboard.down("Space");
      const other = await call("create_list", { name: "项目" });
      const row = rows
        .locator(":scope > .line")
        .filter({ hasText: "项目 · " + list.id.slice(0, 8) });
      try {
        await app.notify();
        await expect(row).toBeVisible();
      } finally {
        await page.keyboard.up("Space");
      }
      expect(await confirm.count()).toBe(0);
      expect(app.requests(op)).toHaveLength(0);
      await button(row, action).click();
      if (!remove) await rows.getByLabel("新名称").fill("重新核对");
      const saved = app.observeReply(op);
      await confirm.click();
      await saved;
      await app.restart();
      expect(await byId(app, list)).toMatchObject(
        remove ? { deleted: true } : { name: "重新核对" },
      );
      expect(await byId(app, other)).toMatchObject({
        deleted: false,
        name: "项目",
      });
      expect(app.requests(op)).toHaveLength(1);
    },
  );
}
