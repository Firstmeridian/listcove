import { test, expect, jump, quick, hold } from "./fixture.mjs";
import { useEnglish } from "./input-refresh.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const ready = (page) =>
  expect(page.locator(".tasks")).toHaveAttribute("aria-busy", "false");
const route = (list) => "list/" + list.id;
const nav = (page, list) => page.locator(`[data-nav="${route(list)}"]`);

async function seed(app, { en = false, name = "Plan", global = false } = {}) {
  const { page, call } = app;
  const source = await call("create_list", { name });
  const live = await call("create_list", { name: "Available" });
  const {
    tasks: [original, other],
  } = await call("create_tasks", {
    tasks: [
      { title: "Original", list_id: source.id },
      { title: "Other", list_id: live.id },
    ],
  });
  if (en) await useEnglish(page);
  if (global)
    await page.evaluate(
      (id) =>
        localStorage.setItem(
          "listcove.filters",
          JSON.stringify({ list_ids: [id] }),
        ),
      live.id,
    );
  await page.reload();
  await jump(page, route(source));
  await ready(page);
  await expect(page.locator("#task-entry-" + original.id)).toBeVisible();
  return { source, live, original, other };
}

for (const en of [false, true]) {
  const name = en ? "Unassigned" : "未归属清单";
  test(`${name} · 同名清单失效，原任务和全局筛选在重启后仍可核对`, async ({
    app,
  }) => {
    const { page, call } = app;
    const { source, live, original } = await seed(app, {
      en,
      name,
      global: true,
    });
    const heading = en ? "This list is unavailable" : "此清单已不可用";
    const destination = button(
      page,
      en ? "View unassigned tasks" : "查看未归属任务",
    );
    const saveSort = button(page, en ? "Save sort" : "保存排序");
    await expect(saveSort).toBeEnabled();
    const searches = app.requests("search_tasks").length;
    await call("delete_list", { id: source.id });
    const replacement = await call("create_list", { name });
    await call("save_task", {
      task: { title: "Replacement", list_id: replacement.id },
    });
    const current = await call("workspace_meta");
    const seen = app.observeReply("workspace_meta");
    await app.notify();
    expect((await seen).revision).toBe(current.revision);
    await expect(nav(page, source)).toHaveCount(0);
    const check = async () => {
      await ready(page);
      expect.soft(await page.locator("h1").innerText()).toBe(heading);
      expect.soft(await destination.isVisible()).toBe(true);
      expect.soft(await page.locator(".empty-tasks").count()).toBe(0);
      expect.soft(await saveSort.isEnabled()).toBe(false);
      if (await saveSort.isEnabled()) await saveSort.click();
      await expect(page.locator(".task-content")).toHaveCount(0);
      expect.soft(app.requests("save_view")).toHaveLength(0);
      expect((await call("workspace_meta")).revision).toBe(current.revision);
    };
    await check();
    await app.restart();
    await expect(nav(page, replacement)).toBeVisible();
    await check();
    expect
      .soft(
        app
          .requests("search_tasks")
          .slice(searches)
          .filter((q) => q.list_ids?.includes(source.id)),
      )
      .toHaveLength(0);
    // Starting a new draft after restart still cannot target a same-name replacement.
    const fresh = page.locator("#quick-title");
    await fresh.fill("Do not redirect");
    await fresh.press("Enter");
    await expect(quick(page).getByRole("alert")).toContainText(
      en ? "Choose another list" : "请重新选择清单",
    );
    await expect(fresh).toHaveValue("Do not redirect");
    expect(app.requests("save_task")).toHaveLength(0);
    expect((await call("workspace_meta")).revision).toBe(current.revision);
    const filtered = app.observeReply(
      "search_tasks",
      (q) => q.view === "unassigned",
    );
    if (await destination.isVisible()) await destination.click();
    else await jump(page, "unassigned");
    expect((await filtered).tasks).toHaveLength(0);
    expect(app.requests("search_tasks").at(-1).list_ids).toEqual([live.id]);
    await expect(page.locator(".empty-tasks")).toContainText(
      en ? "All lists" : "全部清单",
    );
    await button(page, en ? "Filters" : "筛选").click();
    await button(page, en ? "Filter lists" : "清单筛选").click();
    await button(page, en ? "All lists" : "全部清单").click();
    await page.keyboard.press("Escape");
    const row = page.locator("#task-entry-" + original.id);
    await expect(row).toBeVisible();
    await row.click();
    const dialog = page.getByRole("dialog");
    await dialog
      .getByLabel(en ? "Notes" : "备注", { exact: true })
      .fill("Edited without a move");
    const accepted = app.observeReply("save_task");
    await button(dialog, en ? "Save" : "保存").click();
    await accepted;
    await expect(dialog).toHaveCount(0);
    await app.restart();
    await expect(row).toBeVisible();
    expect(await call("get_task", { id: original.id })).toMatchObject({
      unassigned: true,
      list_id: source.id,
      notes: "Edited without a move",
    });
    expect(app.requests("save_task")).toHaveLength(1);
  });

  test(`${name} · 保留原草稿，改选后仅写一次`, async ({ app }) => {
    const { page, call } = app;
    const { source, live } = await seed(app, {
      en,
      name: en ? "Plan" : "计划",
    });
    const field = page.locator("#quick-title");
    const picker = button(quick(page), en ? "List" : "所属清单");
    await field.fill("Draft");
    await button(quick(page), en ? "More" : "更多").click();
    await quick(page)
      .getByLabel(en ? "Notes" : "备注", { exact: true })
      .fill("Before deletion");
    await call("delete_list", { id: source.id });
    const after = await call("workspace_meta");
    await app.notify();
    await expect(nav(page, source)).toHaveCount(0);
    await ready(page);
    await field.press("Enter");
    await expect(quick(page).getByRole("alert")).toContainText(
      en ? "Choose another list" : "请重新选择清单",
    );
    expect
      .soft(await picker.evaluate((el) => document.activeElement === el))
      .toBe(true);
    await expect(field).toHaveValue("Draft");
    await jump(page, route(live));
    await field.press("Enter");
    await expect(picker).toHaveText(
      en ? "Choose a new list" : "请重新选择清单",
    );
    expect(app.requests("save_task")).toHaveLength(0);
    expect((await call("workspace_meta")).revision).toBe(after.revision);
    await picker.click();
    await quick(page).getByRole("radio", { name: live.name }).click();
    await expect(picker).toHaveText(live.name);
    const saved = app.observeReply("save_task");
    await field.press("Enter");
    const result = await saved;
    await expect(page.locator("#task-entry-" + result.id)).toBeVisible();
    await app.restart();
    await expect(page.locator("#task-entry-" + result.id)).toBeVisible();
    expect(app.requests("save_task")).toMatchObject([
      { task: { title: "Draft", notes: "Before deletion", list_id: live.id } },
    ]);
    expect(
      (await call("snapshot")).tasks.filter((t) => t.title === "Draft"),
    ).toMatchObject([
      { id: result.id, list_id: live.id, notes: "Before deletion" },
    ]);
  });
}

for (const op of ["save_view", "save_task"])
  test(`${op} · 请求发出后清单才失效，宿主拒绝并可在明确目标上重试`, async ({
    app,
  }) => {
    const { page, call } = app;
    const { source, live } = await seed(app);
    const saving = op === "save_task";
    const title = page.locator("#quick-title");
    const action = button(page, "保存排序");
    const submit = () => (saving ? title.press("Enter") : action.click());
    if (saving) await title.fill("In flight");
    else await page.getByLabel("排序方式").selectOption("due");
    const pending = app.holdNextRequest(op);
    await submit();
    const input = await pending.received;
    expect((input.task ?? input).list_id).toBe(source.id);
    await call("delete_list", { id: source.id });
    const before = await call("workspace_meta");
    pending.release();
    await expect(pending.delivered).rejects.toThrow(/stale_version|not_found/);
    await expect(nav(page, source)).toHaveCount(0);
    await ready(page);
    expect(app.requests(op)).toHaveLength(1);
    expect(await call("workspace_meta")).toEqual(before);
    expect.soft(await page.locator("h1").innerText()).toBe("此清单已不可用");
    if (saving) {
      const alert = quick(page).getByRole("alert");
      await expect(alert).toBeVisible();
      expect.soft(await alert.innerText()).toMatch(/清单|分类/);
      expect(await alert.innerText()).not.toMatch(
        /not_found|stale_version|未确认/,
      );
      await expect(title).toHaveValue("In flight");
      await button(quick(page), "所属清单").click();
      await quick(page).getByRole("radio", { name: live.name }).click();
    }
    await jump(page, route(live));
    await ready(page);
    if (!saving) await page.getByLabel("排序方式").selectOption("due");
    const accepted = app.observeReply(op);
    await submit();
    await accepted;
    await app.restart();
    await ready(page);
    expect(app.requests(op).map((q) => (q.task ?? q).list_id)).toEqual([
      source.id,
      live.id,
    ]);
    if (saving)
      await expect(
        page.locator(".task-content").filter({ hasText: "In flight" }),
      ).toHaveCount(1);
    else
      expect((await call("workspace_meta")).views).toMatchObject([
        { id: live.id, sort: "due" },
      ]);
  });

test("清单目录读取失败先重试，删除无关清单仍能保存有效空清单排序", async ({
  app,
}) => {
  const { page, call } = app;
  const { source, live, original } = await seed(app);
  await call("update_task", { id: original.id, list_id: "inbox" });
  await call("delete_list", { id: live.id });
  app.failNextRead("workspace_meta");
  await app.notify();
  await expect(page.getByRole("alert")).toContainText("模拟读取失败");
  await expect(page.locator("h1")).toHaveText(source.name);
  await button(page, "重试").click();
  await expect(nav(page, live)).toHaveCount(0);
  await ready(page);
  await expect(page.locator(".empty-tasks")).toContainText("此视图暂无任务");
  const saved = app.observeReply("save_view");
  await page.getByLabel("排序方式").selectOption("manual");
  await button(page, "保存排序").click();
  await saved;
  await app.restart();
  await ready(page);
  await expect(page.getByLabel("排序方式")).toHaveValue("manual");
  expect(app.requests("save_view")).toMatchObject([
    { list_id: source.id, sort: "manual" },
  ]);
});

test("按住保存排序时原清单被删除，释放及后续操作不写旧目标", async ({
  app,
}) => {
  const { page, call } = app;
  const { source, live } = await seed(app);
  const save = button(page, "保存排序");
  const release = await hold(page, save, true);
  await call("delete_list", { id: source.id });
  const current = await call("workspace_meta");
  await app.notify();
  await expect(nav(page, source)).toHaveCount(0);
  await release();
  await ready(page);
  expect.soft(await save.isEnabled()).toBe(false);
  if (await save.isEnabled()) await save.click();
  expect.soft(app.requests("save_view")).toHaveLength(0);
  expect(await call("workspace_meta")).toEqual(current);
  await jump(page, route(live));
  await ready(page);
  const accepted = app.observeReply("save_view");
  await save.click();
  await accepted;
  expect(app.requests("save_view")).toMatchObject([{ list_id: live.id }]);
});

test("打开时等待清单目录，首次读取失败不误报失效，重试后核对真实任务", async ({
  app,
}) => {
  const { page } = app;
  const { source, original } = await seed(app);
  const pending = app.holdNextReply("workspace_meta");
  await page.reload();
  await pending.received;
  await expect(page.getByText("正在打开工作区…")).toBeVisible();
  await expect(page.locator("h1")).not.toContainText("已不可用");
  await expect(button(page, "查看未归属任务")).toHaveCount(0);
  pending.release();
  await pending.delivered;
  await ready(page);
  app.failNextRead("workspace_meta");
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("模拟读取失败");
  await expect(page.locator("h1")).not.toContainText("已不可用");
  await expect(button(page, "查看未归属任务")).toHaveCount(0);
  const restored = app.observeReply("search_tasks", (q) =>
    q.list_ids?.includes(source.id),
  );
  await button(page, "重试").click();
  expect((await restored).tasks.map((t) => t.id)).toEqual([original.id]);
  await expect(page.locator("h1")).toHaveText(source.name);
  await expect(page.locator("#task-entry-" + original.id)).toBeVisible();
  await expect(button(page, "保存排序")).toBeEnabled();
});

test("清单失效后才到达的旧任务查询，不能恢复旧行或改投全部任务", async ({
  app,
}) => {
  const { page, call } = app;
  const { source, original } = await seed(app);
  const pending = app.holdNextReply(
    "search_tasks",
    (q) => q.list_ids?.includes(source.id) && q.text === "Original",
  );
  await page.getByLabel("搜索任务").fill("Original");
  expect((await pending.received).tasks.map((t) => t.id)).toEqual([
    original.id,
  ]);
  const count = app.requests("search_tasks").length;
  await call("delete_list", { id: source.id });
  await app.notify();
  await expect(nav(page, source)).toHaveCount(0);
  pending.release();
  await pending.delivered;
  await ready(page);
  await expect(page.locator(".task-content")).toHaveCount(0);
  await expect(page.getByLabel("搜索任务")).toHaveValue("Original");
  expect.soft(await page.locator("h1").innerText()).toBe("此清单已不可用");
  expect.soft(app.requests("search_tasks")).toHaveLength(count);
  await jump(page, "unassigned");
  await expect(page.locator("#task-entry-" + original.id)).toBeVisible();
});
