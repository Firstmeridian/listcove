import { test, expect, jump } from "./fixture.mjs";
const button = (p, name) => p.getByRole("button", { name, exact: true });
for (const replay of [false, true])
  test(
    "保存结果沿用发出时的清单和标签 · " +
      (replay ? "原样重试时关闭" : "丢失回执后关闭"),
    async ({ app }) => {
      const { page: p, call } = app;
      const list = await call("create_list", { name: "原去向" });
      const tag = await call("create_tag", { name: "原标签" });
      await p.reload();
      await jump(p, "calendar");
      await button(p, "添加任务").click();
      const d = p.getByRole("dialog");
      await d.getByLabel("任务标题").fill("名字测试");
      await button(d, "所属清单").click();
      await d.getByRole("radio", { name: list.name }).click();
      await button(d, "标签").click();
      await d.getByRole("checkbox", { name: tag.name }).check();
      await d.getByLabel("任务标题").click();
      const done = app.dropNextReply("save_task");
      await button(d, "保存").click();
      await done;
      const again = button(d, "重试上次保存");
      await expect(again).toBeEnabled();
      await call("rename_list", { id: list.id, name: "新去向" });
      await call("rename_tag", { id: tag.id, name: "新标签" });
      await app.notify();
      await expect(button(d, "所属清单")).toContainText("新去向");
      if (replay) {
        const gate = app.holdNextReply("save_task");
        try {
          await again.click();
          await gate.received;
          await p.keyboard.press("Escape");
          await expect(d).toHaveCount(0);
        } finally {
          gate.release();
        }
        await gate.delivered;
      } else await p.keyboard.press("Escape");
      await p.getByRole("button", { name: /^保存结果/ }).click();
      await expect(d).toContainText("原去向");
      if (!replay) {
        await d.locator("summary").filter({ hasText: "查看输入" }).click();
        await expect(d).toContainText("原标签");
        await button(d, "重试上次保存").click();
      }
      await expect(d).toContainText("本机已保存");
      const [first, last] = app.requests("save_task");
      expect(first).toEqual(last);
      await app.restart();
      expect((await call("snapshot")).tasks).toMatchObject([
        { title: "名字测试", list_id: list.id, tag_ids: [tag.id] },
      ]);
    },
  );

for (const change of ["按住后改名", "同时出现同名清单", "仅无关改名"])
  test("另建的按下决定 · " + change, async ({ app }) => {
    const { page: p, call } = app;
    const list = await call("create_list", { name: "出差" }),
      other = await call("create_list", { name: "杂事" });
    await p.reload();
    await jump(p, "calendar");
    const d = p.getByRole("dialog"),
      title = d.getByLabel("任务标题"),
      picker = button(d, "所属清单");
    for (const first of [true, false]) {
      await button(p, "添加任务").click();
      await title.fill("相同");
      await picker.click();
      await d.getByRole("radio", { name: list.name }).click();
      if (first) app.dropNextReply("save_task");
      await title.press("Enter");
      if (first) {
        await expect(button(d, "重试上次保存")).toBeEnabled();
        await p.keyboard.press("Escape");
        await expect(d).toHaveCount(0);
      }
    }
    const another = button(d, "仍要另建");
    const same = change === "仅无关改名";
    await another.focus();
    const after = app.observeReply("workspace_meta");
    await p.keyboard.down("Space");
    try {
      if (change === "同时出现同名清单")
        await call("create_list", { name: list.name });
      else
        await call("rename_list", {
          id: same ? other.id : list.id,
          name: "改名后",
        });
      await app.notify();
      await after;
      if (!same) await expect(picker).not.toHaveText(list.name);
      await expect(another).toBeFocused();
    } finally {
      await p.keyboard.up("Space");
    }
    await p.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    if (!same) {
      expect(app.requests("save_task")).toHaveLength(1);
      await expect(another).toBeEnabled();
      await another.click();
    }
    await expect(d).toHaveCount(0);
    expect(app.requests("save_task")).toHaveLength(2);
    await app.restart();
    expect((await call("snapshot")).tasks.map((t) => t.list_id)).toEqual([
      list.id,
      list.id,
    ]);
  });
