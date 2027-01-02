import { test, expect, jump, hold, draftCategory } from "./fixture.mjs";
import { listPair } from "./list-pair.mjs";

const button = (scope, name) =>
  scope.getByRole("button", { name, exact: true });
const action = {
  标星: "update_task",
  恢复: "restore_task",
  选择: "check_task_selection",
  删除: "delete_task",
  保存: "save_task",
  步骤: "add_step",
  排序: "save_view",
};
for (const [entry, op] of Object.entries(action)) {
  test("新增同名清单 · " + entry, async ({ app }) => {
    const { page, call } = app;
    const { a, b, snapshot } = await listPair(app, true);
    const dialog = page.getByRole("dialog");
    const row = a.row.locator("..");
    if (entry === "恢复") await call("delete_task", { id: a.id });
    const prepare = async () => {
      await expect(a.row).toBeVisible();
      switch (entry) {
        case "标星":
          return row.locator("button.star");
        case "恢复":
          await jump(page, "trash");
          return button(row, "恢复任务");
        case "选择":
          await button(page, "选择").click();
          return row.getByRole("checkbox");
        case "排序":
          await jump(page, "list/" + a.list.id);
          await page.getByLabel("排序方式").selectOption("manual");
          return button(page, "保存排序");
        default:
          await a.row.click();
          if (entry === "删除") {
            await button(dialog, "删除任务").click();
            return button(dialog, "移至回收站");
          }
          if (entry === "步骤") {
            await dialog
              .locator("summary")
              .filter({ hasText: "任务步骤" })
              .click();
            await dialog.getByLabel("步骤名称").fill("核对文件");
            return button(dialog, "添加");
          }
          await dialog.getByLabel("备注").fill("新备注");
          return button(dialog, "保存");
      }
    };
    // The task and both original lists keep their versions. The new
    // namesake arrives via the local command or an offline merge.
    const create = {
      op: "create_list",
      input: { name: a.list.name, group_id: b.group.id },
    };
    const peer = entry === "标星" || entry === "排序";
    if (peer) await call("test_prepare_peer", [create]);
    await page.reload();
    if (entry === "恢复") await jump(page, "trash");
    const first = await prepare();
    const pending = app.holdNextRequest(op);
    await first.click();
    const request = await pending.received;
    expect(entry === "排序" ? request.list_id : request.id).toBe(
      entry === "排序" ? a.list.id : a.id,
    );
    let before, meta;
    try {
      if (peer) await call("test_merge_peer");
      else await call(create.op, create.input);
      before = await snapshot();
      meta = await call("workspace_meta");
    } finally {
      pending.release();
    }
    const result = await pending.delivered.then(
      () => "saved",
      (err) => err.message,
    );
    expect(await snapshot()).toEqual(before);
    expect((await call("workspace_meta")).revision).toEqual(meta.revision);
    expect(result).toBe("stale_version");
    if (entry === "选择") await expect(first).not.toBeChecked();
    expect(app.requests(op)).toHaveLength(1);
    await app.restart();
    if (entry === "恢复") await jump(page, "trash");
    else await jump(page, "all");
    await expect(a.row).toContainText("工作 / 项目");
    const current = await prepare();
    const saved = app.observeReply(op);
    await current.click();
    await saved;
    expect(app.requests(op)).toHaveLength(2);
    if (entry === "选择") await expect(current).toBeChecked();
    await app.restart();
    const after = await snapshot();
    expect(after[1]).toEqual(before[1]);
    if (entry === "排序") {
      expect((await call("workspace_meta")).views).toContainEqual(
        expect.objectContaining({ id: a.list.id, sort: "manual" }),
      );
    }
    if (entry === "选择" || entry === "排序")
      expect(after[0]).toEqual(before[0]);
    else {
      expect(after[0].events).toHaveLength(before[0].events.length + 1);
      expect(after[0].task).toMatchObject(
        {
          标星: { priority: "important" },
          恢复: { deleted: false },
          删除: { deleted: true },
          保存: { notes: "新备注" },
          步骤: { steps: [{ title: "核对文件" }] },
        }[entry],
      );
    }
  });
}

for (const entry of [
  "保存按钮",
  "二次删除确认",
  "步骤草稿",
  "原名与删除确认",
]) {
  test("限定名交换后又换回 · " + entry, async ({ app }) => {
    const { page, call } = app;
    const raw = entry === "原名与删除确认";
    const { a, b, swap, snapshot } = await listPair(app, raw);
    await page.reload();
    await a.row.click();
    const d = page.getByRole("dialog");
    const label = button(d, "所属清单");
    await expect(label).toHaveText(raw ? "项目" : "工作 / 项目");
    const remove = entry === "二次删除确认" || raw,
      step = entry === "步骤草稿";
    if (remove) await button(d, "删除任务").click();
    else if (step) {
      await d.locator("summary").filter({ hasText: "任务步骤" }).click();
      await d.getByLabel("步骤名称").fill("核对文件");
    } else await d.getByLabel("备注").fill("新备注");
    const op = remove ? "delete_task" : step ? "add_step" : "save_task";
    const control = button(d, remove ? "移至回收站" : step ? "添加" : "保存");
    const release = !remove && !step && (await hold(page, control, true));
    const before = await snapshot();
    for (const back of [false, true]) {
      if (raw)
        await call("rename_list", {
          id: a.list.id,
          name: back ? "项目" : "备选",
        });
      else if (!back) await swap();
      else {
        await call("rename_group", { id: a.group.id, name: "工作" });
        await call("rename_group", { id: b.group.id, name: "个人" });
      }
      const detail = app.observeReply("get_task");
      await app.notify();
      await detail;
      await expect(label).toHaveText(
        raw ? (back ? "项目" : "备选") : back ? "工作 / 项目" : "个人 / 项目",
      );
    }
    if (release) await release();
    else if (await control.isVisible())
      await control.evaluate((el) => el.click());
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(app.requests(op)).toHaveLength(0);
    expect(await snapshot()).toEqual(before);
    if (remove) await button(d, "删除任务").click();
    if (step) {
      await expect(d.getByLabel("步骤名称")).toHaveValue("核对文件");
      await button(d, "确认当前任务").click();
    }
    const saved = app.observeReply(op);
    await control.click();
    await saved;
    await app.restart();
    const after = await snapshot();
    expect(after[1]).toEqual(before[1]);
    expect(after[0].events).toHaveLength(before[0].events.length + 1);
    expect(after[0].task).toMatchObject(
      remove
        ? { deleted: true }
        : step
          ? { steps: [{ title: "核对文件" }] }
          : { notes: "新备注" },
    );
  });
}

for (const keyboard of [false, true]) {
  test(
    "选清单按住期间更换限定名 · " + (keyboard ? "键盘" : "鼠标"),
    async ({ app }) => {
      const { page, call } = app;
      const { a, b, swap } = await listPair(app);
      await page.reload();
      await a.row.click();
      const d = page.getByRole("dialog");
      const label = button(d, "所属清单");
      await label.click();
      const choice = d.getByRole("radio", { name: "个人 / 项目" });
      const release = await hold(page, choice, keyboard);
      await swap();
      const read = app.observeReply("get_task");
      await app.notify();
      await read;
      await expect(label).toHaveText("个人 / 项目");
      await release();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      expect(await label.innerText()).toBe("个人 / 项目");
      await expect(choice).toBeChecked();
      await d.getByRole("radio", { name: "工作 / 项目" }).click();
      await expect(label).toHaveText("工作 / 项目");
      const done = app.observeReply("save_task");
      await button(d, "保存").click();
      await done;
      expect(app.requests("save_task")).toHaveLength(1);
      await app.restart();
      expect((await call("get_task", { id: a.id })).list_id).toBe(b.list.id);
    },
  );
}

test("详情先于目录显示新的限定名，首个步骤写入只发给所见任务", async ({
  app,
}) => {
  const { a, b, swap } = await listPair(app);
  const { page, call } = app;
  await page.reload();
  await expect(a.row).toContainText("工作 / 项目");
  await swap();
  const held = app.holdNextReply("workspace_meta");
  try {
    await app.notify();
    await held.received;
    await a.row.click();
    const dialog = page.getByRole("dialog");
    const label = button(dialog, "所属清单");
    await expect(label).toBeVisible();
    expect(await label.innerText()).toBe("个人 / 项目");
    await dialog.locator("summary").filter({ hasText: "任务步骤" }).click();
    await dialog.getByLabel("步骤名称").fill("校验");
    const applied = app.observeReply("add_step");
    await button(dialog, "添加").click();
    await applied;
  } finally {
    held.release();
  }
  expect(app.requests("add_step").map((r) => r.id)).toEqual([a.id]);
  await app.restart();
  expect((await call("get_task", { id: a.id })).steps).toMatchObject([
    { title: "校验" },
  ]);
  expect((await call("get_task", { id: b.id })).steps).toEqual([]);
});

test("详情先到时不把旧目录的另一个选项也显示成新归属", async ({ app }) => {
  const { a, b, swap } = await listPair(app);
  const { page, call } = app;
  await page.reload();
  await expect(a.row).toContainText("工作 / 项目");
  await swap();
  const held = app.holdNextReply("workspace_meta");
  const dialog = page.getByRole("dialog");
  const label = button(dialog, "所属清单");
  try {
    await app.notify();
    await held.received;
    await a.row.click();
    await label.click();
    await expect(dialog.getByRole("radio")).toHaveCount(3);
    const visible = await dialog.locator(".pick-option").allInnerTexts();
    expect(new Set(visible).size).toBe(visible.length);
    expect(await label.innerText()).toBe("个人 / 项目");
    await expect(
      dialog.getByRole("radio", { name: "个人 / 项目", exact: true }),
    ).toBeChecked();
  } finally {
    held.release();
  }
  await held.delivered;
  await dialog.getByRole("radio", { name: "工作 / 项目", exact: true }).click();
  const save = app.observeReply("save_task");
  await button(dialog, "保存").click();
  await save;
  expect(app.requests("save_task")).toHaveLength(1);
  await app.restart();
  expect((await call("get_task", { id: a.id })).list_id).toBe(b.list.id);
});

test("未保存的同名清单不改变现有选项的归属依据", async ({ app }) => {
  const { page, call } = app;
  const { a, b } = await listPair(app, true);
  await page.reload();
  await b.row.click();
  const d = page.getByRole("dialog");
  await draftCategory(d, "所属清单", "项目");
  const label = button(d, "所属清单");
  await label.click();
  await expect(d.getByRole("radio")).toHaveCount(4);
  const options = await d.locator(".pick-option").allInnerTexts();
  expect(new Set(options).size).toBe(4);
  expect(options).toContain("项目");
  await d.getByRole("radio", { name: "项目", exact: true }).click();
  const save = app.holdNextRequest("save_task");
  await button(d, "保存").click();
  await save.received;
  try {
    await call("rename_group", { id: a.group.id, name: "团队" });
  } finally {
    save.release();
  }
  await save.delivered;
  await app.restart();
  expect((await call("get_task", { id: b.id })).list_id).toBe(a.list.id);
  expect(
    (await call("list_lists")).lists.filter((x) => x.name === "项目"),
  ).toHaveLength(1);
});

test("限定路径文字未变但分组身份已替换，旧标星失效后可以重新选择", async ({
  app,
}) => {
  const { page, call } = app;
  const { a, b, snapshot } = await listPair(app);
  await page.reload();
  await expect(a.row).toContainText("工作 / 项目");
  const before = await snapshot();
  const star = a.row.locator("..").locator(".star");
  const pending = app.holdNextRequest("update_task");
  await star.click();
  await pending.received;
  try {
    await call("rename_group", { id: a.group.id, name: "旧工作" });
    const group = await call("create_group", { name: "工作" });
    await call("rename_list", { id: a.list.id, group_id: group.id });
  } finally {
    pending.release();
  }
  const result = await pending.delivered.then(
    () => "saved",
    (e) => e.message,
  );
  expect(await snapshot()).toEqual(before);
  expect(result).toBe("stale_version");
  await app.restart();
  await expect(a.row).toContainText("工作 / 项目");
  const saved = app.observeReply("update_task");
  await star.click();
  await saved;
  expect(app.requests("update_task").map((r) => r.id)).toEqual([a.id, a.id]);
  await app.restart();
  expect((await call("get_task", { id: a.id })).priority).toBe("important");
  expect((await call("get_task", { id: b.id })).priority).toBe("normal");
});
