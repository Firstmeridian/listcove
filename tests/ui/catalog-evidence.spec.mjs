import { join } from "node:path";
import { test, expect, jump, hold, quick, startHost } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const names = { tag: "标签", group: "分组", list: "清单" };
const code = (item) => item.id.slice(0, 8);
const short = (item) => item.name + " · " + code(item);
const get = async (app, kind, id) =>
  (await app.call("workspace_meta"))[kind + "s"].find((item) => item.id === id);
async function catalog(page, kind) {
  await page.reload();
  await jump(page, "catalog");
  await button(page.locator("main .segmented"), names[kind]).click();
  return page.locator(".category-list");
}

async function conflicting(app, kind, values) {
  const { call } = app;
  const { id } = await call("create_" + kind, { name: "初始" });
  const op = "rename_" + kind;
  await call("test_prepare_peer", [{ op, input: { id, name: values[0] } }]);
  await call(op, { id, name: values[1] });
  await call("test_merge_peer");
  const item = await get(app, kind, id);
  expect(item.conflicts.name.slice().sort()).toEqual(values.slice().sort());
  return item;
}

for (const kind of ["tag", "group"]) {
  for (const [action, change, when] of [
    ["删除", "同名新增", "首次按下"],
    ["改名", "同名新增", "首次按下"],
    ["删除", "同名消失", "确认按下"],
    ["删除", "限定被占用", "确认按下"],
    ["删除", "同名新增", "请求在途"],
    ["改名", "变更后恢复", "确认按下"],
    ["改名", "限定被占用", "请求在途"],
    ["改名", "同名消失", "请求在途"],
    ["解决", "变更后恢复", "确认按下"],
    ["解决", "同名新增", "请求在途"],
    ["解决", "同名消失", "确认按下"],
    ["改名", "无关新增", "确认按下"],
    ["解决", "无关新增", "请求在途"],
  ]) {
    test(
      names[kind] + action + " · " + when + " · " + change,
      async ({ app }) => {
        const { page, call } = app;
        const remove = action === "删除",
          resolve = action === "解决";
        const first = when === "首次按下",
          flight = when === "请求在途";
        const rejected = change !== "无关新增",
          duplicate = change === "同名消失" || change === "限定被占用";
        const create = (name) => call("create_" + kind, { name });
        const item = resolve
          ? await conflicting(app, kind, ["工作", "差旅"])
          : await create("工作");
        const other = duplicate ? await create(item.name) : null;
        const assigned =
          kind === "group"
            ? await call("create_list", { name: "计划", group_id: item.id })
            : null;
        if (assigned) await call("create_list", { name: assigned.name });
        const task = await call("save_task", {
          task: {
            title: "复核",
            ...(assigned ? { list_id: assigned.id } : { tag_ids: [item.id] }),
          },
        });
        const read = () =>
          call("get_task", { id: task.id, include_list: true });
        const history = () => call("history", { id: task.id });
        const beforeHistory = await history();
        const rows = await catalog(page, kind);
        const row = (text) =>
          rows.locator(":scope > .line").filter({
            has: page.locator("span.inline").filter({
              hasText: new RegExp(
                "^\\s*" + text + "\\s*(?:\\d+|—)\\s*(项任务|个清单)$",
              ),
            }),
          });
        const start = (text) =>
          button(row(text), remove ? "删除分类" : "编辑分类");
        const confirm = button(
          rows,
          remove ? "确认删除" : resolve ? "确认名称" : "保存",
        );
        const draft = rows.getByLabel("新名称");
        const chosen = resolve
          ? item.conflicts.name.find((x) => x !== item.name)
          : "新工作";
        const radio = rows.getByRole("radio", { name: chosen, exact: true });
        const op = resolve
          ? "resolve_category"
          : (remove ? "delete_" : "rename_") + kind;
        const choose = async (text) => {
          // A rejection is delivered before the replacement directory.
          // Resolve the new target only once its exact label is on screen.
          await expect(row(text)).toBeVisible();
          if (resolve) return radio.check();
          await start(text).click();
          if (!remove) await draft.fill(chosen);
        };
        const label = duplicate ? short(item) : item.name;
        if (!first) await choose(label);
        const gate = flight ? app.holdNextRequest(op) : undefined;
        const release = await hold(page, first ? start(label) : confirm, true);
        if (flight) {
          await release();
          await gate.received;
        }
        let sibling,
          revision,
          latestLabel = item.name;
        try {
          if (change === "同名消失")
            sibling = await call("delete_" + kind, { id: other.id });
          else {
            sibling = await create(
              change === "限定被占用"
                ? short(item)
                : rejected
                  ? item.name
                  : "无关",
            );
            if (rejected)
              latestLabel =
                change === "限定被占用"
                  ? item.name + " · " + item.id
                  : short(item);
          }
          if (!flight) {
            await app.notify();
            await expect(rows.locator(":scope > .line")).toHaveCount(
              duplicate ? (sibling.deleted ? 1 : 3) : 2,
            );
            if (change === "变更后恢复") {
              sibling = await call("rename_" + kind, {
                id: sibling.id,
                name: "个人",
              });
              latestLabel = item.name;
              await app.notify();
              await expect(row("个人")).toBeVisible();
            }
          }
          revision = (await call("workspace_meta")).revision;
        } finally {
          if (gate) gate.release();
          else await release();
        }
        if (rejected) {
          if (gate)
            await expect(gate.delivered).rejects.toThrow("stale_version");
          expect(app.requests(op)).toHaveLength(Number(flight));
          await expect(
            page
              .locator('main :is([role="alert"],[role="status"])')
              .filter({ hasText: /核对|更改/ })
              .first(),
          ).toBeVisible();
          expect((await call("workspace_meta")).revision).toEqual(revision);
          expect(await get(app, kind, item.id)).toEqual(item);
          expect(await history()).toEqual(beforeHistory);
          const current = await read();
          if (assigned)
            expect(current.active_list.qualifiers["zh-CN"].label).toBe(
              latestLabel + " / 计划",
            );
          else expect(current.tag_ids).toEqual([item.id]);
          if (resolve) {
            await expect(confirm).toBeDisabled();
            await expect(radio).not.toBeChecked();
          } else if (first || remove) await expect(confirm).toHaveCount(0);
          else {
            await expect(draft).toHaveValue(chosen);
            if (flight) await button(rows, "取消").click();
            else {
              await button(rows, "核对并继续").click();
              await expect(draft).toHaveValue(chosen);
            }
          }
          if (first || remove || resolve || flight) await choose(latestLabel);
          const saved = app.observeReply(op);
          await confirm.click();
          await saved;
        } else if (gate) await gate.delivered;
        else await expect(row(chosen)).toBeVisible();
        expect(app.requests(op)).toHaveLength(1 + Number(flight && rejected));
        expect(app.requests(op).at(-1)).toMatchObject({
          id: item.id,
          expected_version: item.version,
        });
        await app.restart();
        expect(await get(app, kind, sibling.id)).toEqual(sibling);
        if (other && other.id !== sibling.id)
          expect(await get(app, kind, other.id)).toEqual(other);
        const after = await get(app, kind, item.id);
        expect(after).toMatchObject(
          remove ? { deleted: true } : { name: chosen, conflicts: {} },
        );
        const saved = await read();
        expect(saved.id).toBe(task.id);
        expect(saved.version).toBe(task.version);
        if (assigned)
          expect(saved.active_list.qualifiers["zh-CN"].label).toBe(
            remove ? "无分组 / 计划 · " + code(assigned) : chosen + " / 计划",
          );
        else expect(saved.tag_ids).toEqual(remove ? [] : [item.id]);
      },
    );
  }
}

for (const changed of [false, true]) {
  test(
    "分类入口按下后行发生位移 · " + (changed ? "同名限定改变" : "无关新增"),
    async ({ app }) => {
      const { page, call } = app;
      // Reveal the preceding row deterministically; the mouse stays still.
      const a = await call("create_tag", { name: "目标" });
      const b = await call("create_tag", { name: "其他" });
      const [earlier, later] = a.id < b.id ? [a, b] : [b, a];
      const target = await call("rename_tag", { id: later.id, name: "目标一" });
      await call("rename_tag", { id: earlier.id, name: "无关" });
      const rows = await catalog(page, "tag");
      await page.getByLabel("搜索标签").fill("目标");
      const edit = button(rows, "编辑分类");
      await expect(edit).toHaveCount(1);
      const release = await hold(page, edit);
      try {
        await call("rename_tag", {
          id: earlier.id,
          name: changed ? target.name : "目标二",
        });
        await app.notify();
        await expect(edit).toHaveCount(2);
      } finally {
        await release();
      }
      expect(app.requests("rename_tag")).toHaveLength(0);
      await expect(rows.getByLabel("新名称")).toHaveCount(0);
      expect(await page.getByText(/操作期间内容已更新/).count()).toBe(
        Number(changed),
      );
      const fresh = rows
        .locator(".line")
        .filter({ hasText: changed ? code(target) : target.name });
      await button(fresh, "编辑分类").click();
      await rows.getByLabel("新名称").fill("已核对");
      await button(rows, "保存").click();
      await expect(rows.getByLabel("新名称")).toHaveCount(0);
      await app.restart();
      expect((await get(app, "tag", target.id)).name).toBe("已核对");
      expect(app.requests("rename_tag")).toHaveLength(1);
    },
  );
}

for (const sameCount of [false, true])
  test(
    "三方改名按后续字符核对原值再合并 · " +
      (sameCount ? "数量相同" : "数量不同"),
    async ({ app }) => {
      const { call, page } = app;
      const host = startHost(join(app.directory, "same-prefix"));
      const peer = host.command;
      try {
        for (const run of [call, peer])
          await run("sync_auto", { enabled: false });
        const { id } = await call("create_tag", { name: "原名" });
        const { invitation } = await call("sync_invite");
        const request = {
          invitation,
          expected_workspace_id: (await peer("workspace_meta")).workspace_id,
        };
        expect((await peer("sync_join", request)).status).toBe("pending");
        const { pending } = await call("sync_status");
        await call("sync_confirm", pending[0]);
        expect((await peer("sync_join", request)).status).toBe("paired");
        // Each replica renames the same tag before seeing either of the others.
        const other = sameCount ? "收件\u200b箱\u200b" : "收件\u200b箱",
          two = "收件\u200b\u200b箱";
        await call("test_prepare_peer", [
          { op: "rename_tag", input: { id, name: other } },
        ]);
        await call("rename_tag", { id, name: "收件箱" });
        await peer("rename_tag", { id, name: two });
        await call("test_merge_peer");
        await peer("sync_now");
        const values = (await get(app, "tag", id)).conflicts.name;
        expect(values.slice().sort()).toEqual(["收件箱", other, two].sort());
        const rows = await catalog(page, "tag");
        const conflict = rows.locator("fieldset.conflict");
        const choices = conflict.locator("label");
        await expect(choices).toHaveCount(3);
        const shown = await choices.allInnerTexts();
        expect(shown.filter((s) => s.includes("2 个零宽空格"))).toHaveLength(
          sameCount ? 2 : 1,
        );
        if (sameCount) expect(shown.join(" ")).toContain("第 4 位 U+200B");
        await conflict.locator("summary").click();
        const details = await conflict.locator("details p").allTextContents();
        expect(details.find((x) => x.startsWith(two))).toContain(
          "第 4 位 U+200B",
        );
        expect(details.find((x) => x.startsWith(other))).toContain(
          "第 4 位 U+7BB1",
        );
        await choices
          .filter({ hasText: sameCount ? "第 4 位 U+200B" : "2 个零宽空格" })
          .click();
        const accepted = app.observeReply("resolve_category");
        await button(rows, "确认名称").click();
        await accepted;
        expect(
          app.requests("resolve_category").map((r) => r.candidate),
        ).toEqual([two]);
        await peer("sync_now");
        expect(
          (await peer("workspace_meta")).tags.find((t) => t.id === id),
        ).toMatchObject({ name: two, conflicts: {} });
        await app.restart();
        expect(await get(app, "tag", id)).toMatchObject({
          name: two,
          conflicts: {},
        });
      } finally {
        await host.stop();
      }
    },
  );

const fold = (s) => s.normalize("NFC").replace(/\s+/gu, " ").trim();
for (const kind of ["tag", "list", "group"])
  for (const [name, values] of [
    ["空格", ["客户  一", "客户 一"]],
    ["规范等价", ["Cafe\u0301", "Café"]],
    ["零宽", ["客户\u200b一", "客户一"]],
    ["不同", ["客户一", "客户二"]],
  ]) {
    test(
      names[kind] + "名称冲突 · " + name + " · 选择原文并再次合并",
      async ({ app }) => {
        const item = await conflicting(app, kind, values);
        const rows = await catalog(app.page, kind);
        const options = rows.locator("fieldset.conflict label");
        await expect(options).toHaveCount(2);
        const shown = (await options.allInnerTexts()).map(fold);
        expect(new Set(shown).size).toBe(2);
        if (name === "不同")
          expect(shown.slice().sort()).toEqual(values.slice().sort());
        else {
          const description = shown.join(" ");
          expect(description).not.toContain("U+");
          if (name === "空格") {
            expect(description).toContain("1 个空格");
            expect(description).toContain("2 个空格");
          } else if (name === "规范等价") {
            expect(description).toContain("单个字符");
            expect(description).toContain("组合字符");
          } else expect(description).toContain("零宽空格");
          const details = rows.locator("fieldset.conflict details");
          await details.locator("summary").press("Enter");
          await expect(details).toContainText("第 ");
          await expect(details).toContainText("U+");
        }
        for (const label of await options.allInnerTexts())
          await expect(
            rows.getByRole("radio", {
              name: label,
              exact: true,
            }),
          ).toHaveCount(1);
        const labels = await options.allTextContents();
        const selected = name === "空格" ? 1 : 0;
        const raw = item.conflicts.name[selected];
        expect(labels[selected]).toContain(raw);
        await options.nth(selected).getByRole("radio").press("Space");
        const result = app.observeReply("resolve_category");
        await button(rows, "确认名称").click();
        await result;
        expect(app.requests("resolve_category")).toHaveLength(1);
        expect(app.requests("resolve_category")[0].candidate).toBe(raw);
        await app.call("test_merge_peer");
        await app.restart();
        expect(await get(app, kind, item.id)).toMatchObject({
          name: raw,
          conflicts: {},
        });
      },
    );
  }

for (const kind of ["tag", "group", "list"]) {
  test(
    names[kind] + "分类搜索保留全部等价选项，原始 ID 仍可单独使用",
    async ({ app }) => {
      const { page, call } = app;
      const values = ["Café 一", "Cafe\u0301  一"];
      const [one, two] = await Promise.all(
        values.map((name) => call("create_" + kind, { name })),
      );
      await call("create_" + kind, { name: "Café 二" });
      const rows = await catalog(page, kind);
      const search = page.getByLabel("搜索" + names[kind]);
      for (const q of values) {
        await search.fill(q);
        expect(await rows.locator(":scope > .line").count()).toBe(2);
        await expect(rows).toContainText(code(one));
        await expect(rows).toContainText(code(two));
      }
      if (kind === "group") return;
      await jump(page, "all");
      const form = quick(page);
      await form.getByLabel("添加待办").fill("选项复核");
      await button(form, kind === "tag" ? "标签" : "所属清单").click();
      await form.getByLabel("搜索选项").fill(values[0]);
      const options = form.locator(".pick-options label");
      await expect(options).toHaveCount(2);
      await options.filter({ hasText: code(two) }).click();
      await form.getByLabel("添加待办").press("Enter");
      await expect(page.locator(".task-content")).toHaveCount(1);
      await app.restart();
      const [task] = (await call("snapshot")).tasks;
      expect(kind === "tag" ? task.tag_ids : [task.list_id]).toEqual([two.id]);
      expect((await get(app, kind, two.id)).name).toBe(values[1]);
    },
  );
}

for (const [lang, system, suffix, variant = ""] of [
  ["zh-CN", "未归属清单", "\u200b"],
  ["en", "Unassigned", "\u2060"],
  ["zh-CN", "未归属清单", "\u2060", " · WJ"],
  ["en", "Unassigned", "\u200b", " · ZWSP"],
]) {
  const sample = lang + variant;
  test("真实清单末尾零宽字符与未归属入口可辨 · " + sample, async ({ app }) => {
    const { page, call } = app;
    const list = await call("create_list", { name: system + suffix });
    const other = await call("create_list", { name: system + " A" });
    const task = await call("save_task", {
      task: { title: "保留", list_id: list.id },
    });
    await page.reload();
    if (lang === "en") {
      await jump(page, "settings");
      await page.getByLabel("界面语言").selectOption("en");
      await jump(page, "all");
    }
    const row = page.locator(".tasks[aria-busy=false] #task-entry-" + task.id);
    await expect(row).toBeVisible();
    const prefix = lang === "en" ? "Ungrouped / " : "无分组 / ";
    expect(await row.innerText()).toContain(prefix + system);
    await expect(
      page.locator('[data-nav="list/' + list.id + '"]'),
    ).toHaveAttribute("aria-label", prefix + system + suffix);
    await expect(page.locator('[data-nav="list/' + other.id + '"]')).toHaveText(
      other.name,
    );
    const before = await row.screenshot({ animations: "disabled" });
    await call("delete_list", { id: list.id });
    await app.restart();
    await expect(row).toContainText(system);
    expect(await row.innerText()).not.toContain(prefix);
    expect(
      (await row.screenshot({ animations: "disabled" })).equals(before),
    ).toBe(false);
    const current = await call("get_task", {
      id: task.id,
      include_list: true,
    });
    expect(current.active_list).toBeNull();
    expect((await get(app, "list", list.id)).name).toBe(list.name);
  });
}

for (const creating of [false, true])
  for (const flight of [false, true])
    test(
      "明确选组 · " +
        (creating ? "新建清单" : "移动清单") +
        " · 原文接替短号 · " +
        (flight ? "在途" : "已刷新"),
      async ({ app }) => {
        const { call, page } = app;
        const first = await call("create_group", { name: "工作" });
        const other = await call("create_group", { name: "工作" });
        const list = creating
          ? null
          : await call("create_list", { name: "日程" });
        const label = short(first);
        const rows = await catalog(page, "list");
        if (list) await button(rows, "编辑分类").click();
        const form = creating ? page.locator(".category-create") : rows;
        if (creating) await form.getByLabel("新清单名称").fill("日程");
        const choice = form.getByRole("combobox");
        await choice.selectOption(first.id);
        await expect(choice.locator("option:checked")).toHaveText(label);
        const submit = button(form, creating ? "创建" : "保存");
        const op = creating ? "create_list" : "rename_list";
        const gate = flight ? app.holdNextRequest(op) : undefined;
        const release = await hold(page, submit, true);
        if (gate) {
          await release();
          await gate.received;
        }
        let revision;
        try {
          await call("rename_group", { id: first.id, name: label });
          revision = (await call("workspace_meta")).revision;
          if (!flight) {
            await app.notify();
            await expect(
              choice.locator("option[value='" + other.id + "']"),
            ).toHaveText("工作");
          }
        } finally {
          if (gate) gate.release();
          else await release();
        }
        if (gate) await expect(gate.delivered).rejects.toThrow("stale_version");
        expect(app.requests(op)).toHaveLength(Number(flight));
        await expect(choice.locator("option:checked")).toContainText(
          "重新选择",
        );
        expect((await call("workspace_meta")).revision).toBe(revision);
        await choice.selectOption(first.id);
        const confirmed = app.observeReply(op);
        await submit.click();
        await confirmed;
        await app.restart();
        const saved = (await call("workspace_meta")).lists.filter(
          (x) => x.name === "日程",
        );
        expect(saved).toHaveLength(1);
        expect(saved[0].group_id).toBe(first.id);
        expect(app.requests(op)).toHaveLength(Number(flight) + 1);
      },
    );

test("宿主已拒绝的旧删除确认不能在目录读回前重复使用", async ({ app }) => {
  const { call, page } = app;
  const target = await call("create_tag", { name: "初始" });
  const rows = await catalog(page, "tag");
  await button(rows, "删除分类").click();
  const confirm = button(rows, "确认删除");
  const old = app.holdNextRequest("delete_tag");
  await confirm.click();
  await old.received;
  await call("rename_tag", { id: target.id, name: "已更新" });
  const refresh = app.holdNextReply("workspace_meta");
  try {
    old.release();
    await expect(old.delivered).rejects.toThrow("stale_version");
    await refresh.received;
    await expect(page.getByRole("alert")).toContainText("分类已更改");
    expect(await confirm.count()).toBe(0);
    expect(app.requests("delete_tag")).toHaveLength(1);
  } finally {
    refresh.release();
  }
  await expect(rows).toContainText("已更新");
  await button(rows, "删除分类").click();
  await confirm.click();
  await expect(rows).toContainText("尚无标签");
  await app.restart();
  expect((await get(app, "tag", target.id)).deleted).toBe(true);
  expect(app.requests("delete_tag")).toHaveLength(2);
});
