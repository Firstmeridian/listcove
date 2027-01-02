import { test, expect, jump, hold, quick, draftCategory } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const saveRequests = (app) => app.requests("save_task");
async function readTask(app, id) {
  const { call } = app;
  return {
    task: await call("get_task", { id, include_list: true }),
    history: (await call("history", { id })).events,
  };
}
async function notify(app) {
  const meta = app.observeReply("workspace_meta");
  await app.notify();
  return meta;
}
async function withTags(app, entry, remove) {
  const { call, page } = app;
  const a = await call("create_tag", { name: "工作" });
  const b = await call("create_tag", { name: "私人" });
  const existing = entry === "详情";
  const task =
    existing &&
    (await call("save_task", {
      task: { title: "问卷", add_tags: remove ? [a.id, b.id] : [] },
    }));
  await page.reload();
  const root = entry === "快速" ? quick(page) : page.getByRole("dialog");
  if (existing) await page.locator("#task-entry-" + task.id).click();
  else if (entry === "快速") await root.locator("#quick-title").fill("问卷");
  else {
    await jump(page, "calendar");
    await button(page, "添加任务").click();
    await root.getByLabel("任务标题").fill("问卷");
  }
  const notes = root.getByLabel("备注");
  if (entry === "快速") await button(root, "更多").click();
  await notes.fill("周五");
  const tags = button(root, "标签");
  async function toggle(name, checked) {
    await tags.click();
    const option = root.getByRole("checkbox", { name, exact: true });
    await option.setChecked(checked);
    await page.keyboard.press("Escape");
  }
  async function swap(back = false) {
    await call("rename_tag", { id: a.id, name: back ? a.name : b.name });
    await call("rename_tag", { id: b.id, name: back ? b.name : a.name });
  }
  return {
    a,
    b,
    task,
    root,
    notes,
    tags,
    save: button(root, "保存"),
    toggle,
    swap,
  };
}

for (const [entry, remove, phase] of [
  ["详情", false, "按住"],
  ["详情", true, "按住"],
  ["详情", true, "在途"],
  ["详情", false, "重名"],
  ["详情", false, "同名消失"],
  ["快速", false, "在途"],
  ["快速", false, "改回后快捷保存"],
  ["日历", false, "在途"],
  ["日历", false, "按住"],
  ["日历", false, "改回后快捷保存"],
]) {
  test(
    [entry, remove ? "移除" : "新增", "仅标签选择时的目标有效", phase].join(
      " · ",
    ),
    async ({ app }) => {
      const { page, call } = app;
      const { a, b, task, root, notes, save, toggle, swap, tags } =
        await withTags(app, entry, remove);
      const vanished = phase === "同名消失",
        duplicate = phase === "重名";
      const twin = vanished && (await call("create_tag", { name: a.name }));
      if (twin) await notify(app);
      const suffix = "工作 · " + a.id.slice(0, 8);
      await toggle(twin ? suffix : a.name, !remove);
      const flight = phase === "在途" && app.holdNextRequest("save_task");
      const shortcut = phase === "改回后快捷保存";
      const release =
        !flight &&
        !shortcut &&
        (await hold(page, save, remove || entry === "日历"));
      if (flight) {
        await save.click();
        await flight.received;
      }
      let revision, before;
      try {
        if (vanished) await call("delete_tag", { id: twin.id });
        else if (duplicate) await call("create_tag", { name: a.name });
        else await swap();
        if (!flight) {
          await notify(app);
          await expect(tags).toHaveText(
            vanished || remove ? "工作" : duplicate ? suffix : "私人",
          );
          if (shortcut) {
            await swap(true);
            await notify(app);
            await expect(tags).toHaveText("工作");
          }
        }
        revision = (await call("workspace_meta")).revision;
        before = task && (await readTask(app, task.id));
      } finally {
        if (flight) flight.release();
        else if (release) await release();
        else await notes.press("Control+Enter");
      }
      if (flight) {
        await expect(flight.delivered).rejects.toThrow(/stale_version/);
        await expect(root.getByRole("alert")).toContainText("未执行");
      } else {
        await expect
          .poll(
            async () =>
              saveRequests(app).length > 0 ||
              (await root
                .getByText(/操作期间内容已更新|标签已变化/)
                .first()
                .isVisible()),
          )
          .toBeTruthy();
      }
      const count = flight ? 1 : 0;
      expect(saveRequests(app)).toHaveLength(count);
      expect((await call("workspace_meta")).revision).toBe(revision);
      if (task) expect(await readTask(app, task.id)).toEqual(before);
      else expect((await call("snapshot")).tasks).toHaveLength(0);
      await expect(notes).toHaveValue("周五");
      // Explicitly reverse just this stale delta, then select today's 工作.
      await expect(button(root, "撤回失效的标签更改")).toBeVisible();
      await notes.press("Control+Enter");
      expect(saveRequests(app)).toHaveLength(count);
      await button(root, "撤回失效的标签更改").click();
      await toggle(duplicate ? suffix : "工作", !remove);
      const saved = app.observeReply("save_task");
      await save.click();
      const { id } = await saved;
      expect(saveRequests(app)).toHaveLength(count + 1);
      if (task) expect(id).toBe(task.id);
      await app.restart();
      const after = await readTask(app, id);
      const expected =
        remove || vanished || duplicate || shortcut ? a.id : b.id;
      expect(after.task).toMatchObject({
        id,
        notes: "周五",
        tag_ids: [expected],
      });
      expect(after.history).toHaveLength(
        (before ? before.history.length : 0) + 1,
      );
    },
  );
}
for (const change of ["仅备注", "仅改旁项", "先换再选", "丢失回复"]) {
  test("未参与编辑的标签不拦截保存 · " + change, async ({ app }) => {
    const { call, page } = app;
    const remove = change === "仅改旁项";
    const { a, b, task, notes, save, toggle, swap } = await withTags(
      app,
      "详情",
      remove || change === "仅备注",
    );
    if (change === "先换再选") {
      await swap();
      await notify(app);
    }
    if (change !== "仅备注") await toggle("工作", !remove);
    const lost = change === "丢失回复" && app.dropNextReply("save_task");
    if (lost) {
      await save.click();
      await lost;
      await expect(page.getByRole("alert")).toContainText("保存结果未确认");
    }
    const release = await hold(page, save, true);
    if (remove) await call("rename_tag", { id: b.id, name: "其他" });
    else if (change !== "先换再选") await swap();
    await notify(app);
    const before = await readTask(app, task.id);
    const saved = app.observeReply("save_task");
    await release();
    await saved;
    expect(saveRequests(app)).toHaveLength(lost ? 2 : 1);
    if (lost) expect(saveRequests(app)[0]).toEqual(saveRequests(app)[1]);
    await app.restart();
    const after = await readTask(app, task.id);
    expect(after.task.notes).toBe("周五");
    expect(after.task.tag_ids.sort()).toEqual(
      (change === "仅备注" ? [a.id, b.id] : [lost ? a.id : b.id]).sort(),
    );
    expect(after.history).toHaveLength(before.history.length + (lost ? 0 : 1));
  });
}

for (const readBack of [false, true]) {
  for (const change of [
    "重名",
    "删除",
    "视觉重名",
    "改名",
    "无关标签",
    "移组",
    "其他任务",
  ]) {
    test(
      "普通保存核对刚建的来源 · " +
        (readBack ? "目录已到" : "目录未到") +
        " · " +
        change,
      async ({ app }) => {
        const { page, call } = app;
        const { id } = await call("save_task", { task: { title: "对账" } });
        await page.reload();
        await page.locator("#task-entry-" + id).click();
        const d = page.getByRole("dialog"),
          save = button(d, "保存"),
          list = button(d, "所属清单");
        await d.locator("summary").filter({ hasText: "任务步骤" }).click();
        const draft = d.getByLabel("步骤名称"),
          notes = d.getByLabel("备注");
        await draft.fill("核对原始单据");
        await draftCategory(d, "所属清单", "新来源");
        const metadata = app.holdNextReply("workspace_meta");
        const reject = ["重名", "删除", "视觉重名", "改名"].includes(change);
        let source, before;
        try {
          const created = app.observeReply("save_task");
          await save.click();
          source = (await created).list_id;
          await metadata.received;
          if (readBack) {
            metadata.release();
            await metadata.delivered;
            await expect(list).toHaveText("新来源");
          } else await expect(list).toContainText("正在更新清单信息");
          await notes.fill("核对完毕");
          switch (change) {
            case "重名":
            case "视觉重名":
              await call("create_list", {
                name: change === "重名" ? "新来源" : "新来源\uFEFF",
              });
              break;
            case "删除":
              await call("delete_list", { id: source });
              break;
            case "改名":
              await call("rename_list", { id: source, name: "新项目" });
              break;
            case "无关标签":
              await call("create_tag", { name: "纸质" });
              break;
            case "其他任务":
              await call("save_task", { task: { title: "额外" } });
              break;
            case "移组":
              await call("rename_list", {
                id: source,
                name: "新来源",
                group_id: (await call("create_group", { name: "新分组" })).id,
              });
              break;
          }
          const revision = (await call("workspace_meta")).revision;
          before = await readTask(app, id);
          const next = app.observeReply("save_task").then(
            () => "saved",
            (e) => e.message,
          );
          await notes.press("Control+Enter");
          expect(await next).toBe(reject ? "stale_version" : "saved");
          if (reject) {
            expect((await call("workspace_meta")).revision).toBe(revision);
            expect(await readTask(app, id)).toEqual(before);
            await expect(d.getByRole("alert")).toContainText("未执行");
            await expect(notes).toHaveValue("核对完毕");
          }
        } finally {
          if (!readBack) metadata.release();
        }
        await metadata.delivered;
        await expect(draft).toHaveValue("核对原始单据");
        if (reject) {
          await button(d, "确认当前任务").click();
          const retry = app.observeReply("save_task");
          await save.click();
          await retry;
        }
        expect(saveRequests(app)).toHaveLength(reject ? 3 : 2);
        await app.restart();
        const result = await readTask(app, id);
        expect(result.task).toMatchObject({
          id,
          notes: "核对完毕",
          list_id: source,
          steps: [],
        });
        expect(result.history).toHaveLength(before.history.length + 1);
        expect(saveRequests(app)[1].expected_lists?.items[source]).toEqual({
          name: "新来源",
        });
      },
    );
  }
}

test("新建保留名清单不能用未限定的回执推定来源，补读失败只重试读取", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "归档" } });
  await page.reload();
  await page.locator("#task-entry-" + id).click();
  const dialog = page.getByRole("dialog"),
    notes = dialog.getByLabel("备注");
  const save = button(dialog, "保存");
  await draftCategory(dialog, "所属清单", "未归属清单");
  await dialog.locator("summary").filter({ hasText: "任务步骤" }).click();
  await dialog.getByLabel("步骤名称").fill("保留我");
  const held = app.holdNextReply("workspace_meta");
  let source;
  try {
    const created = app.observeReply("save_task");
    await save.click();
    source = (await created).list_id;
    await held.received;
    const before = await readTask(app, id);
    await notes.fill("已核对");
    app.failNextRead("get_task");
    await notes.press("Control+Enter");
    await expect
      .poll(
        async () =>
          saveRequests(app).length > 1 ||
          (await button(dialog, "重新读取").isVisible()),
      )
      .toBeTruthy();
    expect(saveRequests(app)).toHaveLength(1);
    expect(await readTask(app, id)).toEqual(before);
    await expect(notes).toHaveValue("已核对");
    const read = app.observeReply("get_task");
    await button(dialog, "重新读取").click();
    expect((await read).active_list.id).toBe(source);
    await expect(button(dialog, "所属清单")).toContainText(
      "无分组 / 未归属清单",
    );
    await save.click();
    expect(saveRequests(app)).toHaveLength(1);
    await button(dialog, "确认原清单").click();
    const next = app.observeReply("save_task");
    await save.click();
    expect(await next).toMatchObject({
      id,
      notes: "已核对",
      list_id: source,
      steps: [],
    });
    expect(
      saveRequests(app)[1].expected_lists.items[source].qualifier.group_id,
    ).toBeNull();
  } finally {
    held.release();
  }
  await held.delivered;
  await expect(dialog.getByLabel("步骤名称")).toHaveValue("保留我");
  await app.restart();
  expect((await readTask(app, id)).task).toMatchObject({
    id,
    notes: "已核对",
    list_id: source,
    steps: [],
  });
});

for (const removeFirst of [true, false])
  for (const changedTarget of [true, false]) {
    test(
      "重试前反向选择 · 首次" +
        (removeFirst ? "移除" : "添加") +
        " · " +
        (changedTarget ? "所选标签" : "无关标签") +
        "改名再改回",
      async ({ app }) => {
        const { a, b, task, root, notes, save, tags, toggle } = await withTags(
          app,
          "详情",
          removeFirst,
        );
        const ids = async () =>
          (await readTask(app, task.id)).task.tag_ids.slice().sort();
        const before = await ids();
        await toggle(a.name, !removeFirst);
        const lost = app.dropNextReply("save_task");
        await save.click();
        const receipt = await lost;
        await expect(root.getByRole("alert")).toContainText("保存结果未确认");
        expect(await ids()).toEqual((removeFirst ? [b.id] : [a.id]).sort());
        await toggle(a.name, removeFirst);
        await tags.click();
        const other = changedTarget ? a : b;
        for (const name of ["复核名称", other.name]) {
          await app.call("rename_tag", { id: other.id, name });
          await notify(app);
          await expect(
            root.getByRole("checkbox", { name, exact: true }),
          ).toBeVisible();
        }
        await app.page.keyboard.press("Escape");
        const prior = await readTask(app, task.id);
        const revision = (await app.call("workspace_meta")).revision;
        const replay = app.observeReply("save_task");
        await button(root, "重试上次保存").click();
        expect(await replay).toEqual(receipt);
        expect(saveRequests(app)[1]).toEqual(saveRequests(app)[0]);
        expect(await readTask(app, task.id)).toEqual(prior);
        const undo = button(root, "撤回失效的标签更改");
        if (changedTarget) {
          await expect(undo).toBeVisible();
          await notes.press("Control+Enter");
          await expect(undo).toBeVisible();
          expect(saveRequests(app)).toHaveLength(2);
          expect((await app.call("workspace_meta")).revision).toBe(revision);
          await undo.click();
          await toggle(a.name, removeFirst);
        } else await expect(undo).toHaveCount(0);
        await notes.press("Control+Enter");
        await expect(root).toHaveCount(0);
        expect(saveRequests(app)).toHaveLength(3);
        expect(
          saveRequests(app)[2].task[removeFirst ? "add_tags" : "remove_tags"],
        ).toEqual([a.id]);
        await app.restart();
        expect(await ids()).toEqual(before);
        expect((await readTask(app, task.id)).history).toHaveLength(
          prior.history.length + 1,
        );
      },
    );
  }
