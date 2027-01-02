import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { listPair } from "./list-pair.mjs";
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

for (const type of ["另存已发出", "另存选择中", "添加选择中"]) {
  for (const mode of ["交换", "唯一", "改名"]) {
    if (type === "另存已发出" && mode === "改名") continue; // Covered above.
    test("同题文件归属 · " + type + " · " + mode, async ({ app }) => {
      const { page, files, directory, call } = app;
      const copy = !type.startsWith("添加");
      const unique = mode === "唯一";
      const { a, b, swap, snapshot } = await listPair(app, unique);
      const src = join(directory, "资料.txt");
      for (const item of [a, b]) {
        await writeFile(src, item.group.name + "的文件");
        await call("add_attachment", { id: item.id, path: src });
      }
      files.open = join(directory, "待加.txt");
      files.save = join(directory, "目标.txt");
      await writeFile(files.open, "用户另选文件");
      await writeFile(files.save, "保留原文");
      const before = await snapshot();
      await page.reload();
      await a.row.click();
      const dialog = page.getByRole("dialog");
      await dialog.locator("summary").filter({ hasText: "附件" }).click();
      const label = button(dialog, "所属清单");
      await expect(label).toHaveText(unique ? "项目" : "工作 / 项目");
      const op = copy ? "file_attachment" : "add_attachment";
      const action = button(dialog, copy ? "保存附件副本" : "选择文件…");
      const pending = type === "另存已发出" && app.holdNextRequest(op);
      if (!pending) await pausePicker(page);
      const allowed = unique && !pending && app.observeReply(op);
      await action.click();
      if (pending) expect((await pending.received).id).toBe(a.id);
      else await page.waitForFunction(() => !!window.closePicker);
      try {
        const detail = app.observeReply("get_task");
        await swap(mode === "改名");
        await app.notify();
        await detail;
        await expect(label).toHaveText(
          mode === "改名" ? "代办" : unique ? "项目" : "个人 / 项目",
        );
      } finally {
        if (pending) pending.release();
        else
          await page.evaluate(() => {
            window.closePicker();
            return new Promise(requestAnimationFrame);
          });
      }
      if (allowed) await allowed;
      if (pending) {
        if (unique) await pending.delivered;
        else await expect(pending.delivered).rejects.toThrow("stale_version");
      }
      await expect(dialog.locator("fieldset.extras")).toBeEnabled();
      const sent = app.requests(op).length;
      if (!unique) {
        expect({
          sent,
          data: await snapshot(),
          bytes: await readFile(files.save, "utf8"),
        }).toEqual({ sent: pending ? 1 : 0, data: before, bytes: "保留原文" });
        if (pending)
          await expect(dialog.getByRole("alert")).toContainText(
            "附件操作未执行",
          );
        else await expect(dialog.getByText(/操作期间内容已更新/)).toBeVisible();
        const review = button(dialog, "确认当前任务");
        if (await review.isVisible()) await review.click();
        const accepted = app.observeReply(op);
        await action.click();
        await accepted;
      }
      expect(app.requests(op).map((r) => r.id)).toEqual(
        pending && !unique ? [a.id, a.id] : [a.id],
      );
      await app.restart();
      const after = await snapshot();
      expect(after[1]).toEqual(before[1]);
      expect(await readFile(files.save, "utf8")).toBe(
        copy ? "工作的文件" : "保留原文",
      );
      if (copy) expect(after[0]).toEqual(before[0]);
      else {
        expect(after[0].events).toHaveLength(before[0].events.length + 1);
        const { attachments } = after[0].task;
        expect(attachments).toHaveLength(2);
        const added = attachments.find((f) => f.name === "待加.txt");
        await call("file_attachment", {
          id: a.id,
          attachment_id: added.id,
          path: files.save,
        });
        expect(await readFile(files.save, "utf8")).toBe("用户另选文件");
      }
    });
  }
}

for (const mode of ["重读前", "重读后", "读取失败", "另一附件", "旧读取迟到"]) {
  for (const same of mode.startsWith("重读") ? [true, false] : [false]) {
    test(
      "失效附件 · " + mode + (same ? " · 相同内容" : " · 不同内容"),
      async ({ app }) => {
        const { page, call, files, directory } = app;
        const { id } = await prepare(app, true);
        const other = mode === "另一附件",
          failure = mode === "读取失败";
        if (other) {
          const path = join(directory, "独立.txt");
          await writeFile(path, "另一文件");
          await call("add_attachment", { id, path });
        }
        const original = (await call("get_task", { id })).attachments.find(
          (x) => x.name === "原件.txt",
        );
        await page.reload();
        const dialog = await details(page);
        const line = dialog.locator(".line").filter({ hasText: "原件.txt" });
        const action = button(line, "保存附件副本");
        const op = "file_attachment";
        const older =
          mode === "旧读取迟到" &&
          app.holdNextReply("get_task", (r) => r.id === id);
        if (older) {
          await call("update_task", { id, notes: "核对旧回复" });
          await app.notify();
          expect((await older.received).attachments).toContainEqual(original);
        }
        const request = app.holdNextRequest(op);
        const sent = () => app.requests(op).map((r) => r.attachment_id);
        await action.click();
        expect((await request.received).attachment_id).toBe(original.id);
        const contents = same ? "附件原文" : "新的内容，更长";
        await call("remove_attachment", { id, attachment_id: original.id });
        await writeFile(files.open, contents);
        await call("add_attachment", { id, path: files.open });
        const before = await call("get_task", { id });
        const added = before.attachments.find((a) => a.name === original.name);
        expect(added.id).not.toBe(original.id);
        if (failure) app.failNextRead("get_task");
        const check = app.holdNextReply("get_task", (r) => r.id === id);
        request.release();
        await expect(request.delivered).rejects.toThrow("attachment_not_found");
        await expect(
          dialog.locator(".extras").getByRole("alert"),
        ).toContainText("附件操作未执行");
        const target = files.save;
        let picked = 0;
        files.beforeSave = function countPicker() {
          picked++;
          files.beforeSave = countPicker;
        };
        try {
          if (failure) {
            await expect(dialog.getByText(/模拟读取失败/)).toBeVisible();
            await action.evaluate((b) => b.click());
            await button(dialog, "重新读取").click();
          }
          const observed = await check.received;
          expect(observed.attachments).toContainEqual(added);
          if (older) {
            older.release();
            await older.delivered;
            await page.evaluate(() => new Promise(requestAnimationFrame));
          }
          if (mode !== "重读后") {
            if (other) {
              const unrelated = button(
                dialog.locator(".line").filter({ hasText: "独立.txt" }),
                "保存附件副本",
              );
              await expect(unrelated).toBeEnabled();
              const saved = app.observeReply(op);
              files.save = join(directory, "另一副本.txt");
              await unrelated.click();
              await saved;
              expect(await readFile(files.save, "utf8")).toBe("另一文件");
              files.save = target;
            }
            // Attempt activation while the *successful* response is withheld.
            // Even the same filename, size and bytes cannot identify a new ID.
            const enabled = await action.isEnabled();
            if (enabled) {
              const duplicate = app.observeReply(op);
              await action.click();
              await duplicate.catch(() => {});
            } else await action.evaluate((b) => b.click());
            expect({
              picked,
              sent: sent().filter((x) => x === original.id).length,
            }).toEqual({ picked: other ? 1 : 0, sent: 1 });
            await expect(button(line, "移除附件")).toBeDisabled();
          }
          expect(await readFile(target, "utf8")).toBe("保留原文");
        } finally {
          check.release();
        }
        await check.delivered;
        await expect(action).toBeEnabled();
        expect(sent()).toEqual(
          other
            ? [
                original.id,
                before.attachments.find((x) => x.name === "独立.txt").id,
              ]
            : [original.id],
        );
        expect(await readFile(target, "utf8")).toBe("保留原文");
        const saved = app.observeReply(op);
        await action.click();
        await saved;
        expect(picked).toBe(other ? 2 : 1);
        expect(sent().at(-1)).toBe(added.id);
        expect(sent()).toHaveLength(other ? 3 : 2);
        await app.restart();
        expect(await call("get_task", { id })).toEqual(before);
        expect(await readFile(target, "utf8")).toBe(contents);
      },
    );
  }
}

for (const phase of ["选路径时", "添加已发出", "另存已发出"]) {
  test("唯一清单只移组 · " + phase, async ({ app }) => {
    const { page, call } = app;
    const copy = phase === "另存已发出";
    const { id, list } = await prepare(app, copy);
    const group = await call("create_group", { name: "个人" });
    await page.reload();
    const d = await details(page);
    const op = copy ? "file_attachment" : "add_attachment";
    const action = button(d, copy ? "保存附件副本" : "选择文件…");
    const picker = phase === "选路径时";
    if (picker) await pausePicker(page);
    const pending = !picker && app.holdNextRequest(op);
    if (pending) {
      await action.click();
      await pending.received;
    } else {
      await action.click();
      await page.waitForFunction(() => !!window.closePicker);
    }
    const read = app.observeReply("get_task");
    await call("rename_list", { id: list.id, group_id: group.id });
    await app.notify();
    await read;
    await expect(button(d, "所属清单")).toHaveText(list.name);
    if (pending) pending.release();
    else
      await page.evaluate(() => {
        window.closePicker();
        return new Promise(requestAnimationFrame);
      });
    if (pending) await pending.delivered;
    await expect(d.locator("fieldset.extras")).toBeEnabled();
    expect(app.requests(op)).toHaveLength(1);
    await finish(app, copy, id, list.id);
    expect(
      (await call("workspace_meta")).lists.find((l) => l.id === list.id)
        .group_id,
    ).toBe(group.id);
  });
}

test("移除被拒也冻结旧附件，重读前不能借另存再次派发", async ({ app }) => {
  const { page, call, files } = app;
  const { id } = await prepare(app, true);
  await page.reload();
  const dialog = await details(page);
  const remove = button(dialog, "移除附件");
  const copy = button(dialog, "保存附件副本");
  const original = (await call("get_task", { id })).attachments[0];
  const gate = app.holdNextRequest("remove_attachment");
  await remove.click();
  await gate.received;
  await call("remove_attachment", { id, attachment_id: original.id });
  await call("add_attachment", { id, path: files.open });
  const fresh = (await call("get_task", { id })).attachments[0];
  const read = app.holdNextReply("get_task");
  gate.release();
  await expect(gate.delivered).rejects.toThrow("stale_version");
  await read.received;
  try {
    await expect(dialog.getByRole("alert")).toContainText("附件操作未执行");
    await copy.evaluate((b) => b.click());
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect({
      blocked: await copy.isDisabled(),
      sent: app.requests("file_attachment").length,
    }).toEqual({ blocked: true, sent: 0 });
    await expect(remove).toBeDisabled();
    expect(await readFile(files.save, "utf8")).toBe("保留原文");
  } finally {
    read.release();
  }
  await read.delivered;
  const applied = app.observeReply("file_attachment");
  await copy.click();
  await applied;
  expect(app.requests("file_attachment").map((x) => x.attachment_id)).toEqual([
    fresh.id,
  ]);
  await app.restart();
  expect((await call("get_task", { id })).attachments).toEqual([fresh]);
  expect(await readFile(files.save, "utf8")).toBe("附件原文");
});

for (const rename of [false, true]) {
  test(
    "详情早于目录 · 连续移组" + (rename ? "并改回原名" : "只改分组"),
    async ({ app }) => {
      const { page, call } = app;
      const { id, list } = await prepare(app, false);
      const first = await call("create_group", { name: "个人" });
      const next = await call("create_group", { name: "工作" });
      await page.reload();
      await expect(page.locator(".task-content")).toContainText(list.name);
      // The row directory has no group, the detail sees the first move,
      // and the write reaches the host after a second move.
      const selected = await call("rename_list", {
        id: list.id,
        group_id: first.id,
      });
      const observed = await call("workspace_meta");
      const dialog = await details(page);
      const op = "add_attachment";
      const action = button(dialog, "选择文件…");
      const pending = app.holdNextRequest(op);
      await action.click();
      const request = await pending.received;
      expect(request.expected_list_version).toBe(selected.version);
      let before;
      try {
        await call("rename_list", { id: list.id, group_id: next.id });
        if (rename) {
          for (const name of ["临时名称", list.name])
            await call("rename_list", { id: list.id, name });
        }
        before = await call("history", { id });
      } finally {
        pending.release();
      }
      if (rename) {
        await expect(pending.delivered).rejects.toThrow("stale_version");
        expect(await call("history", { id })).toEqual(before);
        expect((await call("get_task", { id })).attachments).toHaveLength(0);
        await expect(dialog.getByRole("alert")).toContainText("附件操作未执行");
        await app.restart();
        const current = await details(page);
        const saved = app.observeReply(op);
        await button(current, "选择文件…").click();
        await saved;
      } else {
        await pending.delivered;
        expect(request.expected_lists.observed_at).toBe(observed.revision);
      }
      expect(app.requests(op)).toHaveLength(rename ? 2 : 1);
      await finish(app, false, id, list.id);
      expect(
        (await call("workspace_meta")).lists.find((l) => l.id === list.id)
          .group_id,
      ).toBe(next.id);
    },
  );
}
