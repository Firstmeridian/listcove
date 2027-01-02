import { test, expect, jump, quick, draftCategory } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });

test("新标签取消勾选后不锁定旧清单，仍可重新选择", async ({ app }) => {
  const { page, call } = app;
  const a = await call("create_list", { name: "清单 A" });
  const b = await call("create_list", { name: "清单 B" });
  await page.reload();
  const q = quick(page),
    title = q.locator("#quick-title");
  for (const reselect of [false, true]) {
    await jump(page, "list/" + a.id);
    await expect(page.locator("main h1")).toHaveText("清单 A");
    await title.click();
    await draftCategory(q, "标签", "草稿标签");
    const tag = button(q, "标签");
    const choice = q.getByRole("checkbox", { name: "草稿标签" });
    await tag.click();
    await choice.uncheck();
    await page.keyboard.press("Escape");
    await jump(page, "list/" + b.id);
    await expect(page.locator("main h1")).toHaveText("清单 B");
    await title.click();
    if (reselect) {
      await tag.click();
      await choice.check();
      await page.keyboard.press("Escape");
      await jump(page, "list/" + a.id);
      await expect(page.locator("main h1")).toHaveText("清单 A");
    }
    await title.fill(reselect ? "重新勾选" : "空白切换");
    await expect(button(q, "所属清单")).toHaveText("清单 B");
    await title.press("Enter");
    await expect(title).toHaveValue("");
  }
  await app.restart();
  const { tasks, tags } = await call("snapshot");
  expect(tags).toHaveLength(1);
  expect(tasks).toHaveLength(2);
  expect(tasks.find((t) => t.title === "空白切换")).toMatchObject({
    list_id: b.id,
    tag_ids: [],
  });
  expect(tasks.find((t) => t.title === "重新勾选")).toMatchObject({
    list_id: b.id,
    tag_ids: [tags[0].id],
  });
});

for (const detail of [false, true]) {
  test(
    (detail ? "详情" : "快速新增") +
      "中的单选和复选框按 Enter 不提交，Space 和显式快捷键仍生效",
    async ({ app }) => {
      const { page, call } = app;
      const tag = await call("create_tag", { name: "待选标签" });
      const list = await call("create_list", { name: "另一个" });
      if (detail) await call("save_task", { task: { title: "原任务" } });
      await page.reload();
      await page.evaluate(() => {
        window.saves = 0;
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = (cmd, p) => {
          if (p?.op === "save_task") window.saves++;
          return invoke(cmd, p);
        };
      });
      if (detail) await page.locator(".task-content").click();
      const root = detail ? page.getByRole("dialog") : quick(page);
      const checkEnter = async (target) => {
        await expect(target).toBeFocused();
        await page.keyboard.press("Enter");
        expect(await page.evaluate(() => window.saves)).toBe(0);
        await expect(target).toBeFocused();
      };
      const title = root.locator(detail ? "#detail-title" : "#quick-title");
      await title.fill("键盘操作");
      await button(root, "标签").click();
      await checkEnter(root.getByLabel("搜索选项"));
      await page.keyboard.press("Tab");
      const checkbox = root.getByRole("checkbox", { name: "待选标签" });
      await checkEnter(checkbox);
      await page.keyboard.press("Space");
      await expect(checkbox).toBeChecked();
      await page.keyboard.press("Escape");
      await button(root, "所属清单").click();
      await page.keyboard.press("Tab");
      await checkEnter(root.getByRole("radio", { name: "收集箱" }));
      await page.keyboard.press("ArrowDown");
      await expect(button(root, "所属清单")).toHaveText("另一个");
      const important = root.getByLabel("标记重要");
      await important.focus();
      await checkEnter(important);
      await page.keyboard.press("Space");
      await expect(important).toBeChecked();
      await page.keyboard.press("Control+Enter");
      if (detail) await expect(root).toHaveCount(0);
      else await expect(title).toHaveValue("");
      expect(await page.evaluate(() => window.saves)).toBe(1);
      await app.restart();
      expect((await call("snapshot")).tasks).toMatchObject([
        {
          title: "键盘操作",
          priority: "important",
          list_id: list.id,
          tag_ids: [tag.id],
        },
      ]);
    },
  );
}

test("Tab 离开选择器时关闭旧菜单，不抢焦点或遮挡日期输入", async ({ app }) => {
  const { page } = app,
    q = quick(page);
  await q.locator("#quick-title").fill("保留草稿");
  const list = button(q, "所属清单"),
    tag = button(q, "标签");
  const press = (key) => page.keyboard.press(key);
  await list.click();
  await press("Tab");
  await expect(q.getByRole("radio", { name: "收集箱" })).toBeFocused();
  await press("Tab");
  await expect(button(q, "新建清单")).toBeFocused();
  await press("Tab");
  await expect(tag).toBeFocused();
  await expect(list).toHaveAttribute("aria-expanded", "false");
  await press("Enter");
  await expect(q.locator(".popover")).toHaveCount(1);
  await press("Shift+Tab");
  await expect(tag).toBeFocused();
  await expect(tag).toHaveAttribute("aria-expanded", "true");
  await press("Shift+Tab");
  await expect(list).toBeFocused();
  await expect(q.locator(".popover")).toHaveCount(0);
  await list.click();
  await button(q, "新建清单").click();
  await expect(q.getByRole("textbox", { name: "新建清单" })).toBeFocused();
  await press("Tab");
  await expect(button(q, "确认名称")).toBeFocused();
  await press("Tab");
  await press("Tab");
  const date = q.getByLabel("计划日期");
  await expect(date).toBeFocused();
  await expect(q.locator(".popover")).toHaveCount(0);
  expect(
    await date.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return (
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el
      );
    }),
  ).toBe(true);
});

test("保存备注后仍能继续提交步骤和重复规则，延迟回读期间新分类与时间不重复写入", async ({
  app,
}) => {
  const { page, call } = app;
  const old = await call("create_tag", { name: "已删除标签" });
  const { id } = await call("save_task", {
    task: { title: "混合编辑", tag_ids: [old.id] },
  });
  await call("delete_tag", { id: old.id });
  await page.reload();
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog"),
    notes = d.getByLabel("备注");
  await notes.fill("新备注");
  await draftCategory(d, "标签", "新标签");
  await draftCategory(d, "所属清单", "新清单");
  await d.getByLabel("提醒时间").fill("2027-02-01T17:15");
  await d.getByText("重复任务", { exact: true }).click();
  const interval = d.getByLabel("间隔");
  await interval.fill("3");
  await d.locator("summary").filter({ hasText: "任务步骤" }).click();
  const step = d.getByLabel("步骤名称");
  await step.fill("检查草稿");
  const read = app.holdNextReply("get_task");
  try {
    await button(d, "保存").click();
    await expect(d).toContainText("任务已保存");
    await read.received;
    await expect(d).toContainText("重复规则和步骤尚未保存");
    await expect(interval).toHaveValue("3");
    await expect(step).toHaveValue("检查草稿");
    const row = await call("get_task", { id });
    expect(row.notes).toBe("新备注");
    expect(row.recurrence).toBeFalsy();
    expect(row.steps).toHaveLength(0);
    await expect(button(d, "所属清单")).toHaveText("新清单");
    await expect(button(d, "标签")).toHaveText("新标签");
    await button(d, "添加").click();
    await expect(d.getByRole("checkbox", { name: "检查草稿" })).toBeVisible();
    await expect(d).toContainText("重复规则尚未保存");
    await button(d, "保存重复规则").click();
    await expect(d).not.toContainText("重复规则尚未保存");
    await notes.fill("后续备注");
    await button(d, "保存").click();
    await expect(d).toHaveCount(0);
  } finally {
    read.release();
  }
  await app.restart();
  const snapshot = await call("snapshot");
  expect(snapshot.lists).toHaveLength(2);
  expect(snapshot.tags).toHaveLength(2);
  expect(await call("get_task", { id })).toMatchObject({
    notes: "后续备注",
    steps: [{ title: "检查草稿" }],
    recurrence: { interval: 3 },
    list_id: snapshot.lists.find((x) => x.name === "新清单").id,
    tag_ids: [snapshot.tags.find((x) => x.name === "新标签").id],
    reminder: { at: "2027-02-01T09:15:00.000Z", timezone: "Asia/Hong_Kong" },
  });
});

test("步骤草稿在普通保存失败或等待时保留，明确放弃才关闭", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "初始" } });
  await page.reload();
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog");
  const title = d.getByLabel("任务标题");
  await title.fill("长".repeat(800));
  await d.locator("summary").filter({ hasText: "任务步骤" }).click();
  const step = d.getByLabel("步骤名称");
  await step.fill("未添加");
  await button(d, "保存").click();
  await expect(d.getByRole("alert")).toBeVisible();
  await expect(step).toHaveValue("未添加");
  await title.fill("新标题");
  const reply = app.holdNextReply("save_task");
  try {
    await button(d, "保存").click();
    await reply.received;
    await expect(step).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(d).toBeVisible();
  } finally {
    reply.release();
  }
  await expect(d).toContainText("任务已保存。步骤尚未保存");
  await expect(step).toBeEnabled();
  await page.keyboard.press("Escape");
  await button(d, "继续编辑").click();
  await expect(step).toHaveValue("未添加");
  await button(d, "关闭").click();
  await button(d, "放弃草稿并关闭").click();
  await expect(d).toHaveCount(0);
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject({
    title: "新标题",
    steps: [],
  });
});

for (const detail of [true, false]) {
  test(`${detail ? "详情" : "快速新增"}不向任务添加编辑期间删除的标签，保留本地同名新标签`, async ({
    app,
  }) => {
    const { page, call } = app;
    const old = await call("create_tag", { name: "同名" });
    const live = await call("create_tag", { name: "可用" });
    if (detail) await call("save_task", { task: { title: "编辑标签" } });
    await page.reload();
    if (detail) await page.locator(".task-content").click();
    const root = detail ? page.getByRole("dialog") : quick(page);
    if (!detail) await root.locator("#quick-title").fill("编辑标签");
    const tag = button(root, "标签");
    await tag.click();
    for (const name of [old.name, live.name])
      await root.getByRole("checkbox", { name, exact: true }).check();
    await page.keyboard.press("Escape");
    await draftCategory(root, "标签", old.name);
    if (!detail) await button(root, "更多").click();
    await root.getByLabel("备注").fill("保留输入");
    const change = await call("delete_tag", { id: old.id });
    const read = app.observeReply("workspace_meta");
    await app.notify();
    expect((await read).tags).toContainEqual(
      expect.objectContaining({
        id: old.id,
        version: change.version,
        deleted: true,
      }),
    );
    await expect(tag).toHaveText("可用, 同名");
    expect.soft(await root.innerText()).toContain("标签已删除");
    const result = app.observeReply("save_task");
    await button(root, "保存").click();
    const saved = await result;
    expect(app.requests("save_task")).toMatchObject([
      {
        task: { add_tags: [live.id], remove_tags: [] },
        new_tags: [{ name: old.name }],
      },
    ]);
    await app.restart();
    const { tasks, tags } = await call("snapshot");
    const fresh = tags.filter((t) => !t.deleted && t.name === old.name);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].id).not.toBe(old.id);
    expect(tasks).toMatchObject([
      { id: saved.id, notes: "保留输入", title: "编辑标签" },
    ]);
    expect(tasks[0].tag_ids.sort()).toEqual([live.id, fresh[0].id].sort());
  });
}

test("选择摘要 · 空提示、一个带逗号的标签和两个标签指向不同保存结果", async ({
  app,
}) => {
  const { call, page } = app;
  const tags = [];
  for (const name of ["选择标签", '"选择标签"', "甲", "乙", "甲, 乙", "乙, 甲"])
    tags.push(await call("create_tag", { name }));
  const list = await call("create_list", { name: "请重新选择清单" });
  await page.reload();
  const q = quick(page),
    title = q.locator("#quick-title");
  const trigger = button(q, "标签"),
    target = button(q, "所属清单");
  const summaries = [],
    saved = [];
  let pair;
  for (const selection of [[], [0], [1], [2, 3], null]) {
    const which = selection ?? [tags.findIndex((tag) => tag.name === pair)];
    await title.fill("操作 " + summaries.length);
    await target.click();
    await q.getByRole("radio", { name: list.name, exact: true }).click();
    await expect(target).toHaveAttribute("aria-expanded", "false");
    expect.soft(await target.innerText()).not.toBe(list.name);
    if (which.length) {
      await trigger.press("Enter");
      for (const i of which)
        await q
          .getByRole("checkbox", { name: tags[i].name, exact: true })
          .press("Space");
      await page.keyboard.press("Escape");
    }
    const summary = await trigger.innerText();
    if (which.length === 2) {
      expect(["甲, 乙", "乙, 甲"]).toContain(summary);
      pair = summary;
    }
    summaries.push([summary, await trigger.getAttribute("aria-description")]);
    saved.push(which.map((i) => tags[i].id).sort());
    await title.press("Enter");
    await expect(title).toHaveValue("");
  }
  await app.restart();
  const { tasks } = await call("snapshot");
  expect(tasks).toHaveLength(saved.length);
  saved.forEach((tag_ids, i) =>
    expect(tasks.find((t) => t.title === "操作 " + i)).toMatchObject({
      list_id: list.id,
      tag_ids,
    }),
  );
  for (const field of [0, 1])
    expect
      .soft(new Set(summaries.map((s) => s[field])).size)
      .toBe(summaries.length);
});
