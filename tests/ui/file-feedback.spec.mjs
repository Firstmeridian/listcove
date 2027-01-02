import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const panel = (page, name) =>
  page
    .locator("main fieldset")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });

async function onscreen(message) {
  await expect(message).toBeVisible();
  await expect
    .poll(() =>
      message.evaluate((node) => {
        const m = node.closest("main");
        // A restore replaces the panel between locator resolution and
        // measurement. A detached result cannot satisfy visibility.
        if (!node.isConnected || !m) return false;
        const a = m.getBoundingClientRect(),
          b = node.getBoundingClientRect();
        return (
          b.left >= a.left - 1 &&
          b.top >= a.top - 1 &&
          b.right <= a.right + 1 &&
          b.bottom <= Math.min(a.bottom, innerHeight) + 1 &&
          m.scrollWidth <= m.clientWidth
        );
      }),
    )
    .toBe(true);
}

// Browser APIs can return a promise or nothing. In both cases a layout
// effect must leave React with no cleanup to call on the next message.
for (const mode of ["native", "promise", "void"])
  test("替换导出回执不卸载页面 · " + mode, async ({ app }, info) => {
    const { page, files, directory } = app;
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const { id } = await app.call("save_task", { task: { title: "回执内容" } });
    await app.notify();
    await jump(page, "data");
    const native = await page.evaluate((mode) => {
      const original = Element.prototype.scrollIntoView;
      const kind = typeof original.call(document.querySelector("main"), {
        block: "nearest",
      })?.then;
      if (mode !== "native")
        Element.prototype.scrollIntoView = function (...args) {
          const result = original.apply(this, args);
          if (mode === "promise") return Promise.resolve(result);
        };
      return kind;
    }, mode);
    info.annotations.push({ type: "native-scroll-then", description: native });
    const target = panel(page, "导出 JSON");
    for (const name of ["第一份.json", "第二份.json"]) {
      files.save = join(directory, name);
      await button(target, "预览范围").click();
      await button(target, "保存 JSON…").click();
      await expect(target.getByRole("status")).toContainText(name);
      await onscreen(target.getByRole("status"));
      expect(
        JSON.parse(await readFile(files.save, "utf8")).tasks.map((t) => t.id),
      ).toEqual([id]);
      await page.locator('[data-nav="all"]').click();
      await expect
        .poll(() =>
          page.evaluate(
            () => document.querySelector("main")?.inert ?? "unmounted",
          ),
        )
        .not.toBe(true);
      expect(errors).toEqual([]);
      await expect(page.locator("#task-entry-" + id)).toBeVisible();
      await jump(page, "data");
    }
    expect(app.requests("file_export")).toHaveLength(2);
  });

for (const [width, height] of [
  [340, 360],
  [1040, 760],
]) {
  test(
    "导出、备份和导入在操作区呈现失败与可复试的实物结果 · " + width,
    async ({ app }) => {
      const { page, directory, files, call } = app;
      const { id } = await call("save_task", {
        task: { title: "中文合成数据", notes: "路径核验" },
      });
      await page.reload();
      await jump(page, "data");
      await page.setViewportSize({ width, height });
      const exporter = panel(page, "导出 JSON"),
        backup = panel(page, "完整备份与恢复"),
        load = panel(page, "导入 JSON");
      const check = button(exporter, "预览范围"),
        save = button(exporter, "保存 JSON…");
      const target = join(directory, "界".repeat(45) + ".json");
      files.save = join(directory, "不存在", "scope.json");
      await check.click();
      await save.click();
      await onscreen(exporter.getByRole("alert"));
      await expect(readFile(files.save)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(save).toHaveCount(0);
      files.save = target;
      await check.click();
      await expect(exporter.getByRole("alert")).toHaveCount(0);
      const pending = app.holdNextReply("file_export");
      const other = button(load, "选择并预览…");
      try {
        await save.click();
        await pending.received;
        await other.focus();
      } finally {
        pending.release();
      }
      await pending.delivered;
      const result = exporter.getByRole("status");
      await expect(result).toContainText("已导出 1 项任务");
      await expect(result).toContainText(target);
      await onscreen(result);
      await expect(other).toBeFocused();
      expect(JSON.parse(await readFile(target, "utf8")).tasks).toMatchObject([
        { id, notes: "路径核验" },
      ]);

      const create = button(backup, "创建备份…");
      files.save = join(directory, "不存在", "backup.lcb");
      await create.click();
      await onscreen(backup.getByRole("alert"));
      await expect(readFile(files.save)).rejects.toMatchObject({
        code: "ENOENT",
      });
      files.save = join(directory, "原档.lcb");
      await create.click();
      await expect(backup.getByRole("status")).toContainText(files.save);
      await onscreen(backup.getByRole("status"));
      expect((await readFile(files.save)).length).toBeGreaterThan(0);
      await expect(backup.getByRole("alert")).toHaveCount(0);

      files.open = join(directory, "丢失.json");
      await other.click();
      await onscreen(load.getByRole("alert"));
      files.open = target;
      await other.click();
      await button(load, "导入为副本").click();
      await expect(load.getByRole("status")).toContainText("已导入 1 项任务。");
      await onscreen(load.getByRole("status"));
      await expect(load.getByRole("alert")).toHaveCount(0);
      await expect(result).toContainText(target);
      expect(app.requests("file_export")).toHaveLength(2);
      expect(app.requests("backup")).toHaveLength(2);
      expect(app.requests("file_import")).toHaveLength(1);
      await app.restart();
      const tasks = (await call("snapshot")).tasks;
      expect(tasks).toHaveLength(2);
      expect(tasks.map((t) => t.notes)).toEqual(["路径核验", "路径核验"]);
      expect(tasks.filter((t) => t.id !== id)[0].source.id).toBe(id);
    },
  );

  test(
    "完整恢复在操作附近提示换件并允许重选，通过后可读 · " + width,
    async ({ app }) => {
      const { page, call, directory, files } = app;
      const row = await call("save_task", { task: { title: "复原目标" } });
      const file = join(directory, "保全.lcb");
      await call("backup", { path: file });
      const bytes = await readFile(file);
      await app.restart(true);
      await jump(page, "data");
      await page.setViewportSize({ width, height });
      const box = panel(page, "完整备份与恢复");
      const choose = button(box, "选择备份…"),
        apply = button(box, "恢复到本机");
      files.open = file;
      await choose.click();
      await expect(apply).toBeEnabled();
      await writeFile(file, Buffer.concat([bytes, Buffer.from(" ")]));
      await apply.click();
      await onscreen(box.getByRole("alert"));
      expect((await call("snapshot")).tasks).toHaveLength(0);
      await writeFile(file, bytes);
      await choose.click();
      await expect(apply).toBeEnabled();
      const previous = await box.elementHandle();
      const meta = width === 340 ? app.holdNextReply("workspace_meta") : null;
      try {
        await apply.click();
        if (meta) {
          await meta.received;
          await expect(box.getByRole("status")).toContainText("恢复完成");
          await onscreen(box.getByRole("status"));
        }
      } finally {
        meta?.release();
      }
      // Require delivery again on the new owner's actual panel.
      await expect
        .poll(() => previous.evaluate((p) => p.isConnected))
        .toBe(false);
      await expect(box.getByRole("status")).toContainText("恢复完成");
      await onscreen(box.getByRole("status"));
      await expect(box.getByRole("alert")).toHaveCount(0);
      await app.restart();
      expect(await call("get_task", { id: row.id })).toMatchObject({
        title: "复原目标",
      });
    },
  );
}
test("较早的导出结果晚到，不能替换新操作的成功路径", async ({ app }) => {
  const { page, files, call, directory } = app;
  const row = await call("save_task", { task: { title: "两次导出" } });
  await page.reload();
  await jump(page, "data");
  const [one, two] = ["较早", "较新"].map((name) =>
    join(directory, name + ".json"),
  );
  const box = panel(page, "导出 JSON");
  const submit = async (path) => {
    files.save = path;
    await button(box, "预览范围").click();
    await button(box, "保存 JSON…").click();
  };
  const hold = app.holdNextReply("file_export");
  try {
    await submit(one);
    await hold.received;
    await jump(page, "settings");
    await jump(page, "data");
    await submit(two);
    await expect(box.getByRole("status")).toContainText(two);
  } finally {
    hold.release();
  }
  await hold.delivered;
  const results = box.getByRole("status");
  await expect(results).toHaveCount(2);
  await expect(results.first()).toContainText(two);
  await expect(results.first()).not.toContainText(one);
  await expect(results.last()).toContainText(one);
  await expect(results.last()).not.toContainText(two);
  for (const path of [one, two])
    expect(
      JSON.parse(await readFile(path, "utf8")).tasks.map((t) => t.id),
    ).toEqual([row.id]);
  expect(app.requests("file_export")).toHaveLength(2);
});

for (const importing of [true, false])
  test(
    "旧" +
      (importing ? "导入回执" : "备份读取失败") +
      "不移走正在核对的导出范围",
    async ({ app }) => {
      const { page, call, files, directory } = app;
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width: 1040, height: 360 });
      if (importing) await call("save_task", { task: { title: "保留焦点" } });
      files.open = join(directory, importing ? "原件.json" : "缺失.lcb");
      if (importing)
        await call("file_export", {
          scope: "all",
          path: files.open,
          expected_revision: (await call("workspace_meta")).revision,
        });
      await page.reload();
      await jump(page, "data");
      const op = importing ? "file_import" : "preview_backup";
      const focus = page.getByRole("combobox", { name: "范围", exact: true });
      const hold = app.holdNextRequest(op);
      try {
        if (importing) await button(page, "选择并预览…").click();
        await button(page, importing ? "导入为副本" : "选择备份…").click();
        await hold.received;
        await focus.selectOption("filter");
        await focus.focus();
        await expect(focus).toBeInViewport({ ratio: 1 });
      } finally {
        hold.release();
      }
      const result = importing
        ? panel(page, "导入 JSON").getByRole("status")
        : panel(page, "完整备份与恢复").getByRole("alert");
      if (importing) {
        await hold.delivered;
        await expect(result).toContainText("已导入 1 项任务");
      } else {
        await expect(hold.delivered).rejects.toThrow();
        await expect(result).toContainText("请检查");
      }
      await expect(focus).toBeFocused();
      await expect(focus).toHaveValue("filter");
      await expect(focus).toBeInViewport({ ratio: 1 });
      expect(app.requests(op)).toHaveLength(1);
      expect((await call("snapshot")).tasks).toHaveLength(importing ? 2 : 0);
      await result.scrollIntoViewIfNeeded();
      await onscreen(result);
    },
  );
