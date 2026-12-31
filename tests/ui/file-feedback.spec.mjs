import { readFile } from "node:fs/promises";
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
        const m = node.closest("main"),
          a = m.getBoundingClientRect(),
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
