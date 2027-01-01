import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { test, expect, jump } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const preview = (page) => button(page, "预览范围");
const save = (page) => button(page, "保存 JSON…");
const scope = (page) =>
  page.getByRole("combobox", { name: "范围", exact: true });

async function choose(app, task) {
  const { page } = app;
  await button(page, "选择").click();
  const ready = app.observeReply("check_task_selection");
  await page
    .getByRole("checkbox", { name: "选择任务 " + task.title, exact: true })
    .check();
  await ready;
  await button(page, "完成选择").click();
}

async function write(app, filename) {
  const { page, files, directory } = app;
  files.save = join(directory, filename + ".json");
  const done = app.observeReply("file_export");
  await save(page).click();
  await done;
  return JSON.parse(await readFile(files.save, "utf8"));
}

test("跨清单导出已选只定位到范围，调整选项、取消、连续写出及普通入口相互独立", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  const dest = await call("create_list", { name: "工作" });
  const {
    tasks: [a, b, c],
  } = await call("create_tasks", {
    tasks: [
      { title: "材料甲" },
      { title: "材料乙", list_id: dest.id },
      { title: "不分享" },
    ],
  });
  for (const task of [a, c]) {
    const path = join(directory, task.title + ".txt");
    await writeFile(path, task.title);
    await call("add_attachment", { id: task.id, path });
  }
  await page.reload();
  await choose(app, a);
  await jump(page, "list/" + dest.id);
  await choose(app, b);
  await call("set_task_completed", { id: b.id, completed: true });
  await app.notify();
  let picked = 0;
  files.beforeSave = () => picked++;
  await button(page, "导出已选…").press("Enter");
  await expect(scope(page)).toHaveValue("selected");
  await expect(scope(page)).toBeFocused();
  expect(app.requests("preview_export")).toHaveLength(0);
  await expect(save(page)).toHaveCount(0);
  await page.getByLabel("包含附件", { exact: true }).check();
  await page.getByLabel("包含已完成任务").uncheck();
  await preview(page).click();
  await expect(page.locator(".export-count")).toContainText("排除 1 项");
  expect(picked).toBe(0);
  files.save = null;
  await save(page).click();
  await expect(save(page)).toBeEnabled();
  expect(picked).toBe(1);
  expect(app.requests("file_export")).toHaveLength(0);
  const doc = await write(app, "已选");
  expect(doc.scope.ids).toEqual([a.id, b.id]);
  expect(doc.tasks.map((t) => t.id)).toEqual([a.id]);
  expect(
    Object.values(doc.files).map((s) => Buffer.from(s, "base64").toString()),
  ).toEqual([a.title]);
  await page.getByLabel("包含已完成任务").check();
  await expect(save(page)).toHaveCount(0);
  await preview(page).click();
  const second = await write(app, "全部勾选");
  expect(second.tasks.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
  await jump(page, "all");
  await jump(page, "data");
  await expect(scope(page)).toHaveValue("all");
  await expect(page.locator(".scope-choice")).toContainText("不限于已勾选项");
  await preview(page).click();
  expect((await write(app, "全部")).tasks.map((t) => t.id).sort()).toEqual(
    [a.id, b.id, c.id].sort(),
  );
  await button(page, "仅导出已勾选的 2 项").press("Space");
  await expect(scope(page)).toBeFocused();
  await expect(scope(page)).toHaveValue("selected");
  await expect(save(page)).toHaveCount(0);
  await preview(page).click();
  await expect(save(page)).toBeEnabled();
  const chosen = page.locator(".chosen-tasks");
  await chosen.locator(":scope > summary").click();
  await button(chosen, "清空选择").press("Enter");
  await expect(scope(page)).toBeFocused();
  await expect(scope(page)).toHaveValue("selected");
  await expect(preview(page)).toBeDisabled();
  await expect(save(page)).toHaveCount(0);
  expect(app.requests("file_export")).toHaveLength(3);
});

test("勾选核对中不能通过快捷入口导出部分任务，清空后迟到回复不能恢复选择", async ({
  app,
}) => {
  const { page, call } = app;
  const {
    tasks: [a, b],
  } = await call("create_tasks", {
    tasks: [{ title: "已核对" }, { title: "核对中" }],
  });
  await page.reload();
  await choose(app, a);
  await button(page, "选择").click();
  const gate = app.holdNextReply("check_task_selection");
  try {
    await page.getByRole("checkbox", { name: "选择任务 " + b.title }).check();
    await gate.received;
    await expect(button(page, "导出已选…")).toBeDisabled();
    await page.locator(".chosen-tasks > summary").click();
    await button(page, "清空选择").press("Enter");
    await expect(page.locator("main h1")).toBeFocused();
  } finally {
    gate.release();
  }
  await gate.delivered;
  await expect(page.locator(".chosen-tasks")).toHaveCount(0);
  expect(app.requests("preview_export")).toHaveLength(0);
  await button(page, "完成选择").click();
  await choose(app, b);
  await button(page, "导出已选…").click();
  await preview(page).click();
  expect((await write(app, "重选")).tasks.map((t) => t.id)).toEqual([b.id]);
});

for (const delivered of [false, true]) {
  test(
    "另存附件结果未知，不误报也不重发 · " + (delivered ? "已写入" : "未到宿主"),
    async ({ app }) => {
      const { page, call, directory, files } = app;
      const { id } = await call("save_task", { task: { title: "报告" } });
      const filename = delivered ? "说明  文件.txt" : "说明.txt";
      const path = join(directory, filename);
      const values = ["a".repeat(1024), "b".repeat(1025)];
      for (const value of values) {
        await writeFile(path, value);
        await call("add_attachment", { id, path });
      }
      await page.reload();
      await page.locator("#task-entry-" + id).click();
      const dialog = page.getByRole("dialog");
      await dialog.locator("summary").filter({ hasText: "附件" }).click();
      const items = dialog.locator(".attachment-item");
      await expect(items).toHaveCount(2);
      const visible = await items.locator(".line").allInnerTexts();
      expect(new Set(visible).size).toBe(2);
      for (const label of visible)
        expect(label).toMatch(/1\.0 KiB · SHA-256 [a-f0-9]{8}/);
      const { attachments } = await call("get_task", { id });
      const first = attachments[0],
        target = items.first();
      expect(await target.locator(".line bdi").innerText()).toBe(filename);
      const copy = button(target, "保存附件副本");
      await expect(copy).toHaveAccessibleDescription(
        new RegExp(first.sha256.slice(0, 8)),
      );
      const details = target.locator(".technical");
      await expect(details.locator("code").first()).not.toBeVisible();
      await details.locator("summary").press("Enter");
      await expect(details).toContainText(first.id);
      await expect(details).toContainText(first.sha256);
      await expect(details).toContainText(
        first.size.toLocaleString("zh-CN") + " B",
      );
      files.save = join(directory, "副本.txt");
      await writeFile(files.save, "旧文件");
      if (delivered) app.dropNextReply("file_attachment");
      else
        await page.evaluate(() => {
          const invoke = window.__TAURI_INTERNALS__.invoke;
          window.__TAURI_INTERNALS__.invoke = (op, args) => {
            if (args?.op === "file_attachment") {
              window.__TAURI_INTERNALS__.invoke = invoke;
              return Promise.reject(Error("attachment_not_found"));
            }
            return invoke(op, args);
          };
        });
      await copy.click();
      await expect(dialog.getByRole("alert")).toContainText("暂未收到保存结果");
      await expect(dialog.getByRole("alert")).toContainText(files.save);
      const value = values.find((v) => v.length === first.size);
      expect(await readFile(files.save, "utf8")).toBe(
        delivered ? value : "旧文件",
      );
      expect(app.requests("file_attachment")).toHaveLength(+delivered);
      files.save = join(directory, "新路径.txt");
      await copy.click();
      await expect(
        dialog.getByText("文件已保存", { exact: true }),
      ).toBeVisible();
      expect(await readFile(files.save, "utf8")).toBe(value);
      expect(
        app.requests("file_attachment").map((r) => r.attachment_id),
      ).toEqual(Array(+delivered + 1).fill(first.id));
    },
  );
}

test("移出选择后按住 Enter 不能连带移除下一项，松开后可继续", async ({
  app,
}) => {
  const { page, call } = app;
  const { tasks } = await call("create_tasks", {
    tasks: ["甲", "乙", "丙"].map((title) => ({ title })),
  });
  await page.reload();
  for (const task of tasks) await choose(app, task);
  await button(page, "导出已选…").click();
  const chosen = page.locator(".chosen-tasks");
  await chosen.locator(":scope > summary").click();
  const rows = chosen.locator("li");
  await expect(rows).toHaveCount(3);
  const keep = await rows.last().getAttribute("data-member");
  const remove = chosen.getByRole("button", { name: /移出选择/ });
  await remove.first().focus();
  try {
    await page.keyboard.down("Enter");
    await expect(rows).toHaveCount(2);
    await expect(remove.first()).toBeFocused();
    await page.keyboard.down("Enter");
  } finally {
    await page.keyboard.up("Enter");
  }
  await expect(rows).toHaveCount(2);
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(1);
  await preview(page).click();
  expect((await write(app, "余下一项")).tasks.map((t) => t.id)).toEqual([keep]);
  await remove.first().press("Enter");
  await expect(scope(page)).toBeFocused();
  await expect(preview(page)).toBeDisabled();
});

for (const reason of ["workspace_changed", "workspace changed since preview"])
  test(
    "导出预览链路的同文异常不锁死当前工作区，重新预览可写出 · " + reason,
    async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("save_task", { task: { title: "恢复操作" } });
      await page.reload();
      await jump(page, "data");
      await page.evaluate((reason) => {
        const transport = window.listcoveTestTransport;
        window.listcoveTestTransport = (cmd, args) => {
          if (cmd === "dispatch" && args.op === "preview_export") {
            window.listcoveTestTransport = transport;
            throw Error(reason);
          }
          return transport(cmd, args);
        };
      }, reason);
      await preview(page).click();
      await expect(
        page.locator(".export-panel").getByRole("alert"),
      ).toContainText("重新预览");
      await expect(button(page, "创建备份…")).toBeEnabled();
      await expect(save(page)).toHaveCount(0);
      await expect(preview(page)).toBeEnabled();
      await preview(page).click();
      expect((await write(app, "新请求")).tasks.map((t) => t.id)).toEqual([id]);
      expect(app.requests("file_export")).toHaveLength(1);
    },
  );

test("附件超过去重上限时说明原因，取消包含后仍可原位导出", async ({ app }) => {
  const { call, page, directory } = app;
  const { id } = await call("save_task", { task: { title: "交接" } });
  const path = join(directory, "附件.dat");
  const data = Buffer.alloc(16 * 1024 * 1024);
  for (let i = 0; i < 6; i++) {
    data[0] = i;
    await writeFile(path, i === 5 ? data.subarray(0, 1) : data);
    await call("add_attachment", { id, path });
  }
  await page.reload();
  await jump(page, "data");
  const option = page.getByLabel("包含附件", { exact: true });
  await option.check();
  await preview(page).click();
  await expect(page.locator(".export-panel").getByRole("alert")).toContainText(
    "附件去重后超过 80 MiB",
  );
  await expect(save(page)).toHaveCount(0);
  expect(app.requests("file_export")).toHaveLength(0);
  await option.uncheck();
  await preview(page).click();
  const json = await write(app, "不带附件");
  expect(json.tasks.map((t) => t.id)).toEqual([id]);
  expect(json.files).toEqual({});
  expect((await call("get_task", { id })).attachments).toHaveLength(6);
});
