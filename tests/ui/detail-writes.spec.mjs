import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect } from "./fixture.mjs";

async function seed(app) {
  const { call, directory } = app;
  const list = await call("create_list", { name: "初始清单" });
  const task = await call("save_task", {
    task: { title: "独立保存", list_id: list.id },
  });
  const { id } = task;
  const {
    steps: [conflict],
  } = await call("add_step", { id, title: "离线冲突" });
  await call("test_prepare_peer", [
    { op: "set_step", input: { id, step_id: conflict.id, completed: true } },
  ]);
  await call("remove_step", { id, step_id: conflict.id });
  await call("test_merge_peer");
  const { steps } = await call("add_step", { id, title: "普通步骤" });
  const step = steps.find((s) => s.title === "普通步骤");
  const path = join(directory, "原附件.txt");
  await writeFile(path, "原件");
  const {
    attachments: [file],
  } = await call("add_attachment", { id, path });
  const original = await call("set_recurrence", {
    id,
    frequency: "weekly",
    start: "2026-12-01",
    timezone: "Asia/Hong_Kong",
  });
  expect(original.conflicts["step." + conflict.id]).toHaveLength(2);
  app.files.open = join(directory, "新附件.txt");
  await writeFile(app.files.open, "新内容");
  return { task, list, original, step, conflict, file };
}

// A task review must not rebase the ordinary editor or accept an old field
// restoration or occurrence source. Make each action available before moving.
async function selectHistory(dialog) {
  await dialog.getByText("历史与字段恢复", { exact: true }).click();
  const events = dialog.getByRole("combobox", { name: "变更记录" });
  const initial = await events
    .locator('[data-op="create_task"]')
    .getAttribute("value");
  await events.selectOption(initial);
  await dialog.getByRole("combobox", { name: "字段" }).selectOption("title");
  await expect(
    dialog.getByRole("button", { name: /恢复此字段$/ }),
  ).toBeVisible();
  return events;
}

for (const unassigned of [false, true]) {
  test(
    (unassigned ? "核对未归属" : "核对新清单") +
      "后七种独立操作均使用发起时的任务和清单版本",
    async ({ app }) => {
      const { call, page } = app;
      const { task, list, original, step, conflict, file } = await seed(app);
      const { id } = task;
      const next = unassigned
        ? null
        : await call("create_list", { name: "新清单" });
      await page.reload();
      await page.locator(".task-content").click();
      const dialog = page.getByRole("dialog");
      const button = (name) =>
        dialog.getByRole("button", { name, exact: true });
      for (const name of ["任务步骤", "附件", "重复任务"])
        await dialog.locator("summary").filter({ hasText: name }).click();
      await dialog.getByLabel("步骤名称").fill("新步骤");
      const candidate = { title: conflict.title, completed: true };
      const actions = {
        set_step: [
          dialog.getByRole("checkbox", { name: step.title }),
          { step_id: step.id, completed: true },
        ],
        remove_step: [button("移除步骤"), { step_id: step.id }],
        resolve_step: [
          button("保留此版本"),
          { step_id: conflict.id, candidate },
        ],
        add_step: [button("添加"), { title: "新步骤" }],
        remove_attachment: [button("移除附件"), { attachment_id: file.id }],
        add_attachment: [button("选择文件…"), { path: app.files.open }],
        set_recurrence: [button("保存重复规则"), { interval: 3 }],
      };
      const history = next && (await selectHistory(dialog));
      await expect(button("生成实例")).toBeEnabled();
      if (next)
        await call("update_task", { id, list_id: next.id, title: "外部标题" });
      else await call("delete_list", { id: list.id });
      const matches = (input) => input.id === id;
      const changed = app.observeReply("get_task", matches);
      await app.notify();
      const before = await call("get_task", { id });
      expect(await changed).toMatchObject(before);
      expect(before.list_id).toBe(next?.id ?? list.id);
      expect(before.title).toBe(next ? "外部标题" : original.title);
      expect(!!before.unassigned).toBe(unassigned);
      const baseline = await call("history", { id });
      let { revision } = await call("workspace_meta");
      await expect(
        dialog.getByRole("status").filter({ hasText: "当前任务" }),
      ).toContainText(next?.name ?? "未归属清单");
      for (const [op, [control]] of Object.entries(actions)) {
        await expect(control, op).toBeDisabled();
        await control.evaluate((node) => node.click());
        expect(app.requests(op), op).toEqual([]);
      }
      await expect(button("确认移除")).toBeDisabled();
      await button("确认当前任务").click();
      await expect(button("生成实例")).toBeDisabled();
      if (next) {
        await expect(history).toHaveValue("");
        await expect(
          dialog.getByRole("button", { name: /恢复此字段$/ }),
        ).toHaveCount(0);
        await dialog.getByText("历史与字段恢复", { exact: true }).click();
        await dialog.getByLabel("备注").fill("旧表单");
        const rejected = app.observeReply("save_task", matches);
        await button("保存").click();
        await expect(rejected).rejects.toThrow(/^stale_version$/);
        await expect(dialog.getByRole("alert")).toBeVisible();
        expect(app.requests("save_task")).toMatchObject([
          { id, expected_version: original.version, task: { notes: "旧表单" } },
        ]);
        await expect(dialog.getByLabel("备注")).toHaveValue("旧表单");
      }
      expect((await call("workspace_meta")).revision).toBe(revision);
      expect(await call("get_task", { id })).toEqual(before);
      await dialog.getByLabel("间隔").fill("3");
      let version = before.version;
      for (const [op, [control, fields]] of Object.entries(actions)) {
        // Check the actual UI input before the host sees it. Vary only one
        // precondition at a time, then let the unchanged request commit.
        const pending = app.holdNextRequest(op);
        let refresh;
        try {
          await control.click();
          const input = await pending.received;
          expect(input, op).toMatchObject({
            id,
            expected_version: version,
            expected_list_version: next?.version ?? null,
            ...fields,
          });
          expect(app.requests(op), op).toEqual([input]);
          for (const stale of [
            { expected_version: task.version },
            { expected_list_version: list.version },
          ])
            await expect(call(op, { ...input, ...stale }), op).rejects.toThrow(
              /^stale_version$/,
            );
          expect((await call("workspace_meta")).revision, op).toBe(revision);
          refresh = app.observeReply("get_task", matches);
        } finally {
          pending.release();
        }
        const saved = await refresh;
        expect(saved.version, op).not.toBe(version);
        version = saved.version;
        const meta = await call("workspace_meta");
        expect(meta.revision, op).not.toBe(revision);
        revision = meta.revision;
      }
      await app.restart();
      expect((await call("workspace_meta")).revision).toBe(revision);
      const current = await call("get_task", { id });
      expect(current).toMatchObject({
        id,
        version,
        title: before.title,
        notes: before.notes,
        list_id: before.list_id,
        attachments: [{ name: "新附件.txt" }],
        recurrence: { interval: 3 },
      });
      expect(current.conflicts).toEqual({});
      expect(!!current.unassigned).toBe(unassigned);
      expect(current.steps).toHaveLength(2);
      expect(current.steps).toContainEqual({ id: conflict.id, ...candidate });
      expect(current.steps).toContainEqual({
        id: expect.any(String),
        title: "新步骤",
        completed: false,
      });
      const copy = join(app.directory, "重启后.txt");
      await call("file_attachment", {
        id,
        attachment_id: current.attachments[0].id,
        path: copy,
      });
      expect(await readFile(copy, "utf8")).toBe("新内容");
      const { events } = await call("history", { id });
      const prior = new Set(baseline.events.map((event) => event.id));
      expect(events).toHaveLength(prior.size + Object.keys(actions).length);
      const added = events
        .filter((event) => !prior.has(event.id))
        .map((event) => event.op);
      expect(added.sort()).toEqual(Object.keys(actions).sort());
    },
  );
}
