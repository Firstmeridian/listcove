import { expect, test, hold } from "./fixture.mjs";

const code = ({ id }) => "#" + id.slice(-8);
const button = (root, name) => root.getByRole("button", { name, exact: true });
const visible = (text) => text.normalize("NFC").replace(/\s+/gu, " ").trim();

// Include a temporarily removed step even though it has no ordinary row.
// Reserve both the generated text and longer ID variants as literal titles.
async function openConflict(app, removed, mode, english = false) {
  const { call, page } = app;
  if (english)
    await page.evaluate(() => {
      const key = "listcove.preferences";
      localStorage.setItem(
        key,
        JSON.stringify({
          ...JSON.parse(localStorage.getItem(key)),
          lang: "en",
        }),
      );
    });
  const { id } = await call("save_task", { task: { title: "Review" } });
  const add = (title) => call("add_step", { id, title });
  const [a] = (await add("Order" + "7".repeat(86))).steps;
  const renamed = mode === "双标题";
  const literal = renamed ? code(a) : a.title + " · " + code(a);
  const titles =
    mode === "原文"
      ? [
          literal,
          literal + " · " + a.id.slice(0, 8),
          literal + " · " + a.id,
          literal + " · " + a.id + " · 2",
        ]
      : [mode === "同名" ? a.title : mode === "不同" ? "Confirm" : literal];
  const ordinary = [];
  for (const title of titles) {
    const result = await add(title);
    ordinary.push(result.steps.find((s) => s.id !== a.id && s.title === title));
  }
  const local = { id, step_id: a.id };
  const extra = { id, notes: "Other" };
  await call("test_prepare_peer", [
    ...(removed ? [] : [{ op: "update_task", input: extra }]),
    {
      op: "set_step",
      input: { ...local, completed: true, ...(renamed && { title: "B" }) },
    },
  ]);
  if (removed) await call("update_task", extra);
  if (renamed) await call("set_step", { ...local, title: "A" });
  else await call("remove_step", local);
  await call("test_merge_peer");
  const task = () => call("get_task", { id });
  const key = "step." + a.id;
  const initial = await task();
  expect(initial.conflicts[key]).toHaveLength(2);
  if (!renamed) expect(initial.steps.some((s) => s.id === a.id)).toBe(!removed);
  const before = (await call("history", { id })).events.length;
  await page.reload();
  await page.locator("#task-entry-" + id).click();
  const dialog = page.getByRole("dialog");
  await dialog
    .locator("summary")
    .filter({ hasText: english ? "Review conflicts" : "有冲突待处理" })
    .press("Enter");
  await dialog
    .getByText(english ? "History and field recovery" : "历史与字段恢复", {
      exact: true,
    })
    .press("Space");
  const panel = dialog
    .locator(".conflict")
    .filter({ hasText: english ? "Step conflict" : "步骤冲突" });
  const history = dialog
    .locator(".conflict")
    .filter({ hasText: english ? "Conflicting versions" : "冲突版本" });
  await expect(history).toHaveCount(1);
  const context = panel.locator('[id$="-context"]');
  return {
    id,
    a,
    ordinary,
    dialog,
    key,
    before,
    task,
    history,
    panel,
    context,
    literal,
  };
}

for (const [mode, removed, english] of [
  ["原文", true, false],
  ["原文", false, true],
  ["同名", true, true],
  ["双标题", false, false],
  ["不同", false, false],
]) {
  test(
    "步骤冲突与普通行共同消歧 · " +
      mode +
      (removed ? " · 本机优先" : " · 对端优先"),
    async ({ app }) => {
      const { page, call } = app;
      const {
        id,
        a,
        ordinary,
        dialog,
        before,
        task,
        history,
        panel,
        context,
        literal,
      } = await openConflict(app, removed, mode, english);
      const caption = await context.innerText();
      const [b] = ordinary;
      const row = dialog.locator("#step-label-" + b.id);
      const names = await dialog.locator(".step-row label").allInnerTexts();
      expect(names).toHaveLength(ordinary.length);
      expect(new Set([caption, ...names].map(visible)).size).toBe(
        ordinary.length + 1,
      );
      expect(caption).toContain(code(a));
      if (mode === "原文" || mode === "双标题")
        await expect(row).toHaveText(literal);
      if (mode === "同名") await expect(row).toContainText(code(b));
      if (mode === "不同") {
        expect(caption).toBe(literal);
        await expect(row).toHaveText(b.title);
      }
      await expect(history).toContainText(caption);
      await expect(
        button(row.locator("../.."), english ? "Remove step" : "移除步骤"),
      ).toHaveAccessibleDescription(await row.innerText());
      const renamed = mode === "双标题";
      const selected = renamed
        ? panel
            .locator(".line")
            .filter({ hasText: "B · 已完成" })
            .getByRole("button")
        : button(panel, english ? "Keep removed" : "确认移除");
      for (const choice of await panel.locator(".line").all()) {
        await expect(choice.getByRole("button")).toHaveAccessibleDescription(
          (await choice.locator("span").innerText()) + " " + caption,
        );
      }
      if (mode === "原文") {
        expect(caption).toBe(literal + " · " + a.id + " · 3");
        await page.emulateMedia({ reducedMotion: "reduce" });
        for (const width of [1040, 721, 720, 491, 490, 390, 340]) {
          await page.setViewportSize({
            width,
            height: width > 500 ? 720 : 360,
          });
          // Check actual text fragments, including the terminal distinction.
          // The dialog scrolls vertically. No horizontal panning is required.
          for (const entry of [context, row, history]) {
            await entry.scrollIntoViewIfNeeded();
            expect(
              await entry.evaluate((node) => {
                const dialog = node.closest("dialog");
                const { left, right } = dialog.getBoundingClientRect();
                const range = new Range();
                range.selectNodeContents(node);
                const boxes = [...range.getClientRects()].filter(
                  (r) => r.width > 0,
                );
                return (
                  dialog.scrollWidth === dialog.clientWidth &&
                  boxes.length > 0 &&
                  boxes.every(
                    (r) =>
                      r.left >= Math.max(left, 0) &&
                      r.right <= Math.min(right, innerWidth),
                  )
                );
              }),
            ).toBe(true);
          }
        }
      }
      const resolved = app.observeReply("resolve_step");
      await selected.press("Space");
      await resolved;
      await expect(panel).toHaveCount(0);
      const check = dialog.getByRole("checkbox", {
        name: b.title,
        exact: true,
      });
      await expect(check).toHaveCount(1);
      const checked = app.observeReply("set_step");
      await check.press("Space");
      await checked;
      expect(app.requests("resolve_step")).toMatchObject([
        {
          step_id: a.id,
          candidate: renamed ? { title: "B", completed: true } : null,
        },
      ]);
      expect(app.requests("set_step")).toMatchObject([
        { step_id: b.id, completed: true },
      ]);
      await call("test_merge_peer");
      await app.restart();
      const after = await task();
      expect(after.conflicts).toEqual({});
      const expected = ordinary.map((s, i) => ({ ...s, completed: i === 0 }));
      if (renamed) expected.push({ ...a, title: "B", completed: true });
      expect(after.steps).toHaveLength(expected.length);
      expect(after.steps).toEqual(expect.arrayContaining(expected));
      expect((await call("history", { id })).events).toHaveLength(before + 2);
    },
  );
}

test("按住步骤时名称消歧发生变化又恢复，须重新选择", async ({ app }) => {
  const { page, call } = app;
  const { id, task, dialog, ordinary } = await openConflict(app, true, "不同");
  const [b] = ordinary;
  const row = dialog.locator("#step-label-" + b.id);
  const check = row.locator("..").getByRole("checkbox");
  const release = await hold(page, check, true);
  const added = await call("add_step", { id, title: b.title });
  const peer = added.steps.find((s) => s.id !== b.id && s.title === b.title);
  await app.notify();
  await expect(row).toContainText(code(b));
  await call("remove_step", { id, step_id: peer.id });
  await app.notify();
  await expect(row).toHaveText(b.title);
  const before = await task();
  await release();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(app.requests("set_step")).toHaveLength(0);
  expect(await task()).toEqual(before);
  await expect(
    dialog.getByRole("status").filter({ hasText: "操作期间内容已更新" }),
  ).toBeVisible();
  const commit = app.observeReply("set_step");
  await check.press("Space");
  await commit;
  expect(app.requests("set_step")).toMatchObject([
    { step_id: b.id, completed: true },
  ]);
  await app.restart();
  expect((await task()).steps).toEqual([{ ...b, completed: true }]);
});

// A pair of UUIDs with the same last eight characters cannot be scheduled
// through random generation. Substitute IDs in the read-only detail projection
// to exercise the rendering fallback. Never send these values to the host.
test("两个冲突的短号相同时原文仍可占用一个完整编号", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "Receipt" } });
  const a = "a0000000-0000-4000-8000-a00012345678";
  const b = "b0000000-0000-4000-8000-b00012345678";
  const literal = "Service · #" + a;
  await call("add_step", { id, title: literal });
  await page.reload();
  await page.evaluate(
    ([a, b]) => {
      const bridge = window.__TAURI_INTERNALS__,
        invoke = bridge.invoke;
      bridge.invoke = async (cmd, args) => {
        const value = await invoke(cmd, args);
        if (args?.op === "get_task") {
          const done = { title: "Service", completed: true };
          value.conflicts = {
            ["step." + b]: [null, done],
            ["step." + a]: [done, null],
          };
        }
        return value;
      };
    },
    [a, b],
  );
  await page.locator("#task-entry-" + id).click();
  const d = page.getByRole("dialog");
  await d.locator("summary").filter({ hasText: "有冲突待处理" }).click();
  await d.getByText("历史与字段恢复", { exact: true }).click();
  const labels = d.locator('[id$="-context"]');
  const history = d.locator(".conflict").filter({ hasText: "冲突版本" });
  await expect(labels).toHaveCount(2);
  await expect(history).toHaveCount(2);
  const [first, second] = await labels.allInnerTexts();
  expect(new Set([first, second, literal]).size).toBe(3);
  await expect(d.locator(".step-row label")).toHaveText(literal);
  for (const full of [a, b]) {
    const context = d.locator('[id="step.' + full + '-context"]');
    const text = await context.innerText();
    expect(text).toContain("#" + full);
    await expect(
      button(context.locator(".."), "确认移除"),
    ).toHaveAccessibleDescription("已移除 " + text);
    await expect(history.filter({ hasText: text })).toHaveCount(1);
  }
  expect(app.requests("resolve_step")).toHaveLength(0);
  expect((await call("get_task", { id })).conflicts).toEqual({});
});

for (const [first, second, expected] of [
  ["Café", "Cafe\u0301", "第 4 位 U+0065"],
  ["客户 一", "客户  一", "第 4 位 空格"],
  ["Check A", "Check B", "Check B · 待完成"],
]) {
  test("同一步骤的并发标题显示与选择 · " + first, async ({ app }) => {
    const { page, call } = app;
    const { id } = await call("save_task", { task: { title: "Receipt" } });
    const {
      steps: [{ id: step_id }],
    } = await call("add_step", { id, title: "Review" });
    const rename = (title) => ({ id, step_id, title });
    await call("test_prepare_peer", [{ op: "set_step", input: rename(first) }]);
    await call("set_step", rename(second));
    await call("test_merge_peer");
    await page.reload();
    await page.locator("#task-entry-" + id).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("summary").filter({ hasText: "有冲突待处理" }).click();
    await dialog.getByText("历史与字段恢复", { exact: true }).click();
    const choices = dialog.locator(".conflict .line");
    const history = dialog.locator(".conflict li");
    await expect(choices).toHaveCount(2);
    await expect(history).toHaveCount(2);
    const shown = await choices.locator("span").allInnerTexts();
    expect(new Set(shown.map(visible)).size).toBe(2);
    expect(await history.allInnerTexts()).toEqual(shown);
    if (first === "Check A")
      expect(shown.sort()).toEqual(["Check A · 待完成", "Check B · 待完成"]);
    const key = "step." + step_id;
    const current = await call("get_task", { id });
    const selected = current.conflicts[key].findIndex(
      (c) => c.title === second,
    );
    expect(selected).toBeGreaterThanOrEqual(0);
    const target = choices.nth(selected).getByRole("button");
    await expect(choices.nth(selected).locator("span")).toContainText(expected);
    await expect(target).toHaveAccessibleDescription(
      (await choices.nth(selected).locator("span").innerText()) +
        " #" +
        step_id.slice(-8),
    );
    const saved = app.observeReply("resolve_step");
    await target.press("Space");
    await saved;
    expect(app.requests("resolve_step")).toMatchObject([
      { step_id, candidate: { title: second, completed: false } },
    ]);
    await call("test_merge_peer");
    await app.restart();
    const final = await call("get_task", { id });
    expect(final.steps).toEqual([
      { id: step_id, title: second, completed: false },
    ]);
    expect(final.conflicts).toEqual({});
  });
}
