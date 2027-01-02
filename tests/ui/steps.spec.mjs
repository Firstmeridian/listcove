import { reviewedList, test, expect, draftCategory } from "./fixture.mjs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

async function openConflict(app, removed) {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "交付" } });
  const {
    steps: [{ id: step_id }],
  } = await call("add_step", { id, title: "核对清单" });
  // Use an extra independent edit to arrange both visible winners.
  const notes = { id, notes: "保留备注" };
  await call("test_prepare_peer", [
    ...(removed ? [] : [{ op: "update_task", input: notes }]),
    { op: "set_step", input: { id, step_id, completed: true } },
  ]);
  if (removed) await call("update_task", notes);
  await call("remove_step", { id, step_id });
  await call("test_merge_peer");
  await app.restart();
  const current = await call("get_task", { id });
  expect(current.steps).toHaveLength(removed ? 0 : 1);
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  await dialog.locator("summary").filter({ hasText: "有冲突待处理" }).click();
  const conflict = dialog.locator(".conflict").filter({ hasText: "步骤冲突" });
  await expect(conflict).toContainText("核对清单 · 已完成");
  await expect(conflict).toContainText("已移除");
  return { id, step_id, dialog, conflict };
}

test("步骤删除暂时胜出时可保留原步骤，同一窗口的备注草稿仍能保存", async ({
  app,
}) => {
  const { id, step_id, dialog, conflict } = await openConflict(app, true);
  await dialog.getByLabel("备注").fill("后改备注");
  const pending = app.holdNextReply("get_task");
  try {
    await conflict.getByRole("button", { name: "保留此版本" }).click();
    await pending.received;
    await expect(conflict).toHaveCount(0);
    await expect(
      dialog.getByRole("checkbox", { name: "核对清单" }),
    ).toBeChecked();
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  } finally {
    pending.release();
  }
  await app.restart();
  const task = await app.call("get_task", { id });
  expect(task).toMatchObject({
    notes: "后改备注",
    steps: [{ id: step_id, title: "核对清单", completed: true }],
  });
  expect(task.conflicts).toEqual({});
});

test("步骤完成暂时胜出时可确认移除，过期选择不会覆盖后续编辑", async ({
  app,
}) => {
  const { id, step_id, dialog, conflict } = await openConflict(app, false);
  const remove = conflict.getByRole("button", { name: "确认移除" });
  const next = await app.call("add_step", { id, title: "另一窗口" });
  await remove.click();
  await expect(dialog.getByRole("alert")).toContainText("步骤未保存");
  const current = await app.call("get_task", { id });
  expect(current.version).toBe(next.version);
  expect(current.conflicts["step." + step_id]).toHaveLength(2);
  await expect(
    dialog.getByRole("checkbox", { name: "另一窗口" }),
  ).toBeVisible();
  await remove.click();
  await expect(conflict).toHaveCount(0);
  await app.restart();
  const task = await app.call("get_task", { id });
  expect(task.notes).toBe("保留备注");
  expect(task.steps).toEqual(next.steps.filter((step) => step.id !== step_id));
  expect(task.conflicts).toEqual({});
});

for (const same of [true, false]) {
  test(
    "同时解决两个步骤冲突 · " + (same ? "同名先移除" : "异名先保留"),
    async ({ app }) => {
      const { call, page } = app;
      const { id } = await call("save_task", { task: { title: "发票" } });
      const add = (title) => call("add_step", { id, title });
      const [a] = (await add("核对")).steps;
      const b = (await add(same ? "核对" : "提交")).steps.find(
        (s) => s.id !== a.id,
      );
      await call(
        "test_prepare_peer",
        [a, b].map((s) => ({
          op: "set_step",
          input: { id, step_id: s.id, completed: true },
        })),
      );
      for (const s of [b, a]) await call("remove_step", { id, step_id: s.id });
      await call("test_merge_peer");
      const task = () => call("get_task", { id });
      const key = (s) => "step." + s.id;
      const code = (s) => "#" + s.id.slice(-8);
      const initial = await task();
      expect(Object.keys(initial.conflicts).sort()).toEqual(
        [key(a), key(b)].sort(),
      );
      // One removal is the visible winner. Its ID is absent from the steps array.
      expect(initial.steps).toHaveLength(1);
      const before = await call("history", { id });
      await page.reload();
      await page.locator("#task-entry-" + id).click();
      const d = page.getByRole("dialog");
      await d.locator("summary").filter({ hasText: "有冲突待处理" }).click();
      await d.getByText("历史与字段恢复", { exact: true }).click();
      const panels = (label) =>
        d.locator(".conflict").filter({ hasText: label });
      const choices = panels("步骤冲突"),
        history = panels("冲突版本");
      await expect(choices).toHaveCount(2);
      await expect(history).toHaveCount(2);
      // Count descriptions on the actual controls before looking up a marker.
      const remove = d.getByRole("button", { name: "确认移除", exact: true });
      await expect(remove).toHaveCount(2);
      const descriptions = await remove.evaluateAll((nodes) =>
        nodes.map((node) =>
          node
            .getAttribute("aria-describedby")
            .split(/\s+/)
            .map((key) => document.getElementById(key).textContent)
            .join(" "),
        ),
      );
      expect(new Set(descriptions).size).toBe(2);
      for (const step of [a, b]) {
        const pattern = new RegExp(step.title + ".*" + code(step));
        const row = choices.filter({ hasText: code(step) });
        await expect(history.filter({ hasText: code(step) })).toHaveCount(1);
        for (const name of ["确认移除", "保留此版本"])
          await expect(
            row.getByRole("button", { name }),
          ).toHaveAccessibleDescription(pattern);
      }
      const resolve = async (step) => {
        const saved = app.observeReply("resolve_step");
        await choices
          .filter({ hasText: code(step) })
          .getByRole("button", { name: step === a ? "确认移除" : "保留此版本" })
          .press("Space");
        await saved;
      };
      const [first, second] = same ? [a, b] : [b, a];
      await resolve(first);
      await expect(choices).toHaveCount(1);
      await expect(choices).toContainText(code(second));
      expect((await task()).conflicts).toEqual({
        [key(second)]: initial.conflicts[key(second)],
      });
      await resolve(second);
      await expect(choices).toHaveCount(0);
      expect(app.requests("resolve_step").map((x) => x.step_id)).toEqual([
        first.id,
        second.id,
      ]);
      await call("test_merge_peer");
      await app.restart();
      const final = await task();
      expect(final.steps).toEqual([{ ...b, completed: true }]);
      expect(final.conflicts).toEqual({});
      expect((await call("history", { id })).events).toHaveLength(
        before.events.length + 2,
      );
    },
  );
}

test("附件刚保存且详情回读未返回时仍可连续添加和勾选步骤", async ({ app }) => {
  const { page, call, files, directory } = app;
  const { id } = await call("save_task", { task: { title: "交付" } });
  files.open = path.join(directory, "proof.txt");
  await writeFile(files.open, "check");
  await page.reload();
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  for (const label of ["任务步骤", "附件"])
    await dialog.locator("summary").filter({ hasText: label }).click();
  const pending = app.holdNextReply("get_task");
  try {
    await dialog.getByRole("button", { name: "选择文件…" }).click();
    await pending.received;
    for (const title of ["打包", "签收"]) {
      await dialog.getByLabel("步骤名称").fill(title);
      await dialog.getByRole("button", { name: "添加", exact: true }).click();
      const checkbox = dialog.getByRole("checkbox", { name: title });
      await checkbox.click();
      await expect(checkbox).toBeChecked();
    }
    await expect(dialog.getByText("proof.txt", { exact: false })).toBeVisible();
  } finally {
    pending.release();
  }
  await app.restart();
  const task = await call("get_task", { id });
  expect(task.steps.map((step) => step.title).sort()).toEqual(["打包", "签收"]);
  expect(task.steps.every((step) => step.completed)).toBe(true);
  expect(task.attachments).toMatchObject([{ name: "proof.txt" }]);
});
test("任务移动前后添加附件与步骤需要核对最新归属，保留独立草稿", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  const list = await call("create_list", { name: "新归属" });
  const { id } = await call("save_task", { task: { title: "原来的标题" } });
  files.open = path.join(directory, "归属.txt");
  await writeFile(files.open, "check");
  await page.reload();
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog"),
    btn = (name) => d.getByRole("button", { name, exact: true });
  for (const label of ["任务步骤", "附件"])
    await d.locator("summary").filter({ hasText: label }).click();
  const step = d.getByLabel("步骤名称");
  await step.fill("保留草稿");
  const p = await app.openWindow(),
    other = p.getByRole("dialog");
  await p.locator(".task-content").click();
  await other.locator("#detail-title").fill("另一窗口的标题");
  await other.getByRole("button", { name: "所属清单" }).click();
  await other.getByRole("radio", { name: "新归属" }).click();
  await other.getByRole("button", { name: "保存", exact: true }).click();
  await expect(other).toHaveCount(0);
  const choose = btn("选择文件…"),
    add = btn("添加"),
    review = btn("确认当前任务");
  await choose.click();
  await expect(d.getByRole("alert")).toContainText("附件操作未执行");
  await expect(choose).toBeDisabled();
  await expect(add).toBeDisabled();
  await expect(d.getByLabel("任务标题")).toHaveValue("原来的标题");
  await expect(btn("所属清单")).toHaveText("收集箱");
  await expect(
    d.getByRole("status").filter({ hasText: "另一窗口的标题" }),
  ).toContainText("新归属");
  expect((await call("get_task", { id })).attachments).toHaveLength(0);
  await review.click();
  await expect(choose).toBeEnabled();
  await call("update_task", { id, title: "再次更名" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(review).toBeVisible();
  await expect(choose).toBeDisabled();
  await expect(step).toHaveValue("保留草稿");
  await review.click();
  await choose.click();
  await expect(d).toContainText("归属.txt");
  await add.click();
  await expect(d.getByRole("checkbox", { name: "保留草稿" })).toBeVisible();
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject({
    title: "再次更名",
    list_id: list.id,
    steps: [{ title: "保留草稿" }],
    attachments: [{ name: "归属.txt" }],
  });
});
test("只修改备注无需重新确认，文件选择期间再次移动仍须拒绝旧写入", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  const { id } = await call("save_task", { task: { title: "同一任务" } });
  const list = await call("create_list", { name: "外部新清单" });
  files.open = path.join(directory, "proof.txt");
  await writeFile(files.open, "keep");
  await page.reload();
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog"),
    choose = d.getByRole("button", { name: "选择文件…" });
  await d.locator("summary").filter({ hasText: "附件" }).click();
  await call("update_task", { id, notes: "已改备注" });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await d.getByText("重复任务", { exact: true }).click();
  await expect(d).toContainText("核对标题、清单");
  await expect(choose).toBeEnabled();
  await page.exposeFunction("moveDuringPicker", () =>
    call("update_task", { id, list_id: list.id }),
  );
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "plugin:dialog|open") await window.moveDuringPicker();
      return invoke(cmd, args);
    };
  });
  await choose.click();
  await expect(d.getByRole("alert")).toContainText("附件操作未执行");
  await expect(choose).toBeDisabled();
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject({
    title: "同一任务",
    notes: "已改备注",
    list_id: list.id,
    attachments: [],
  });
});

test("文件选择期间删除清单不会写入未核对的任务，核对未归属后可以添加", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  const a = await call("create_list", { name: "原清单" });
  const { id } = await call("save_task", {
    task: { title: "归属待核对", list_id: a.id },
  });
  files.open = path.join(directory, "check.txt");
  await writeFile(files.open, "keep");
  await page.reload();
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog"),
    choose = d.getByRole("button", { name: "选择文件…" });
  await d.locator("summary").filter({ hasText: "附件" }).click();
  await page.exposeFunction("deleteDuringPicker", () =>
    call("delete_list", { id: a.id }),
  );
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "plugin:dialog|open") {
        window.__TAURI_INTERNALS__.invoke = invoke;
        await window.deleteDuringPicker();
      }
      return invoke(cmd, args);
    };
  });
  await choose.click();
  await expect(d.getByRole("alert")).toContainText("附件操作未执行");
  await expect(choose).toBeDisabled();
  await expect(
    d.getByRole("status").filter({ hasText: "当前任务" }),
  ).toContainText("未归属清单");
  expect((await call("get_task", { id })).attachments).toHaveLength(0);
  await d.getByRole("button", { name: "确认当前任务" }).click();
  await choose.click();
  await expect(d).toContainText("check.txt");
  await app.restart();
  expect(await call("get_task", { id })).toMatchObject({
    list_id: a.id,
    attachments: [{ name: "check.txt" }],
  });
});

const draftList = "本地草稿 C";
const stepTitle = "保留这一步";

async function openTarget(app, { chooseC = false, deleted = false } = {}) {
  const { page, call } = app;
  const a = await call("create_list", { name: "原清单 A" });
  if (chooseC) await call("create_list", { name: draftList });
  const task = await call("save_task", {
    task: { title: "核对归属", list_id: a.id },
  });
  if (deleted) await call("delete_list", { id: a.id });
  await page.reload();
  const initial = app.observeReply("get_task", (input) => input.id === task.id);
  await page.locator(".task-content").filter({ hasText: task.title }).click();
  const opened = await initial;
  expect(opened).toMatchObject({
    id: task.id,
    list_id: a.id,
    version: task.version,
  });
  expect(!!opened.unassigned).toBe(deleted);
  const dialog = page.getByRole("dialog");
  const button = (name) => dialog.getByRole("button", { name, exact: true });
  const choice = button("所属清单");
  await expect(choice).toHaveText(deleted ? "请重新选择清单" : a.name);
  if (chooseC) {
    await choice.click();
    await dialog.getByRole("radio", { name: draftList, exact: true }).click();
    await expect(choice).toHaveText(draftList);
  }
  for (const label of ["任务步骤", "附件", "重复任务"])
    await dialog.locator("summary").filter({ hasText: label }).click();
  return {
    id: task.id,
    task,
    a,
    dialog,
    choice,
    step: dialog.getByLabel("步骤名称"),
    target: dialog.getByRole("status").filter({ hasText: "当前任务" }),
    review: button("确认当前任务"),
    add: button("添加"),
    attach: button("选择文件…"),
    rule: button("保存重复规则"),
    save: button("保存"),
  };
}

async function storedTarget(app, id) {
  const { revision, lists } = await app.call("workspace_meta");
  const task = await app.call("get_task", { id });
  const list = lists.find((item) => item.id === task.list_id);
  const history = await app.call("history", { id });
  return { revision, task, list, history };
}

// A list edit may leave the task version unchanged. Check both replies the
// page received against the host before making any assertion about the gate.
async function refreshTarget(app, id, trigger = () => app.notify()) {
  const [meta, detail] = await Promise.all([
    app.observeReply("workspace_meta"),
    app.observeReply("get_task", (input) => input.id === id),
    trigger(),
  ]);
  const stored = await storedTarget(app, id);
  expect(meta.revision).toBe(stored.revision);
  expect(meta.lists).toContainEqual(stored.list);
  expect(detail).toMatchObject(stored.task);
  return stored;
}

async function checkGate(ui, needsReview) {
  await expect(ui.step).toHaveValue(stepTitle);
  expect({
    review: await ui.review.isVisible(),
    addStep: await ui.add.isEnabled(),
    attachFile: await ui.attach.isEnabled(),
    saveRule: await ui.rule.isEnabled(),
  }).toEqual({
    review: needsReview,
    addStep: !needsReview,
    attachFile: !needsReview,
    saveRule: !needsReview,
  });
}

async function requireReview(app, ui, current, previous, label) {
  // The host must reject the old basis before reading a non-existent file.
  await expect(
    app.call("add_attachment", {
      id: ui.id,
      expected_version: previous.task.version,
      expected_list_version: previous.list.version,
      path: path.join(app.directory, "不存在.txt"),
    }),
  ).rejects.toThrow(/^stale_version$/);
  expect(await storedTarget(app, ui.id)).toEqual(current);
  await checkGate(ui, true);
  await expect(ui.target).toContainText(current.task.title);
  await expect(ui.target).toContainText(label);
  for (const control of [ui.add, ui.attach, ui.rule])
    await control.evaluate((button) => button.click());
  for (const op of [
    "add_step",
    "add_attachment",
    "set_recurrence",
    "save_task",
  ])
    expect(app.requests(op), op).toEqual([]);
  expect(await storedTarget(app, ui.id)).toEqual(current);
}

async function saveAndReopen(app, ui, current, withFile = false) {
  const { id } = ui;
  await checkGate(ui, false);
  const choice = await ui.choice.innerText();
  const ordinary = app.requests("save_task");
  const listVersion = current.list.deleted ? null : current.list.version;
  let version = current.task.version;
  const contents = "核对后写入的附件";
  // The attachment receipt must let the next edit proceed while its read
  // is still in flight. This also checks the task version sent for the step.
  const read =
    withFile && app.holdNextReply("get_task", (input) => input.id === id);
  try {
    if (withFile) {
      app.files.open = path.join(app.directory, "核对后.txt");
      await writeFile(app.files.open, contents);
      await ui.attach.click();
      const attached = await read.received;
      expect(app.requests("add_attachment")).toEqual([
        {
          id,
          path: app.files.open,
          expected_version: version,
          ...(await app.owner()),
          ...reviewedList(current.list, true),
          expected_list_version: listVersion,
        },
      ]);
      expect(attached).toMatchObject({
        id,
        list_id: current.task.list_id,
        attachments: [{ name: "核对后.txt" }],
      });
      expect(attached.version).not.toBe(version);
      version = attached.version;
      await expect(ui.dialog).toContainText("核对后.txt");
      await expect(ui.step).toHaveValue(stepTitle);
    }
    await ui.add.click();
    await expect(
      ui.dialog.getByRole("checkbox", { name: stepTitle }),
    ).toBeVisible();
  } finally {
    if (read) read.release();
  }
  await expect(ui.step).toHaveValue("");
  await expect(ui.choice).toHaveText(choice);
  expect(app.requests("save_task")).toEqual(ordinary);
  expect(app.requests("add_step")).toEqual([
    {
      id,
      title: stepTitle,
      expected_version: version,
      ...(await app.owner()),
      ...reviewedList(current.list, true),
      expected_list_version: listVersion,
    },
  ]);
  const saved = await storedTarget(app, id);
  expect(saved.task).toMatchObject({
    id,
    list_id: current.task.list_id,
    notes: current.task.notes,
    steps: [{ title: stepTitle, completed: false }],
    attachments: withFile ? [{ name: "核对后.txt" }] : [],
  });
  expect(saved.task.unassigned).toBe(current.task.unassigned);
  expect(saved.task.version).not.toBe(version);
  expect(saved.revision).not.toBe(current.revision);
  expect(saved.list).toEqual(current.list);
  await app.restart();
  expect(await storedTarget(app, id)).toEqual(saved);
  if (withFile) {
    const copy = path.join(app.directory, "重启后.txt");
    await app.call("file_attachment", {
      id,
      attachment_id: saved.task.attachments[0].id,
      path: copy,
    });
    expect(await readFile(copy, "utf8")).toBe(contents);
  }
}

for (const confirmB of [true, false]) {
  test(
    confirmB
      ? "确认 B 后移回 A，须重新核对 A，保留步骤与清单草稿 C"
      : "看见 B 后未确认就移回 A，仍须核对 A，保留步骤与清单草稿 C",
    confirmB ? {} : { tag: "@required-review-pending" },
    async ({ app }) => {
      const b = await app.call("create_list", { name: "外部清单 B" });
      const ui = await openTarget(app, { chooseC: true });
      const { id, a } = ui;
      const moved = await app.call("update_task", { id, list_id: b.id });
      const inB = await refreshTarget(app, id);
      expect(inB.task).toMatchObject({
        id,
        list_id: b.id,
        version: moved.version,
      });
      await expect(ui.target).toContainText(b.name);
      await expect(ui.review).toBeVisible();
      await expect(ui.attach).toBeDisabled();
      if (confirmB) await ui.review.click();
      await ui.step.fill(stepTitle);
      await checkGate(ui, !confirmB);
      const back = await app.call("update_task", { id, list_id: a.id });
      const inA = await refreshTarget(app, id);
      expect(inA.task).toMatchObject({
        id,
        list_id: a.id,
        version: back.version,
        steps: [],
        attachments: [],
      });
      expect(inA.task.version).not.toBe(ui.task.version);
      expect(inA.revision).not.toBe(inB.revision);
      await expect(ui.choice).toHaveText(draftList);
      await requireReview(app, ui, inA, inB, a.name);
      await ui.review.click();
      await expect(ui.choice).toHaveText(draftList);
      await saveAndReopen(app, ui, inA, true);
    },
  );
}

test("实际清单改为与本地新建草稿同名时，核对区仍显示真实清单 ID", async ({
  app,
}) => {
  const ui = await openTarget(app);
  await draftCategory(ui.dialog, "所属清单", draftList);
  await ui.step.fill(stepTitle);
  await app.call("rename_list", { id: ui.a.id, name: draftList });
  const row = await refreshTarget(app, ui.id);
  expect(row.list.name).toBe(draftList);
  await checkGate(ui, true);
  await expect(ui.choice).toHaveText(/^(无分组 \/ )?本地草稿 C · [0-9a-f]{8}$/);
  await expect(ui.target).toContainText(ui.a.id);
  await ui.review.click();
  await checkGate(ui, false);
  await expect(ui.choice).toHaveText(/^(无分组 \/ )?本地草稿 C · [0-9a-f]{8}$/);
  expect(
    (await app.call("workspace_meta")).lists.filter(
      (l) => l.name === draftList,
    ),
  ).toHaveLength(1);
});

test("草稿 C 遮住原清单 A，原地改名后须重新核对并区分同名清单", async ({
  app,
}) => {
  const ui = await openTarget(app, { chooseC: true });
  const { id, a } = ui;
  await ui.step.fill(stepTitle);
  const name = "已改名 D";
  const renamed = await app.call("rename_list", { id: a.id, name });
  const current = await refreshTarget(app, id);
  expect(current.task).toMatchObject({
    id,
    list_id: a.id,
    version: ui.task.version,
  });
  expect(current.list).toMatchObject({
    id: a.id,
    name,
    version: renamed.version,
  });
  expect(renamed.version).not.toBe(a.version);
  await expect(app.page.locator('[data-nav="list/' + a.id + '"]')).toHaveText(
    name,
  );
  await expect(ui.choice).toHaveText(draftList);
  await requireReview(app, ui, current, { task: ui.task, list: a }, name);
  const other = await app.call("create_list", { name });
  const duplicate = await refreshTarget(app, id);
  expect(duplicate.revision).not.toBe(current.revision);
  expect(duplicate.task).toEqual(current.task);
  const suffix = " / " + name + " · " + a.id.slice(0, 8);
  expect(duplicate.list).toEqual({
    ...current.list,
    qualifiers: {
      "zh-CN": { group_id: null, label: "无分组" + suffix },
      en: { group_id: null, label: "Ungrouped" + suffix },
    },
  });
  await expect(
    app.page.locator('[data-nav="list/' + other.id + '"]'),
  ).toHaveText("无分组 / " + name + " · " + other.id.slice(0, 8));
  await checkGate(ui, true);
  await expect(ui.target).toContainText(name);
  await expect(ui.target).toContainText(a.id);
  await expect(ui.target).not.toContainText(other.id);
  await ui.review.click();
  await expect(ui.choice).toHaveText(draftList);
  await saveAndReopen(app, ui, duplicate);
});

test(
  "打开时已未归属，仅保存备注后可直接添加原步骤",
  { tag: "@required-unassigned-write" },
  async ({ app }) => {
    const ui = await openTarget(app, { deleted: true });
    const { id, a } = ui;
    await ui.step.fill(stepTitle);
    await checkGate(ui, false);
    const notes = "只改了备注";
    await ui.dialog.getByLabel("备注").fill(notes);
    const receipt = app.observeReply("save_task", (input) => input.id === id);
    const current = await refreshTarget(app, id, () => ui.save.click());
    const saved = await receipt;
    expect(app.requests("save_task")).toMatchObject([
      { id, expected_version: ui.task.version, task: { notes } },
    ]);
    expect(app.requests("save_task")[0].task).not.toHaveProperty("list_id");
    expect(saved.version).not.toBe(ui.task.version);
    expect(current.task).toMatchObject({
      id,
      version: saved.version,
      list_id: a.id,
      unassigned: true,
      notes,
      steps: [],
      attachments: [],
    });
    await expect(ui.dialog).toContainText("任务已保存");
    await saveAndReopen(app, ui, current);
  },
);

test("归属对照：打开后才删除清单，核对未归属前不能提交", async ({ app }) => {
  const ui = await openTarget(app);
  const { id, a } = ui;
  await ui.step.fill(stepTitle);
  await app.call("delete_list", { id: a.id });
  const current = await refreshTarget(app, id);
  expect(current.task).toMatchObject({
    id,
    list_id: a.id,
    version: ui.task.version,
    unassigned: true,
  });
  expect(current.list.deleted).toBe(true);
  await requireReview(
    app,
    ui,
    current,
    { task: ui.task, list: a },
    "未归属清单",
  );
  await ui.review.click();
  await saveAndReopen(app, ui, current);
});

test("归属对照：未观察到中途的 B，回到 A 后可按当前版本添加步骤", async ({
  app,
}) => {
  const b = await app.call("create_list", { name: "外部清单 B" });
  const ui = await openTarget(app, { chooseC: true });
  const { id, a } = ui;
  await ui.step.fill(stepTitle);
  const reads = app.requests("get_task").length;
  const moved = await app.call("update_task", { id, list_id: b.id });
  expect(moved.list_id).toBe(b.id);
  const back = await app.call("update_task", { id, list_id: a.id });
  expect(app.requests("get_task")).toHaveLength(reads);
  const current = await refreshTarget(app, id);
  expect(current.task).toMatchObject({
    id,
    list_id: a.id,
    version: back.version,
  });
  expect(back.version).not.toBe(ui.task.version);
  await expect(ui.choice).toHaveText(draftList);
  await saveAndReopen(app, ui, current, true);
});

test("归属对照：名称始终可见且改名前无独立草稿，随后仅变更分组不拦截", async ({
  app,
}) => {
  const group = await app.call("create_group", { name: "新分组" });
  const ui = await openTarget(app);
  const { id, a } = ui;
  const name = "原地改名";
  await app.call("rename_list", { id: a.id, name });
  const renamed = await refreshTarget(app, id);
  expect(renamed.list).toMatchObject({ id: a.id, name });
  await expect(ui.choice).toHaveText(name);
  await ui.step.fill(stepTitle);
  await checkGate(ui, false);
  await app.call("rename_list", { id: a.id, name, group_id: group.id });
  const grouped = await refreshTarget(app, id);
  expect(grouped.task).toEqual(renamed.task);
  expect(grouped.list).toMatchObject({ id: a.id, name, group_id: group.id });
  expect(grouped.list.version).not.toBe(renamed.list.version);
  await saveAndReopen(app, ui, grouped);
});

test("归属对照：清单改名前已有步骤草稿，保存备注不能解除待核对状态", async ({
  app,
}) => {
  const ui = await openTarget(app);
  const { id, a } = ui;
  await ui.step.fill(stepTitle);
  const name = "原地改名";
  await app.call("rename_list", { id: a.id, name });
  const renamed = await refreshTarget(app, id);
  await expect(ui.choice).toHaveText(name);
  await requireReview(app, ui, renamed, { task: ui.task, list: a }, name);
  const notes = "保存这份备注";
  await ui.dialog.getByLabel("备注").fill(notes);
  const saved = await refreshTarget(app, id, () => ui.save.click());
  expect(saved.task).toMatchObject({ id, list_id: a.id, notes, steps: [] });
  expect(saved.task.version).not.toBe(renamed.task.version);
  await checkGate(ui, true);
  await expect(ui.target).toContainText(name);
  await ui.review.click();
  await saveAndReopen(app, ui, saved);
});
