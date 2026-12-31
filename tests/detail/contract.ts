// Type tests run with npm run check. Each directive must detect a real error.
import { call, type Task } from "../../src/model";
import {
  getTask,
  saveTask,
  editTask,
  type Detail,
  type SaveReceipt,
} from "../../src/task-command";

declare const detail: Detail;
declare const saved: SaveReceipt;
const owner = { expected_workspace_id: "w", expected_writer_id: "a" };

// @ts-expect-error A raw receipt lacks the current projection.
const cannotOpen: Detail = saved.task;
// @ts-expect-error An observation cannot confirm that a request committed.
const cannotCommit: SaveReceipt = detail;
// @ts-expect-error The generic bridge cannot reinterpret a read.
call<SaveReceipt>("get_task", { id: "t" });
// @ts-expect-error A save needs the checked path too.
call<Task>("save_task", { task: {} });
// @ts-expect-error A read needs an explicit projection time zone.
getTask({ ...owner, id: "t" });
// @ts-expect-error A restored snapshot can keep the UUID but change writer.
getTask({ expected_workspace_id: "w", id: "t", timezone: "UTC" });
// @ts-expect-error Updates require the task version and an idempotency key.
saveTask({
  ...owner,
  id: "t",
  task: { notes: "test" },
  new_tags: [],
  idempotency_key: "k",
});
// @ts-expect-error Creates cannot be retried without a key.
saveTask({ ...owner, task: { title: "new" }, new_tags: [] });
// @ts-expect-error The general bridge cannot bypass the extension basis.
call("add_step", { id: "t", title: "step" });
const incomplete = { ...owner, id: "t", expected_version: "v" };
// @ts-expect-error Unknown list version and known absence are different.
editTask("add_step", incomplete, { title: "step" }, "ticket");
