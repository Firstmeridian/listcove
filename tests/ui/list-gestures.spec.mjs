import { test, expect, jump, hold } from "./fixture.mjs";
const cancelled = (page) =>
  page.getByRole("status").filter({ hasText: "操作期间内容已更新" });
const paint = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
async function prepare(app) {
  const { page, call } = app;
  const list = await call("create_list", { name: "交付" });
  const ids = [];
  for (const title of ["校对", "归档"])
    ids.push(
      (await call("save_task", { task: { title, list_id: list.id } })).id,
    );
  await page.reload();
  await jump(page, "list/" + list.id);
  const rows = page.locator(".tasks[aria-busy=false] .task-row");
  await expect(rows.locator("strong")).toHaveText(["校对", "归档"]);
  return { list, ids, rows };
}

for (const change of ["清单改回", "标题改回", "仅备注"]) {
  test(
    "实际拖动期间" + change + "，只在目标始终一致时重排",
    async ({ app }) => {
      const { page, call } = app;
      const { list, ids, rows } = await prepare(app);
      await page.getByLabel("排序方式").selectOption("manual");
      const drag = rows.first().locator("[draggable=true]");
      await page.evaluate(() => {
        window.moves = [];
        for (const type of ["dragstart", "drop"])
          document.addEventListener(
            type,
            (e) => {
              if (e.isTrusted) window.moves.push(type);
            },
            true,
          );
      });
      await drag.hover();
      const box = await drag.boundingBox();
      await page.mouse.down();
      await page.mouse.move(box.x - 10, box.y + box.height / 2, { steps: 8 });
      expect(await page.evaluate(() => window.moves)).toEqual(["dragstart"]);
      const allow = change === "仅备注";
      for (const restore of allow ? [false] : [false, true]) {
        const name = restore ? "交付" : "更名";
        const title = restore ? "校对" : "新标题";
        if (change === "清单改回")
          await call("rename_list", { id: list.id, name });
        else
          await call("update_task", {
            id: ids[0],
            ...(allow ? { notes: "备注" } : { title }),
          });
        const read = app.observeReply("search_tasks");
        await app.notify();
        await read;
        await expect(page.locator("h1")).toHaveText(
          change === "清单改回" ? name : "交付",
        );
        await expect(rows.locator("strong")).toHaveText([
          change === "标题改回" ? title : "校对",
          "归档",
        ]);
      }
      const finish = allow && app.observeReply("reorder");
      const to = await rows.last().boundingBox();
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, {
        steps: 10,
      });
      await page.mouse.up();
      if (finish) await finish;
      await paint(page);
      expect(await page.evaluate(() => window.moves)).toEqual([
        "dragstart",
        "drop",
      ]);
      expect(app.requests("reorder")).toHaveLength(allow ? 1 : 0);
      await expect(cancelled(page)).toHaveCount(allow ? 0 : 1);
      await app.restart();
      const view = (await call("workspace_meta")).views.find(
        (v) => v.id === list.id,
      );
      expect(view?.order).toEqual(allow ? ids.reverse() : undefined);
    },
  );
}

for (const change of ["改名", "仅备注", "读取中松开", "移焦", "切换窗口"]) {
  test("列表按住空格跨过两帧不可交互状态 · " + change, async ({ app }) => {
    const { page, call } = app;
    const { list, ids } = await prepare(app);
    const id = ids[0];
    const action = page.getByRole("button", { name: "完成 校对", exact: true });
    const release = await hold(page, action, true);
    if (change === "改名")
      await call("rename_list", { id: list.id, name: "更名" });
    else await call("update_task", { id, notes: "备注" });
    const before = await call("get_task", { id });
    const gate = app.holdNextReply("search_tasks");
    try {
      await app.notify();
      await gate.received;
      await expect(page.locator(".tasks")).toHaveAttribute("inert", "");
      await paint(page);
      await expect(action).not.toBeFocused();
      if (change === "读取中松开") await release();
      if (change === "移焦") await page.locator("#quick-title").focus();
      if (change === "切换窗口")
        await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    } finally {
      gate.release();
    }
    await gate.delivered;
    await expect(page.locator(".tasks")).toHaveAttribute("aria-busy", "false");
    const allow = change === "仅备注";
    const done = allow && app.observeReply("set_task_completed");
    if (change !== "读取中松开") await release();
    await paint(page);
    expect(app.requests("set_task_completed")).toHaveLength(allow ? 1 : 0);
    if (done) await done;
    if (change === "移焦")
      await expect(page.locator("#quick-title")).toBeFocused();
    if (change === "改名" || change === "读取中松开")
      await expect(cancelled(page)).toBeVisible();
    await app.restart();
    const latest = await call("get_task", { id });
    if (allow)
      expect(latest).toMatchObject({ state: "completed", notes: "备注" });
    else expect(latest).toEqual(before);
    expect((await call("get_task", { id: ids[1] })).state).toBe("open");
  });
}

for (const label of ["下移 校对", "标记重要 校对", "选择任务 校对"]) {
  test(
    "列表刷新期间按住空格 · " + label + " · 无关的另一行编辑不取消",
    async ({ app }) => {
      const { page, call } = app;
      const { ids, list } = await prepare(app);
      const move = label.startsWith("下移");
      const select = label.startsWith("选择");
      if (move) await page.getByLabel("排序方式").selectOption("manual");
      if (select)
        await page.getByRole("button", { name: "选择", exact: true }).click();
      const control = page.getByRole(select ? "checkbox" : "button", {
        name: label,
        exact: true,
      });
      const release = await hold(page, control, true);
      const peer = await call("update_task", { id: ids[1], notes: "无关更新" });
      const gate = app.holdNextReply("search_tasks");
      try {
        await app.notify();
        await gate.received;
        await paint(page);
        await expect(page.locator(".tasks")).toHaveAttribute("inert", "");
      } finally {
        gate.release();
      }
      await gate.delivered;
      await expect(page.locator(".tasks")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      const op = move
        ? "reorder"
        : select
          ? "check_task_selection"
          : "update_task";
      const sent = app.observeReply(op);
      await release();
      await paint(page);
      expect(app.requests(op)).toHaveLength(1);
      await sent;
      if (select) await expect(control).toBeChecked();
      await app.restart();
      expect((await call("get_task", { id: ids[1] })).version).toBe(
        peer.version,
      );
      if (move)
        expect(
          (await call("workspace_meta")).views.find((v) => v.id === list.id)
            .order,
        ).toEqual(ids.reverse());
      else
        expect((await call("get_task", { id: ids[0] })).priority).toBe(
          select ? "normal" : "important",
        );
    },
  );
}
