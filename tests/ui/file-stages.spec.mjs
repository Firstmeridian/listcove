import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const titles = async (path) =>
  JSON.parse(await readFile(path, "utf8"))
    .tasks.map((t) => t.title)
    .sort();

// Throw before the native picker returns a path. All subsequent requests,
// including a retry from the same preview, use the ordinary Rust driver.
async function failPicker(app, label, op, root = app.page) {
  const action = button(root, label);
  const count = app.requests(op).length;
  await app.page.evaluate(() => {
    const original = window.listcoveTestTransport;
    window.listcoveTestTransport = (cmd, args) => {
      if (cmd.startsWith("plugin:dialog|")) {
        window.listcoveTestTransport = original;
        throw Error("synthetic_picker_failure");
      }
      return original(cmd, args);
    };
  });
  await action.click();
  await expect(action).toBeEnabled();
  await expect(root.getByRole("alert")).toContainText("无法选择文件");
  await expect(app.page.locator("body")).not.toContainText(
    /synthetic_picker_failure|暂未收到保存结果|尚未确认结果/,
  );
  expect(app.requests(op)).toHaveLength(count);
}

for (const label of ["取消", "选择备份…", "创建备份…"]) {
  test(
    "备份预览后" + label + " · 保留原决定并能按原文件恢复",
    async ({ app }) => {
      const { page, call, files, directory } = app;
      const task = await call("save_task", { task: { title: "恢复此项" } });
      const path = join(directory, "原  备份.lcb");
      await call("backup", { path });
      await app.restart(true);
      await jump(page, "data");
      files.open = path;
      const choose = button(page, "选择备份…");
      const restore = button(page, "恢复到本机");
      await choose.click();
      await expect(restore).toBeEnabled();
      files.open = null;
      if (label === "取消") {
        await choose.click();
        await expect(choose).toBeEnabled();
        await expect(page.getByRole("alert")).toHaveCount(0);
      } else {
        await failPicker(
          app,
          label,
          label === "创建备份…" ? "backup" : "preview_backup",
        );
      }
      await expect(restore).toBeEnabled();
      expect(app.requests("preview_backup")).toHaveLength(1);
      expect(app.requests("restore_backup")).toHaveLength(0);
      const restored = app.observeReply("restore_backup");
      await restore.click();
      await restored;
      expect(app.requests("restore_backup")).toMatchObject([{ path }]);
      await app.restart();
      expect((await call("snapshot")).tasks).toMatchObject([
        { id: task.id, title: "恢复此项" },
      ]);
    },
  );
}

test("保存 JSON 选择器失败 · 原预览可再次保存，不再读取预览", async ({
  app,
}) => {
  const { page, files, directory } = app;
  await app.call("save_task", { task: { title: "只预览一次" } });
  await page.reload();
  await jump(page, "data");
  await button(page, "预览范围").click();
  await failPicker(app, "保存 JSON…", "file_export");
  files.save = join(directory, "另存.json");
  const done = app.observeReply("file_export");
  await button(page, "保存 JSON…").click();
  await done;
  expect(await titles(files.save)).toEqual(["只预览一次"]);
  expect(app.requests("preview_export")).toHaveLength(1);
  expect(app.requests("file_export")).toHaveLength(1);
});

for (const copy of [false, true]) {
  test(
    "附件选择器失败 · " + (copy ? "另存" : "添加") + "可直接重试",
    async ({ app }) => {
      const { files, directory, page, call } = app;
      const { id } = await call("save_task", { task: { title: "附件原任务" } });
      files.open = join(directory, "原件.txt");
      files.save = join(directory, "副本.txt");
      const bytes = Buffer.from("真实附件字节");
      await writeFile(files.open, bytes);
      if (copy) await call("add_attachment", { id, path: files.open });
      await page.reload();
      await page.locator("#task-entry-" + id).click();
      const dialog = page.getByRole("dialog");
      await dialog.locator("summary").filter({ hasText: "附件" }).click();
      const label = copy ? "保存附件副本" : "选择文件…";
      const operation = copy ? "file_attachment" : "add_attachment";
      await failPicker(app, label, operation, dialog);
      const done = app.observeReply(operation);
      await button(dialog, label).click();
      await done;
      expect(app.requests(operation)).toHaveLength(1);
      if (copy) expect(await readFile(files.save)).toEqual(bytes);
      await app.restart();
      const { attachments } = await call("get_task", { id });
      expect(attachments).toHaveLength(1);
      const stored = await call("read_attachment", {
        id,
        attachment_id: attachments[0].id,
      });
      expect(Buffer.from(stored.bytes_base64, "base64")).toEqual(bytes);
    },
  );
}

async function incoming(app) {
  const { page, call, files, directory } = app;
  const { id } = await call("save_task", { task: { title: "核对副本" } });
  files.open = join(directory, "导入  B.json");
  await call("file_export", {
    path: files.open,
    scope: "all",
    expected_revision: (await call("workspace_meta")).revision,
  });
  await page.reload();
  await jump(page, "data");
  const apply = button(page, "导入为副本");
  const choose = button(page, "选择并预览…");
  async function verify() {
    const done = app.observeReply("file_import");
    await apply.click();
    const result = await done;
    expect(result.ids).toHaveLength(1);
    expect(result.ids[0]).not.toBe(id);
    expect(app.requests("file_import")).toMatchObject([{ path: files.open }]);
    await app.restart();
    const { tasks } = await call("snapshot");
    expect(tasks.map((t) => t.id).sort()).toEqual([id, ...result.ids].sort());
    expect(tasks.map((t) => t.title)).toEqual(["核对副本", "核对副本"]);
  }
  return { choose, apply, verify };
}

test("导入路径显示和选中均保留连续空格", async ({ app }) => {
  const { choose, apply, verify } = await incoming(app);
  await choose.click();
  await expect(apply).toBeEnabled();
  const path = app.page.locator("code").filter({ hasText: "B.json" });
  const rendered = await path.evaluate((el) => {
    const selection = getSelection(),
      range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    const values = [el.textContent, el.innerText, selection.toString()];
    selection.removeAllRanges();
    return values;
  });
  expect(rendered).toEqual(Array(3).fill(app.files.open));
  await verify();
});

test("导入选择器失败后仍能按原预览创建副本", async ({ app }) => {
  const { choose, apply, verify } = await incoming(app);
  await choose.click();
  await expect(apply).toBeEnabled();
  await failPicker(app, "选择并预览…", "file_preview");
  await expect(apply).toBeEnabled();
  expect(app.requests("file_preview")).toHaveLength(1);
  await verify();
});

for (const [mode, patch] of [
  ["警告非数组", { warnings: {} }],
  ["缺少警告", {}],
  ["缺少摘要", { digest: null }],
  ["有任务没有清单", { lists: 0 }],
  ["完成数超出任务数", { completed: 2 }],
  ["附件与文件数矛盾", { attachments: 1, files: 0 }],
]) {
  test(
    "导入预览回执 · " + mode + "不发起作业，原文件可重试",
    async ({ app }) => {
      const errors = [];
      app.page.on("pageerror", (e) => errors.push(e.message));
      const { choose, apply, verify } = await incoming(app);
      await app.page.evaluate(
        ([mode, patch]) => {
          const original = window.listcoveTestTransport;
          window.listcoveTestTransport = async (cmd, args) => {
            const result = await original(cmd, args);
            if (cmd === "dispatch" && args.op === "file_preview") {
              window.listcoveTestTransport = original;
              if (mode === "缺少警告") delete result.result.warnings;
              else Object.assign(result.result, patch);
            }
            return result;
          };
        },
        [mode, patch],
      );
      const valid = app.observeReply("file_preview");
      await choose.click();
      expect((await valid).tasks).toBe(1);
      expect(errors).toEqual([]);
      await expect(app.page.getByRole("alert")).toContainText(
        "导入预览信息不完整或不一致",
      );
      await expect(apply).toHaveCount(0);
      expect(app.requests("prepare_import")).toHaveLength(0);
      expect(app.requests("file_import")).toHaveLength(0);
      await choose.click();
      await expect(apply).toBeEnabled();
      await expect(app.page.getByRole("alert")).toHaveCount(0);
      expect(app.requests("file_preview")).toHaveLength(2);
      await verify();
      expect(errors).toEqual([]);
    },
  );
}

test("勾选仍在核对时普通导出说明全部范围，核对完成后可仅导出已选", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  await call("create_tasks", {
    tasks: [{ title: "勾选的" }, { title: "未选的" }],
  });
  await page.reload();
  await button(page, "选择").click();
  const gate = app.holdNextReply("check_task_selection");
  async function save(name) {
    await button(page, "预览范围").click();
    files.save = join(directory, name + ".json");
    const done = app.observeReply("file_export");
    await button(page, "保存 JSON…").click();
    await done;
    return titles(files.save);
  }
  try {
    await page
      .getByRole("checkbox", { name: "选择任务 勾选的", exact: true })
      .check();
    await gate.received;
    await jump(page, "data");
    const hint = page.locator(".scope-choice");
    await expect(hint).toContainText("正在核对");
    await expect(hint).toContainText("当前范围为全部任务，不限于已勾选项");
    await expect(hint.getByRole("button")).toHaveCount(0);
    expect(await save("全部")).toEqual(["勾选的", "未选的"]);
  } finally {
    gate.release();
  }
  await gate.delivered;
  await button(page, "仅导出已勾选的 1 项").click();
  expect(await save("仅已选")).toEqual(["勾选的"]);
  expect(app.requests("file_export")).toHaveLength(2);
});

test("备份读取失败后取消创建，保留诊断且没有保存", async ({ app }) => {
  const { page, files, directory } = app;
  files.open = join(directory, "missing.lcb");
  await jump(page, "data");
  await button(page, "选择备份…").click();
  const warning = page.getByRole("alert").filter({ hasText: "无法使用此文件" });
  await expect(warning).toBeVisible();
  files.save = null;
  await button(page, "创建备份…").click();
  await expect(button(page, "创建备份…")).toBeEnabled();
  await expect(warning).toBeVisible();
  expect(app.requests("backup")).toHaveLength(0);
});
