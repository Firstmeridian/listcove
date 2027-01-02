import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const widths = [1040, 721, 720, 491, 490, 390, 340];
const button = (where, name) =>
  where.getByRole("button", { name, exact: true });
async function fit(page, width, anchor) {
  await page.setViewportSize({ width, height: width <= 490 ? 360 : 740 });
  await anchor.scrollIntoViewIfNeeded();
  return anchor.evaluate(async (node) => {
    await document.fonts.ready;
    await new Promise((r) =>
      requestAnimationFrame(() => requestAnimationFrame(r)),
    );
    const root = node.closest("dialog, main");
    const bounds = root.getBoundingClientRect();
    const left = Math.max(bounds.left, 0),
      right = Math.min(innerWidth, bounds.right);
    const outside = [
      ...root.querySelectorAll(
        "button,input,select,textarea,.pick-option,.popover,.extras > details > summary",
      ),
    ]
      .filter((el) => {
        // A forced layout of a closed details subtree can mix a stale
        // DOMRect with a newly computed clientWidth. Measure its summary
        // here and the actual controls after keyboard expansion below.
        if (el.closest(".extras > details:not([open]) > :not(summary)"))
          return false;
        const box = el.getBoundingClientRect();
        return (
          el.clientWidth > 0 && (box.left < left - 1 || box.right > right + 1)
        );
      })
      .map((el) => el.className || el.tagName);
    return {
      width: innerWidth,
      overflow: root.scrollWidth - root.clientWidth,
      outside,
    };
  });
}

for (const lang of ["zh-CN", "en"]) {
  test(
    "各临界宽度可核对长限定名、详情归属和实际导出成员 · " + lang,
    async ({ app }, info) => {
      const { page, call, files, directory } = app;
      const en = lang === "en",
        t = (zh, other) => (en ? other : zh);
      await page.emulateMedia({ reducedMotion: "reduce" });
      const group = await call("create_group", { name: "7".repeat(86) });
      const group2 = await call("create_group", {
        name: "Annual review ".repeat(6).trim(),
      });
      const reserved = t("未归属清单", "Unassigned");
      const rows = [];
      for (const [name, owner] of [
        [reserved, group],
        ["X".repeat(90), group],
        ["Review terms ".repeat(6).trim(), group2],
        ["AB", group2],
      ]) {
        const list = await call("create_list", { name, group_id: owner.id });
        const task = await call("save_task", {
          task: { title: "Review", list_id: list.id, notes: owner.name },
        });
        rows.push({ list, task, owner });
      }
      await call("save_task", {
        task: { title: "Review", notes: "Not chosen" },
      });
      await page.reload();
      if (en) {
        await jump(page, "settings");
        await page.getByLabel("界面语言").selectOption("en");
      }
      const samples = [];
      const measure = async (where, anchor) => {
        for (const width of widths)
          samples.push({ where, ...(await fit(page, width, anchor)) });
        await page.setViewportSize({ width: 1040, height: 760 });
      };
      const first = rows[0];
      await jump(page, "list/" + first.list.id);
      const entry = page.locator("#task-entry-" + first.task.id);
      await button(page, t("选择", "Select")).click();
      await measure("list", entry);
      await entry.press("Enter");
      const dialog = page.getByRole("dialog");
      const trigger = dialog.locator(".pick-trigger").first();
      await expect(trigger).toContainText(first.owner.name);
      await measure("detail", trigger);
      await trigger.press("Space");
      const option = dialog.getByRole("radio", { name: new RegExp(reserved) });
      await expect(option).toBeChecked();
      await measure("picker", option.locator(".."));
      await option.press("Escape");
      await expect(trigger).toBeFocused();
      const extras = dialog.locator(".extras");
      const fields = [
        extras.getByLabel(t("步骤名称", "Step title")),
        button(extras, t("选择文件…", "Choose file…")),
        extras.getByLabel(t("频率", "Frequency")),
      ];
      for (const [i, field] of fields.entries()) {
        await expect(field).toBeHidden();
        await extras
          .locator(":scope > details > summary")
          .nth(i)
          .press("Enter");
        await expect(field).toBeVisible();
      }
      await measure("expanded", fields[0]);
      for (const field of fields) await expect(field).toBeVisible();
      await trigger.focus();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(entry).toBeFocused();
      await jump(page, "catalog");
      await button(page.locator("main .segmented"), t("清单", "Lists")).click();
      await measure(
        "categories",
        page
          .locator(".category-list .line")
          .filter({ hasText: reserved })
          .first(),
      );
      await jump(page, "data");
      const scope = page.locator("main fieldset").first();
      await scope.locator("select").first().selectOption("list");
      for (const { list, owner, task } of rows) {
        const choice = scope.locator("select").nth(1);
        await choice.selectOption(list.id);
        const preview = button(scope, t("预览范围", "Preview scope"));
        const save = button(scope, t("保存 JSON…", "Save JSON…"));
        await expect(save).toHaveCount(0);
        await preview.press("Enter");
        await expect(save).toBeEnabled();
        await measure("export " + list.name.slice(0, 12), save);
        await page.setViewportSize({ width: 340, height: 360 });
        await preview.focus();
        await page.keyboard.press("Tab");
        await expect(save).toBeFocused();
        const bounds = await save.evaluate((b) => {
          const m = b.closest("main");
          return {
            control: b.getBoundingClientRect().toJSON(),
            main: m.getBoundingClientRect().toJSON(),
            y: m.scrollTop,
            maxScroll: m.scrollHeight - m.clientHeight,
          };
        });
        await expect(save, JSON.stringify(bounds)).toBeInViewport({ ratio: 1 });
        expect(bounds.control.top - bounds.main.top).toBeGreaterThanOrEqual(4);
        expect(
          bounds.main.bottom - bounds.control.bottom,
        ).toBeGreaterThanOrEqual(4);
        const labels = await scope.innerText();
        if (list.id === first.list.id)
          await page.screenshot({
            path: info.outputPath("reserved-" + lang + ".png"),
          });
        files.save = join(directory, lang + list.id + ".json");
        const wrote = app.observeReply("file_export");
        await page.keyboard.press("Enter");
        await wrote;
        const doc = JSON.parse(await readFile(files.save, "utf8"));
        expect(doc.tasks).toMatchObject([
          { id: task.id, list_id: list.id, notes: owner.name },
        ]);
        expect(doc.groups.map((g) => g.id)).toEqual([owner.id]);
        expect(labels).toContain(list.name);
        if (list.id === first.list.id) expect(labels).toContain(owner.name);
        await page.setViewportSize({ width: 1040, height: 760 });
      }
      expect(app.requests("file_export")).toHaveLength(rows.length);
      expect(samples).toHaveLength(widths.length * (5 + rows.length));
      expect(samples.filter((x) => x.overflow > 1 || x.outside.length)).toEqual(
        [],
      );
    },
  );
}

for (const [lang, name] of [
  ["zh-CN", "未归属清单"],
  ["en", "Unassigned"],
  ["zh-CN", "Z".repeat(90)],
]) {
  test(
    "340 像素保存长名称的真实清单 · " + lang + " · " + name.slice(0, 8),
    async ({ app }) => {
      const { page, call, directory, files } = app;
      const en = lang === "en";
      const group = await call("create_group", { name: "7".repeat(86) });
      const list = await call("create_list", { name, group_id: group.id });
      const target = await call("save_task", {
        task: { title: "目标", list_id: list.id },
      });
      await call("save_task", { task: { title: "其他" } });
      await page.reload();
      if (en) {
        await jump(page, "settings");
        await page.getByLabel("界面语言").selectOption("en");
      }
      await jump(page, "data");
      const area = page.locator("main fieldset").first();
      await area.locator("select").first().selectOption("list");
      await area.locator("select").nth(1).selectOption(list.id);
      const check = button(area, en ? "Preview scope" : "预览范围"),
        save = button(area, en ? "Save JSON…" : "保存 JSON…");
      const before = await fit(page, 340, check);
      await check.click();
      const after = await fit(page, 340, save);
      files.save = join(directory, "scope.json");
      const wrote = app.observeReply("file_export");
      await save.click();
      await wrote;
      expect(
        JSON.parse(await readFile(files.save, "utf8")).tasks.map((t) => t.id),
      ).toEqual([target.id]);
      expect(before).toEqual({ width: 340, overflow: 0, outside: [] });
      expect(after).toEqual(before);
    },
  );
}

for (const lang of ["zh-CN", "en"])
  for (const listMode of [true, false]) {
    test(
      "选择导出范围的空项不会与原名及补全后的字面名称重合 · " +
        lang +
        " · " +
        (listMode ? "list" : "group"),
      async ({ app }) => {
        const { page, directory, files, call } = app;
        const en = lang === "en";
        const prompt = listMode
          ? en
            ? "Choose list"
            : "选择清单"
          : en
            ? "Choose group"
            : "选择分组";
        const make = (name) =>
          call(listMode ? "create_list" : "create_group", { name });
        const real = await make(prompt);
        await make("— " + prompt + " —");
        await make("— " + prompt + " (2) —");
        const plain = await make("Other");
        const temp = await make("Temporary");
        const selected = listMode
          ? real
          : await call("create_list", { name: "目标清单", group_id: real.id });
        const task = await call("save_task", {
          task: { title: "同名", list_id: selected.id },
        });
        await call("save_task", { task: { title: "同名" } });
        await page.reload();
        if (en) {
          await jump(page, "settings");
          await page.getByLabel("界面语言").selectOption("en");
        }
        await jump(page, "data");
        const scope = page.getByRole("combobox", {
          name: en ? "Scope" : "范围",
          exact: true,
        });
        await scope.selectOption(listMode ? "list" : "group");
        const picker = page.getByRole("combobox", {
          name: prompt,
          exact: true,
        });
        const preview = button(page, en ? "Preview scope" : "预览范围");
        await picker.selectOption(temp.id);
        await call(listMode ? "delete_list" : "delete_group", { id: temp.id });
        await app.notify();
        await expect(picker).toHaveValue("");
        await expect(preview).toBeDisabled();
        const options = await picker.evaluate((node) =>
          Array.from(node.options)
            .filter((o) => !o.hidden)
            .map((o) => [o.value, o.label]),
        );
        expect(options.find((item) => item[0] === plain.id)[1]).toBe("Other");
        await picker.selectOption(real.id);
        await preview.click();
        files.save = join(directory, "真名.json");
        const exported = app.observeReply("file_export");
        await button(page, en ? "Save JSON…" : "保存 JSON…").click();
        await exported;
        expect(
          JSON.parse(await readFile(files.save, "utf8")).tasks.map((t) => t.id),
        ).toEqual([task.id]);
        expect(app.requests("preview_export")).toHaveLength(1);
        expect(options.find((item) => item[0] === real.id)[1]).toBe(prompt);
        expect(options.find((item) => !item[0])[1]).not.toBe(prompt);
        expect(new Set(options.map((item) => item[1])).size).toBe(
          options.length,
        );
      },
    );
  }
