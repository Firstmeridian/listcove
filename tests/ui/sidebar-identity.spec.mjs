import { test, expect, jump } from "./fixture.mjs";

const nav = (page, id) => page.locator('[data-nav="list/' + id + '"]');
const long = "Service-2027-Winter-Archive-" + "7".repeat(60);

// The button's accessible name and title can be correct even if the only
// visible difference is clipped. Check the actual painted code and its box.
async function codeOnScreen(row, expected) {
  await row.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      row.evaluate((button) => {
        const code = button.querySelector("small");
        if (!code || !code.clientWidth || !code.clientHeight) return null;
        const box = code.getBoundingClientRect();
        const area = button.getBoundingClientRect();
        if (
          getComputedStyle(code).visibility !== "visible" ||
          box.left < area.left ||
          box.right > area.right ||
          box.top < 0 ||
          box.bottom > innerHeight ||
          code.scrollWidth > code.clientWidth
        )
          return null;
        return getComputedStyle(code, "::after").content;
      }),
    )
    .toBe(JSON.stringify(expected));
}

async function full(row) {
  const text = row.locator("span");
  await expect(text).toBeVisible();
  await expect(text).toBeInViewport({ ratio: 1 });
  expect(
    await text.evaluate(
      (label) =>
        label.scrollWidth <= label.clientWidth &&
        label.scrollHeight <= label.clientHeight,
    ),
  ).toBe(true);
}

for (const en of [false, true]) {
  test(
    "侧栏和抽屉 · 同名短号、键盘全名与实际目标 · " + (en ? "en" : "zh"),
    async ({ app }) => {
      const { page, call } = app;
      await page.emulateMedia({ reducedMotion: "reduce" });
      const tasks = new Map();
      for (const title of ["A", "B"]) {
        const { id } = await call("create_list", { name: long });
        tasks.set(
          id,
          (await call("save_task", { task: { title, list_id: id } })).id,
        );
      }
      const group = await call("create_group", { name: "7".repeat(86) });
      const wrap = await call("create_list", {
        name: "Daily review ".repeat(7).trim(),
        group_id: group.id,
      });
      const short = await call("create_list", { name: "ABC" });
      await page.reload();
      if (en) {
        await jump(page, "settings");
        await page.getByLabel("界面语言").selectOption("en");
        await jump(page, "all");
      }
      const open = page.getByLabel(en ? "Open navigation" : "打开导航");
      const toggle = page.getByLabel(
        en ? "Expand or collapse sidebar" : "展开或折叠侧栏",
      );
      const rows = page
        .locator('button[data-nav^="list/"]')
        .filter({ hasText: long });
      await expect(rows).toHaveCount(2);
      const ids = await rows.evaluateAll((buttons) =>
        buttons.map((b) => b.dataset.nav.slice(5)),
      );
      expect(new Set(ids)).toEqual(new Set(tasks.keys()));
      const prefix = en ? "Ungrouped" : "无分组";
      for (const width of [1040, 721, 720, 491, 490, 390, 340]) {
        await page.setViewportSize({ width, height: width < 600 ? 360 : 720 });
        if (width <= 720) await open.press("Enter");
        const shortRow = nav(page, short.id);
        await expect(shortRow).toHaveAccessibleName(short.name);
        await expect(shortRow.locator("small")).toBeHidden();
        await codeOnScreen(nav(page, wrap.id), wrap.id.slice(0, 8));
        for (const id of ids) {
          const label = prefix + " / " + long + " · " + id.slice(0, 8);
          await expect(nav(page, id)).toHaveAccessibleName(label);
          await codeOnScreen(nav(page, id), id.slice(0, 8));
        }
        await rows.last().evaluate((row) => row.previousElementSibling.focus());
        await page.keyboard.press("Tab");
        await expect(rows.last()).toBeFocused();
        await full(rows.last());
        expect(
          await page.evaluate(() =>
            ["main", ".nav-scroll", "dialog[open]", ".group-label"].every(
              (selector) => {
                const el = document.querySelector(selector);
                return !el || el.scrollWidth <= el.clientWidth;
              },
            ),
          ),
        ).toBe(true);
        if (width <= 720) {
          await page.keyboard.press("Escape");
          await expect(open).toBeFocused();
        } else await toggle.focus();
      }
      await open.press("Enter");
      await rows.first().press("Enter");
      const current = page.locator(".tasks[aria-busy=false] .task-content");
      await expect(current).toHaveId("task-entry-" + tasks.get(ids[0]));
      await page.setViewportSize({ width: 1040, height: 760 });
      await toggle.press("Enter");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      for (const id of ids) await codeOnScreen(nav(page, id), id.slice(0, 8));
      await rows.last().evaluate((row) => row.previousElementSibling.focus());
      await page.keyboard.press("Tab");
      await expect(rows.last()).toBeFocused();
      await full(rows.last());
      await page.keyboard.press("Enter");
      await expect(current).toHaveId("task-entry-" + tasks.get(ids[1]));
      await app.restart();
      await expect(current).toHaveId("task-entry-" + tasks.get(ids[1]));
      const lists = (await call("workspace_meta")).lists;
      for (const id of ids)
        expect(lists.find((l) => l.id === id).name).toBe(long);
    },
  );
}

test("侧栏 · 改名后重新判断截断，普通短名不补号", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("create_list", { name: "ABC" });
  const row = nav(page, id);
  await page.reload();
  await expect(row).toHaveAccessibleName("ABC");
  for (const name of [long, "ABC"]) {
    await call("rename_list", { id, name });
    await app.notify();
    await expect(row).toHaveAccessibleName(name);
    if (name === long) await codeOnScreen(row, id.slice(0, 8));
    else {
      await expect(row.locator("small")).toBeHidden();
      await full(row);
    }
  }
});

test("侧栏 · 长名短号同前缀时完整显示两个 ID", async ({ app }) => {
  const { page, call } = app;
  const ids = [
    "12345678-1111-4111-8111-123456789aaa",
    "12345678-1111-4111-8111-123456789aab",
  ];
  // Constrain an otherwise random UUID prefix in a read-only projection.
  await page.evaluate(
    ({ ids, long }) => {
      const bridge = window.__TAURI_INTERNALS__,
        invoke = bridge.invoke;
      bridge.invoke = async (cmd, args) => {
        const value = await invoke(cmd, args);
        if (args?.op === "workspace_meta") {
          value.revision = "synthetic";
          value.lists.push(
            ...ids.map((id, i) => ({ id, name: long + i, deleted: false })),
          );
        }
        return value;
      };
    },
    { ids, long },
  );
  await app.notify();
  for (const id of ids) await codeOnScreen(nav(page, id), id);
  expect((await call("workspace_meta")).lists.map((l) => l.id)).toEqual([
    "inbox",
  ]);
});
