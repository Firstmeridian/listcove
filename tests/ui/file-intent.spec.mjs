import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { test, expect } from "./fixture.mjs";

const button = (dialog, name) =>
  dialog.getByRole("button", { name, exact: true });
async function prepare(app, copy) {
  const { files, directory, call } = app;
  files.open = join(directory, "原件.txt");
  files.save = join(directory, "目标.txt");
  await writeFile(files.open, "附件原文");
  await writeFile(files.save, "保留原文");
  const list = await call("create_list", { name: "原清单" });
  const { id } = await call("save_task", {
    task: { title: "文件归属", list_id: list.id },
  });
  if (copy) await call("add_attachment", { id, path: files.open });
  return { id, list };
}

async function details(page) {
  const dialog = page.getByRole("dialog");
  await page.locator(".task-content").first().click();
  await dialog.locator("summary").filter({ hasText: "附件" }).click();
  return dialog;
}

// Suspend after the user's activation and let the page commit an intervening
// change. Await the actual picker continuation, including the no-request case.
async function pausePicker(page) {
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd.startsWith("plugin:dialog|")) {
        window.__TAURI_INTERNALS__.invoke = invoke;
        const path = await invoke(cmd, args);
        await new Promise((resolve) => {
          window.closePicker = resolve;
        });
        return path;
      }
      return invoke(cmd, args);
    };
  });
}

async function finish(app, copy, id, moved, notes = "") {
  await app.restart();
  const task = await app.call("get_task", { id });
  expect(task).toMatchObject({
    list_id: moved,
    notes,
    attachments: [{ name: "原件.txt" }],
  });
  expect(task.attachments).toHaveLength(1);
  const events = (await app.call("history", { id })).events;
  expect(events.filter((e) => e.op === "add_attachment")).toHaveLength(1);
  expect(await readFile(app.files.save, "utf8")).toBe(
    copy ? "附件原文" : "保留原文",
  );
  const restored = join(app.directory, "再读取.txt");
  await app.call("file_attachment", {
    id,
    attachment_id: task.attachments[0].id,
    path: restored,
  });
  expect(await readFile(restored, "utf8")).toBe("附件原文");
}

for (const copy of [false, true]) {
  for (const change of ["移位", "换写入者", "改名又改回", "其他任务"]) {
    test(
      "附件选路径时 · " + (copy ? "另存" : "添加") + " · " + change,
      async ({ app }) => {
        const { call, files } = app;
        const { id, list } = await prepare(app, copy);
        const replacing = change === "换写入者";
        const harmless = change === "其他任务";
        const moving = change === "移位";
        const backup = { path: join(app.directory, "工作区.lcb") };
        if (replacing) await call("backup", backup);
        const page = await app.openWindow();
        const op = copy ? "file_attachment" : "add_attachment";
        const label = copy ? "保存附件副本" : "选择文件…";
        try {
          const dialog = await details(page);
          await pausePicker(page);
          const action = button(dialog, label);
          await action.click();
          await page.waitForFunction(() => !!window.closePicker);
          const notify = async () => {
            const received = app.observeReply(
              "workspace_meta",
              () => true,
              page,
            );
            await app.notify(page);
            await received;
          };
          if (replacing) {
            const before = await call("workspace_meta");
            await app.restart(true, { keepOtherWindows: true });
            await call("restore_backup", backup);
            const after = await call("workspace_meta");
            expect(after.workspace_id).toBe(before.workspace_id);
            expect(after.revision).toBe(before.revision);
            expect(after.writer_id).not.toBe(before.writer_id);
            await notify();
            await expect(dialog).toHaveCount(0);
          } else if (moving) {
            await call("update_task", { id, list_id: "inbox" });
            await notify();
            await expect(button(dialog, "确认当前任务")).toBeVisible();
          } else if (harmless) {
            await call("save_task", { task: { title: "别的任务" } });
            await notify();
            await expect(
              page.locator(".tasks[aria-busy=false] .task-content"),
            ).toHaveCount(2);
          } else {
            for (const name of ["曾经改名", list.name]) {
              await call("rename_list", { id: list.id, name });
              await notify();
              await expect(button(dialog, "所属清单")).toHaveText(name);
            }
          }
          const accepted = harmless && app.observeReply(op, () => true, page);
          await page.evaluate(() => {
            window.closePicker();
            return new Promise(requestAnimationFrame);
          });
          if (accepted) await accepted;
          else {
            if (!replacing)
              await expect(dialog.locator("fieldset.extras")).toBeEnabled();
            expect({
              sent: app.requests(op, page).length,
              file: await readFile(files.save, "utf8"),
              count: (await call("get_task", { id })).attachments.length,
            }).toEqual({ sent: 0, file: "保留原文", count: copy ? 1 : 0 });
            if (replacing) await details(page);
            else {
              await expect(
                dialog
                  .getByRole("status")
                  .filter({ hasText: "操作期间内容已更新" }),
              ).toBeVisible();
              if (moving) await button(dialog, "确认当前任务").click();
            }
            const saved = app.observeReply(op, () => true, page);
            await action.click();
            await saved;
          }
          expect(app.requests(op, page)).toHaveLength(1);
        } finally {
          await page.close();
        }
        await finish(app, copy, id, moving ? "inbox" : list.id);
      },
    );
  }
}

for (const change of ["移位", "清单改名", "仅改备注"]) {
  test("另存请求送达前 · " + change, async ({ app }) => {
    const { call, files, page } = app;
    const { id, list } = await prepare(app, true);
    await page.reload();
    const dialog = await details(page);
    const action = button(dialog, "保存附件副本");
    const pending = app.holdNextRequest("file_attachment");
    await action.click();
    await pending.received;
    const moving = change === "移位",
      allow = change === "仅改备注";
    let before;
    try {
      if (allow) await call("update_task", { id, notes: "仍保留" });
      else if (moving) await call("update_task", { id, list_id: "inbox" });
      else await call("rename_list", { id: list.id, name: "改名后" });
      before = await call("workspace_meta");
    } finally {
      pending.release();
    }
    if (allow) await pending.delivered;
    else {
      await expect(pending.delivered).rejects.toThrow("stale_version");
      expect(await readFile(files.save, "utf8")).toBe("保留原文");
      await expect(dialog.getByRole("alert")).toContainText("附件操作未执行");
      if (moving) await button(dialog, "确认当前任务").click();
      else await expect(button(dialog, "所属清单")).toHaveText("改名后");
      const saved = app.observeReply("file_attachment");
      await action.click();
      await saved;
    }
    expect(await call("workspace_meta")).toEqual(before);
    expect(app.requests("file_attachment")).toHaveLength(allow ? 1 : 2);
    await finish(
      app,
      true,
      id,
      moving ? "inbox" : list.id,
      allow ? "仍保留" : "",
    );
  });
}
