import { test, expect, quick, jump } from "./fixture.mjs";
import { refreshDuringInput } from "./input-refresh.mjs";
const button = (root, name) => root.getByRole("button", { name, exact: true });
const today = "2026-12-01",
  limit = "2027-01-02";
async function setup(app, start = "2027-01-01", until = "2027-01-03") {
  const { page, call } = app;
  await page.clock.setFixedTime(new Date(today + "T05:00:00Z"));
  const { id } = await call("save_task", {
    task: { title: "独立输入", notes: "原备注" },
  });
  const event = (await call("history", { id })).events[0].id;
  await call("update_task", { id, notes: "修改前" });
  await call("set_recurrence", {
    id,
    frequency: "daily",
    start,
    until,
    timezone: "UTC",
  });
  const baseline = await call("history", { id });
  const open = async () => {
    await page
      .locator(".tasks[aria-busy=false] #task-entry-" + id)
      .press("Enter");
    const d = page.getByRole("dialog");
    await d.getByText("重复任务", { exact: true }).click();
    return d;
  };
  await page.reload();
  const d = await open();
  const date = d.getByLabel("生成实例至");
  await expect(date).toHaveValue(today);
  const notes = d.getByRole("textbox", { name: "备注", exact: true });
  const name = async (list) => {
    const type = list ? "新建清单" : "新增标签";
    await button(d, list ? "所属清单" : "标签").click();
    await button(d, type).click();
    return d.getByRole("textbox", { name: type, exact: true });
  };
  async function save(next, mode = "正常") {
    await notes.fill(next);
    const active = app.requests("save_task").length;
    const request =
      mode === "失联"
        ? app.dropNextReply("save_task")
        : app.observeReply("save_task");
    if (mode === "快捷键") await notes.press("Control+Enter");
    else await button(d, "保存").click();
    const result = await request;
    if (mode === "失联") {
      // A dropped reply can be observed at the transport before the editor
      // leaves its disabled state. Send keystrokes only to editable inputs.
      await expect(button(d, "重试上次保存")).toBeEnabled();
      await expect(date).toBeEditable();
    }
    expect(result).toMatchObject({ id, notes: next });
    expect(app.requests("save_task")).toHaveLength(active + 1);
    expect(app.requests("generate_occurrences")).toHaveLength(0);
    return result;
  }
  async function replay(result) {
    const sent = app.requests("save_task")[0];
    const receipt = app.observeReply("save_task");
    await button(d, "重试上次保存").click();
    expect(await receipt).toEqual(result);
    expect(app.requests("save_task")).toEqual([sent, sent]);
  }
  const events = async () =>
    (await call("history", { id })).events.length - baseline.events.length;
  return { d, id, event, notes, date, name, open, save, replay, events };
}
async function partial(date) {
  await date.press("Backspace");
  await expect(date).toHaveValue("");
  expect(await date.evaluate((el) => el.validity.badInput)).toBe(true);
}
async function retained(d) {
  // The actual response has reached the page. A premature close is a
  // failed result, not a timeout waiting for controls to reappear.
  expect(await d.count()).toBe(1);
  await expect(
    d.getByRole("status").filter({ hasText: "任务已保存" }),
  ).toBeVisible();
}
for (const mode of ["正常", "快捷键", "先输入再失联", "失联后输入"])
  for (const half of [false, true])
    test(
      "生成日期留给生成操作 · " + mode + " · " + (half ? "半填" : "完整"),
      async ({ app }) => {
        const { id, d, date, save, replay, events, open, notes } =
          await setup(app);
        const input = () => (half ? partial(date) : date.fill(limit));
        if (mode !== "失联后输入") await input();
        const first = await save(
          "第一笔",
          mode.includes("失联") ? "失联" : mode,
        );
        if (mode.includes("失联")) {
          if (mode === "失联后输入") await input();
          await replay(first);
          expect(await d.count()).toBe(1);
          await save("第二笔", "快捷键");
        }
        await retained(d);
        await expect(d).toContainText("生成截止日");
        await expect(d).not.toContainText("步骤尚未保存");
        expect(await events()).toBe(mode.includes("失联") ? 2 : 1);
        expect(await date.evaluate((el) => el.validity.badInput)).toBe(half);
        if (half) await date.fill(limit);
        await expect(date).toHaveValue(limit);
        const op = "generate_occurrences",
          generated = app.observeReply(op);
        await button(d, "生成实例").press("Space");
        expect((await generated).ids).toHaveLength(2);
        await expect(
          d.getByRole("status").filter({ hasText: "生成截止日" }),
        ).toHaveCount(0);
        await notes.fill("已消费");
        await button(d, "保存").click();
        await expect(d).toHaveCount(0);
        await app.restart();
        const tasks = (await app.call("snapshot")).tasks;
        const rows = tasks.filter((t) => t.series_id === id);
        expect(rows.map((t) => t.original_date).sort()).toEqual([
          "2027-01-01",
          limit,
        ]);
        expect(tasks.find((t) => t.id === id).notes).toBe("已消费");
        await open();
        await date.fill(limit);
        const repeated = app.observeReply(op);
        await button(d, "生成实例").click();
        expect((await repeated).ids).toEqual([]);
        await button(d, "取消").click();
        await expect(d).toHaveCount(0);
        expect(app.requests(op).map((r) => [r.id, r.through])).toEqual([
          [id, limit],
          [id, limit],
        ]);
      },
    );
for (const list of [true, false])
  for (const mode of [
    "正常",
    "先输入再失联",
    "失联后输入",
    "并存步骤",
    "主动清空",
    "仅搜索",
  ])
    test(
      (list ? "清单名" : "标签名") + "在备注保存后仍归用户决定 · " + mode,
      async ({ app }) => {
        const { d, id, save, replay, name, notes, events } = await setup(app);
        const value = list ? "移动后" : "计划中";
        const create = async () => {
          const field = await name(list);
          await field.fill(value);
          if (mode === "主动清空") await field.fill("");
          await notes.click();
        };
        if (mode === "并存步骤") {
          await d.locator("summary").filter({ hasText: "任务步骤" }).click();
          await d.getByLabel("步骤名称").fill("独立步骤");
        }
        if (mode === "仅搜索") {
          await button(d, list ? "所属清单" : "标签").click();
          await d.getByLabel("搜索选项").fill(value);
          await notes.click();
        } else if (mode !== "失联后输入") await create();
        const first = await save(
          "第一笔",
          mode.includes("失联") ? "失联" : "正常",
        );
        if (mode.includes("失联")) {
          if (mode === "失联后输入") await create();
          await replay(first);
          expect(await d.count()).toBe(1);
          await save("第二笔");
        }
        const created = async () =>
          (await app.call("snapshot"))[list ? "lists" : "tags"].filter(
            (x) => x.name === value,
          );
        expect(await created()).toEqual([]);
        expect(await events()).toBe(mode.includes("失联") ? 2 : 1);
        if (mode === "主动清空" || mode === "仅搜索") {
          await expect(d).toHaveCount(0);
          return;
        }
        if (mode === "并存步骤") expect(await d.count()).toBe(1);
        else await retained(d);
        const field = await name(list);
        await expect(field).toHaveValue(value);
        await field.press("Enter");
        expect(await created()).toHaveLength(0);
        const done = app.observeReply("save_task");
        await button(d, "保存").click();
        const actual = await done;
        if (mode === "并存步骤") {
          await expect(d.getByLabel("步骤名称")).toHaveValue("独立步骤");
          await button(d, "添加").click();
          await expect(
            d.getByRole("checkbox", { name: "独立步骤" }),
          ).toBeVisible();
          await button(d, "取消").click();
        }
        await expect(d).toHaveCount(0);
        await app.restart();
        expect((await created()).map((row) => row.id)).toEqual([
          list ? actual.list_id : actual.tag_ids[0],
        ]);
        const task = await app.call("get_task", { id });
        expect(task.notes).toBe(mode.includes("失联") ? "第二笔" : "第一笔");
        expect(task.steps).toHaveLength(mode === "并存步骤" ? 1 : 0);
        expect(await events()).toBe(
          mode.includes("失联") || mode === "并存步骤" ? 3 : 2,
        );
      },
    );
for (const kind of ["手选", "半填", "标签名", "清单名", "清空", "默认"])
  test("关闭、删除与历史恢复共用放弃判断 · " + kind, async ({ app }) => {
    const { d, event, id, date, notes, name } = await setup(app);
    const pending = kind !== "清空" && kind !== "默认";
    if (kind === "手选") await date.fill(limit);
    if (kind === "半填") await partial(date);
    if (kind === "清空") {
      await date.fill(limit);
      await date.fill("");
    }
    if (kind.endsWith("名")) {
      await (await name(kind === "清单名")).fill("只有草稿");
      await notes.click();
    }
    if (pending) {
      await app.page.keyboard.press("Escape");
      expect(await d.count()).toBe(1);
      await expect(button(d, "继续编辑")).toBeVisible();
      await expect(d).not.toContainText("步骤尚未保存");
      await button(d, "继续编辑").click();
    }
    await button(d, "删除任务").click();
    await expect(d.getByRole("button", { name: /移至回收站$/ })).toHaveText(
      (pending ? "放弃草稿并" : "") + "移至回收站",
    );
    await d.getByText("历史与字段恢复", { exact: true }).click();
    await d
      .getByRole("combobox", { name: "变更记录", exact: true })
      .selectOption(event);
    await d
      .getByRole("combobox", { name: "字段", exact: true })
      .selectOption("notes");
    const restore = d.getByRole("button", { name: /恢复此字段$/ });
    await expect(restore).toHaveText(
      (pending ? "放弃草稿并" : "") + "恢复此字段",
    );
    if (pending) {
      await expect(
        d.getByRole("status").filter({ hasText: "放弃草稿" }),
      ).toHaveCount(2);
      await expect(d).toContainText(
        kind.endsWith("名") ? "未确认" : "生成截止日",
      );
    }
    const deletion = kind === "手选" || kind === "标签名" || kind === "默认";
    const op = deletion ? "delete_task" : "restore_field";
    const sent = app.observeReply(op);
    await (
      deletion ? d.getByRole("button", { name: /移至回收站$/ }) : restore
    ).click();
    await sent;
    await expect(d).toHaveCount(0);
    expect(app.requests(op)).toHaveLength(1);
    expect(app.requests("save_task")).toEqual([]);
    expect(app.requests("generate_occurrences")).toEqual([]);
    await app.restart();
    expect(await app.call("get_task", { id })).toMatchObject({
      deleted: deletion,
      notes: deletion ? "修改前" : "原备注",
    });
    expect((await app.call("snapshot")).tags).toHaveLength(0);
  });
for (const calendar of [false, true])
  test(
    (calendar ? "日历" : "快速") + "新增提交前说明未确认名不随任务创建",
    async ({ app }) => {
      const { page } = app;
      if (calendar) {
        await jump(page, "calendar");
        await button(page, "添加任务").click();
      }
      const root = calendar ? page.getByRole("dialog") : quick(page);
      const title = root.getByLabel(calendar ? "任务标题" : "添加待办");
      await title.fill("仅新增任务");
      await button(root, "所属清单").click();
      await button(root, "新建清单").click();
      await root
        .getByRole("textbox", { name: "新建清单", exact: true })
        .fill("不应创建");
      await title.click();
      expect(await root.innerText()).toContain("未确认");
      const done = app.observeReply("save_task");
      await title.press("Enter");
      const task = await done;
      expect(task.list_id).toBe("inbox");
      await app.restart();
      const data = await app.call("snapshot");
      expect(data.tasks.map((t) => t.id)).toEqual([task.id]);
      expect(data.lists).toHaveLength(1);
    },
  );

for (const kind of ["手选", "半填", "清单名", "标签名"])
  test(
    "丢失回执后清空" + kind + "，明确重试只确认一笔且不误留详情",
    async ({ app }) => {
      const { d, date, notes, name, save, id, replay, events } =
        await setup(app);
      const named = kind.endsWith("名");
      const field = named ? await name(kind === "清单名") : date;
      if (kind === "半填") await partial(field);
      else await field.fill(named ? "已撤回" : limit);
      const receipt = await save("一笔", "失联");
      const clear = named ? await name(kind === "清单名") : date;
      if (kind === "半填") await clear.fill(limit);
      await clear.fill("");
      await notes.press("Control+Enter");
      await expect(d).toContainText("输入已改变");
      expect(app.requests("save_task")).toHaveLength(1);
      await replay(receipt);
      await expect(button(d, "重试上次保存")).toHaveCount(0);
      expect(await d.count()).toBe(0);
      await app.restart();
      const data = await app.call("snapshot");
      expect(data.lists).toHaveLength(1);
      expect(data.tags).toHaveLength(0);
      expect(data.tasks.map((t) => [t.id, t.notes])).toEqual([[id, "一笔"]]);
      expect(await events()).toBe(1);
    },
  );

for (const held of [false, true])
  test(
    "清除最后一段日期时普通保存不移开 · " + (held ? "仍按住退格" : "已松开"),
    async ({ app }) => {
      const { d, id, notes, date, name, save, events } = await setup(app);
      await date.fill("");
      await date.press("1");
      expect(await date.evaluate((el) => el.validity.badInput)).toBe(true);
      await (await name(false)).fill("核对日期");
      await notes.click();
      await save("同时保留", "快捷键");
      await retained(d);
      const field = await name(false);
      await expect(field).toHaveValue("核对日期");
      await field.press("Enter");
      await date.focus();
      // Blink can clear validity.badInput before either input or change fires.
      // Clicking while Backspace is down then causes reconciliation on blur.
      await app.page.keyboard.down("Backspace");
      if (!held) await app.page.keyboard.up("Backspace");
      expect(
        await date.evaluate((el) => [el.value, el.validity.badInput]),
      ).toEqual(["", false]);
      try {
        await button(d, "保存").click();
      } finally {
        if (held) await app.page.keyboard.up("Backspace");
      }
      await expect.poll(() => app.requests("save_task").length).toBe(2);
      await expect(d).toHaveCount(0);
      expect(app.requests("generate_occurrences")).toEqual([]);
      await app.restart();
      const data = await app.call("snapshot");
      expect(data.tags.map((t) => t.name)).toEqual(["核对日期"]);
      expect(data.tasks.find((t) => t.id === id)).toMatchObject({
        notes: "同时保留",
        tag_ids: [data.tags[0].id],
      });
      expect(await events()).toBe(2);
    },
  );

for (const kind of ["完整", "半填", "未改动"]) {
  test(`业务日推进时保留生成截止日的首笔原生输入 · ${kind}`, async ({
    app,
  }) => {
    const { page } = app;
    const range = [today, "2026-12-02", "2026-12-03"];
    const { date, d, id } = await setup(app, today, range[2]);
    const generate = button(d, "生成实例");
    await expect(generate).toBeEnabled();
    await page.clock.setFixedTime(new Date("2026-12-02T05:00:00Z"));
    const untouched = kind === "未改动";
    await refreshDuringInput(
      app,
      date,
      "desktop_clock",
      untouched ? "keyup" : "input",
    );
    await date.press(
      untouched ? "End" : kind === "半填" ? "Backspace" : "ArrowDown",
    );
    await expect(page.locator(".eyeline")).toHaveText("2026年12月2日");
    const entered = await date.getAttribute("data-native-input");
    if (untouched) expect(entered).toBe(today);
    else if (kind === "半填") expect(entered).toBe("");
    else {
      // Field order is native. Either way it must differ from both defaults.
      expect(entered).toMatch(/^\d{4}-\d\d-\d\d$/);
      expect([today, range[1]]).not.toContain(entered);
    }
    const through = untouched ? range[1] : entered || range[2];
    if (kind === "半填") {
      expect(await date.evaluate((node) => node.validity.badInput)).toBe(true);
      await expect(generate).toBeDisabled();
      await generate.evaluate((node) => node.click());
      expect(app.requests("generate_occurrences")).toEqual([]);
      await date.fill(through);
    }
    await expect(date).toHaveValue(through);
    const expected = range.filter((value) => value <= through);
    const receipt = app.observeReply("generate_occurrences");
    await generate.click();
    expect((await receipt).ids).toHaveLength(expected.length);
    expect(app.requests("generate_occurrences")).toMatchObject([
      { id, through },
    ]);
    await app.restart();
    const { tasks } = await app.call("snapshot");
    expect(
      tasks
        .filter((t) => t.series_id === id)
        .map((t) => t.original_date)
        .sort(),
    ).toEqual(expected);
  });
}
