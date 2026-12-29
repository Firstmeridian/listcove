// Exercise the text hit area as well as the native input. In a modal the
// browser may focus the dialog before forwarding a label's click.
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { test, expect, jump, hold, draftCategory } from "./fixture.mjs";
import { listPair } from "./list-pair.mjs";
import { refreshDuringInput } from "./input-refresh.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });

for (const mode of ["清单", "标签", "日历新增", "按住时换组", "仅备注"]) {
  test("弹窗点击选项文字 · " + mode, async ({ app }) => {
    const { page, call } = app;
    const { a, b, swap } = await listPair(app);
    const tag = mode === "标签" && (await call("create_tag", { name: "纸质" }));
    await page.reload();
    const d = page.getByRole("dialog");
    const create = mode === "日历新增";
    if (create) {
      await jump(page, "calendar");
      await button(page, "添加任务").click();
      await d.getByLabel("任务标题").fill("核对归属");
    } else await a.row.click();
    const label = button(d, tag ? "标签" : "所属清单");
    await label.click();
    const choice = d.getByRole(tag ? "checkbox" : "radio", {
      name: tag ? "纸质" : "个人 / 项目",
      exact: true,
    });
    const release = await hold(page, choice.locator(".."));
    const swapped = mode === "按住时换组";
    if (swapped || mode === "仅备注") {
      if (swapped) await swap();
      else await call("update_task", { id: b.id, notes: "另一项已更新" });
      const read = app.observeReply("get_task");
      await app.notify();
      await read;
    }
    await release();
    if (swapped) {
      await expect(label).toHaveText("个人 / 项目");
      await expect(choice).toBeChecked();
      await expect(d.getByText(/操作期间内容已更新/)).toBeVisible();
      await d.getByRole("radio", { name: "工作 / 项目" }).locator("..").click();
    }
    if (tag) {
      await expect(choice).toBeChecked();
      await choice.press("Escape");
    }
    await expect(label).toHaveText(
      tag ? "纸质" : swapped ? "工作 / 项目" : "个人 / 项目",
    );
    const saved = app.observeReply("save_task");
    await button(d, "保存").click();
    const { id } = await saved;
    if (!create) expect(id).toBe(a.id);
    expect(app.requests("save_task")).toHaveLength(1);
    await app.restart();
    expect(await call("get_task", { id })).toMatchObject({
      list_id: tag ? a.list.id : b.list.id,
      tag_ids: tag ? [tag.id] : [],
    });
    expect((await call("get_task", { id: b.id })).notes).toBe(
      mode === "仅备注" ? "另一项已更新" : "",
    );
  });
}

for (const change of [
  "无关修改",
  "来源改名",
  "来源重名",
  "目标改名",
  "再建清单",
  "再建前改名",
]) {
  test("刚建的来源清单尚未读回 · " + change, async ({ app }) => {
    const { page, call } = app;
    const dest = await call("create_list", { name: "后续" });
    const { id } = await call("save_task", { task: { title: "排班" } });
    await page.reload();
    await page.locator("#task-entry-" + id).click();
    const d = page.getByRole("dialog");
    const list = button(d, "所属清单");
    const save = button(d, "保存");
    await d.locator("summary").filter({ hasText: "任务步骤" }).click();
    const draft = d.getByLabel("步骤名称");
    await draft.fill("核对日期");
    await draftCategory(d, "所属清单", "新来源");
    const metadata = app.holdNextReply("workspace_meta");
    const newDestination = change.startsWith("再建");
    const stale = change !== "无关修改" && change !== "再建清单";
    let source;
    try {
      const first = app.observeReply("save_task");
      await save.click();
      source = (await first).list_id;
      await metadata.received;
      await expect(list).toContainText("正在更新清单信息");
      await d.getByLabel("备注").fill("连续保存");
      if (newDestination) await draftCategory(d, "所属清单", "再新建");
      else {
        await list.click();
        await d.getByRole("radio", { name: "后续" }).click();
      }
      if (change === "来源重名") await call("create_list", { name: "新来源" });
      else if (stale)
        await call("rename_list", {
          id: change === "目标改名" ? dest.id : source,
          name: "已调整",
        });
      else await call("create_tag", { name: "无关标签" });
      const before = await call("workspace_meta");
      const reread = stale && app.observeReply("get_task");
      const next = app.observeReply("save_task").then(
        () => "saved",
        (e) => e.message,
      );
      await save.click();
      const result = await next;
      expect(result).toBe(stale ? "stale_version" : "saved");
      if (stale) {
        expect((await call("workspace_meta")).revision).toBe(before.revision);
        expect(await call("get_task", { id })).toMatchObject({
          list_id: source,
          notes: "",
        });
        await expect(d.getByRole("alert")).toContainText("未执行");
        await reread;
      }
    } finally {
      metadata.release();
    }
    await metadata.delivered;
    await expect(draft).toHaveValue("核对日期");
    if (stale) {
      await expect(d.getByLabel("备注")).toHaveValue("连续保存");
      const accepted = app.observeReply("save_task");
      await save.click();
      await accepted;
    }
    const received = app.requests("save_task");
    expect(received).toHaveLength(stale ? 3 : 2);
    const step = app.observeReply("add_step");
    await button(d, "添加").click();
    await step;
    await app.restart();
    const lists = (await call("workspace_meta")).lists;
    const created = lists.filter((l) => l.name === "再新建");
    expect(created).toHaveLength(newDestination ? 1 : 0);
    expect(await call("get_task", { id })).toMatchObject({
      list_id: newDestination ? created[0].id : dest.id,
      notes: "连续保存",
      steps: [{ title: "核对日期" }],
    });
  });
}

for (const kind of ["list", "group"])
  for (const swap of [true, false]) {
    test(
      "导出选择过程中 · " + kind + (swap ? "交换组名" : "无关修改"),
      async ({ app }) => {
        const { page, call, files } = app;
        const items = [];
        for (const name of ["other", "target", "unrelated"]) {
          const group = await call("create_group", { name });
          const list = await call("create_list", {
            name: "资料",
            group_id: group.id,
          });
          const { id } = await call("save_task", {
            task: { title: "回执", list_id: list.id },
          });
          items.push({ group, list, id });
        }
        const [other, target, third] = items;
        await page.reload();
        await jump(page, "data");
        await page
          .getByRole("combobox", { name: "范围", exact: true })
          .selectOption(kind);
        const field = page.getByRole("combobox", {
          name: kind === "list" ? "选择清单" : "选择分组",
          exact: true,
        });
        await field.selectOption(other[kind].id);
        if (swap) {
          await call("rename_group", { id: target.group.id, name: "other" });
          await call("rename_group", { id: other.group.id, name: "target" });
        } else
          await call("rename_group", { id: third.group.id, name: "新分组" });
        await refreshDuringInput(app, field);
        await field.press("t");
        await expect(field).toHaveAttribute(
          "data-native-input",
          target[kind].id,
        );
        await field.press("Tab");
        const preview = button(page, "预览范围");
        if (swap) {
          if (await preview.isEnabled()) await preview.click();
          expect(app.requests("preview_export")).toEqual([]);
          await expect(preview).toBeDisabled();
          await expect(field).toHaveValue("");
          await expect(page.getByText(/请重新选择导出范围/)).toBeVisible();
          await field.selectOption(other[kind].id);
        }
        const selected = swap ? other : target;
        await expect(field).toHaveValue(selected[kind].id);
        await preview.click();
        files.save = join(app.directory, "选择结果.json");
        const saved = app.observeReply("file_export");
        await button(page, "保存 JSON…").click();
        await saved;
        expect(app.requests("file_export")).toMatchObject([
          { [kind + "_id"]: selected[kind].id },
        ]);
        expect(
          JSON.parse(await readFile(files.save, "utf8")).tasks.map((t) => t.id),
        ).toEqual([selected.id]);
      },
    );
  }

for (const removed of [true, false]) {
  test(
    "导出分组归空 · " + (removed ? "原生选择时删除目标" : "主动清空"),
    async ({ app }) => {
      const { page, call } = app;
      const a = await call("create_group", { name: "alpha" });
      const b = await call("create_group", { name: "beta" });
      await page.reload();
      await jump(page, "data");
      await page
        .getByRole("combobox", { name: "范围", exact: true })
        .selectOption("group");
      const field = page.getByRole("combobox", {
        name: "选择分组",
        exact: true,
      });
      await field.selectOption(a.id);
      const preview = button(page, "预览范围");
      if (removed) {
        await call("delete_group", { id: b.id });
        await refreshDuringInput(app, field);
        await field.press("b");
        await expect(field).toHaveAttribute("data-native-input", b.id);
        await field.press("Tab");
      } else await field.selectOption("");
      await expect(preview).toBeDisabled();
      await expect(field).toHaveValue("");
      expect(app.requests("preview_export")).toEqual([]);
      const hint = page.getByText(/请重新选择导出范围/);
      if (removed) await expect(hint).toBeVisible();
      else
        expect((await hint.allTextContents()).join("")).not.toMatch(
          /已更改|不可用/,
        );
      await field.selectOption(a.id);
      await expect(hint).toHaveCount(0);
      const reply = app.observeReply("preview_export");
      await preview.click();
      await reply;
      expect(app.requests("preview_export")).toMatchObject([
        { group_id: a.id },
      ]);
    },
  );
}
