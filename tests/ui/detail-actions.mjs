import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "./fixture.mjs";

export async function seed(app) {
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
export async function selectHistory(dialog) {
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
