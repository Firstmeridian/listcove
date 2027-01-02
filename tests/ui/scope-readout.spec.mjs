import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { test, expect, jump } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const control = (root, name) =>
  root.getByRole("combobox", { name, exact: true });
const preview = (page) => button(page, "预览范围");
const save = (page) => button(page, "保存 JSON…");
const card = (page) => page.getByRole("region", { name: "生效的筛选" });
const oldDay = "2026-11-30",
  newDay = "2026-12-01";
async function inNovember(page) {
  await page.clock.setFixedTime(new Date("2026-11-30T15:59:42Z"));
  await page.reload();
  await expect(page.locator(".eyeline")).toHaveText("2026年11月30日");
}
async function toData(page) {
  await jump(page, "data");
  await control(page, "范围").selectOption("filter");
}
async function showStats(app) {
  const { page } = app;
  await jump(page, "stats");
  await expect(page.locator(".metric strong").first()).toBeVisible();
  const got = app.observeReply("stats");
  await control(page, "统计范围").selectOption("true");
  return got;
}
async function written(app, name) {
  const { page, directory, files } = app;
  files.save = join(directory, name + ".json");
  const sent = app.observeReply("file_export");
  await save(page).click();
  await sent;
  return JSON.parse(await readFile(files.save, "utf8"));
}
async function summary(page) {
  const main = page.locator("main");
  return { text: await main.innerText(), aria: await main.ariaSnapshot() };
}

test("同题等量的日期和维度变化在统计、导出和实际清单中一致", async ({
  app,
}) => {
  const { page, call } = app;
  const previous = "2026-11-29";
  const {
    tasks: [a, b, c],
  } = await call("create_tasks", {
    tasks: [
      { title: "同题", planned_date: oldDay, due: { date: previous } },
      {
        title: "同题",
        planned_date: previous,
        due: { at: "2026-11-29T16:30:00Z", timezone: "UTC" },
      },
      { title: "同题" },
    ],
  });
  await inNovember(page);
  const saved = [];
  for (const [day, dim, row, pinned] of [
    [oldDay, "planned", a, false],
    [oldDay, "planned", a, true],
    [previous, "planned", b, true],
    [oldDay, "due", b, true],
    [previous, "due", a, true],
    ["undated", "due", c, true],
  ]) {
    await jump(page, "calendar");
    await control(page, "日期维度").selectOption(dim);
    if (pinned) await page.locator("#day-" + day).click();
    await expect(page.locator(".calendar-task")).toHaveId(
      "calendar-" + dim + "-" + day + "-" + row.id,
    );
    expect((await showStats(app)).total).toEqual(1);
    const stats = await summary(page);
    const statsRequest = app.requests("stats").at(-1);
    await toData(page);
    await preview(page).click();
    await expect(save(page)).toBeEnabled();
    const output = await summary(page);
    const doc = await written(app, "同题" + saved.length);
    expect(doc.tasks.map((t) => t.id)).toEqual([row.id]);
    expect(statsRequest).toMatchObject(doc.scope.query);
    expect(doc.scope.query).toMatchObject({
      dimension: dim,
      timezone: "Asia/Hong_Kong",
      ...(day === "undated" ? { undated: true } : { from: day, to: day }),
    });
    saved.push({ stats, output, dim, day, pinned });
  }
  for (const [index, { stats, output, dim, day, pinned }] of saved.entries()) {
    for (const key of ["text", "aria"]) {
      for (const fact of [
        pinned ? "手选日期" : "自动跟随今天",
        day === "undated" ? "无日期" : day,
        dim === "due" ? "截止日期" : "计划日期",
        "香港",
      ]) {
        expect(stats[key]).toContain(fact);
        expect(output[key]).toContain(fact);
      }
      if (index === 3) expect(output[key]).toContain("2026-11-30 00:30");
    }
  }
  expect(app.requests("file_export")).toHaveLength(6);
});

test("半填日期沿用最后生效区间，清单、标签、搜索和状态在两处完整可见", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("create_list", { name: "月结" });
  const tag = await call("create_tag", { name: "报表" });
  const {
    tasks: [a],
  } = await call("create_tasks", {
    tasks: [
      { title: "账目", list_id: id, tag_ids: [tag.id], planned_date: oldDay },
      {
        title: "账目",
        list_id: id,
        tag_ids: [tag.id],
        planned_date: "2026-11-29",
      },
      { title: "其他", list_id: id, tag_ids: [tag.id], planned_date: oldDay },
    ],
  });
  await inNovember(page);
  await jump(page, "list/" + id);
  await button(page, "筛选").click();
  await button(page, "标签筛选").click();
  await page.getByRole("checkbox", { name: "报表", exact: true }).check();
  await page.keyboard.press("Escape");
  await control(page, "完成状态").selectOption("open");
  await page.getByPlaceholder("搜索任务…").fill("账目");
  const from = page.getByLabel("从", { exact: true });
  await from.fill(oldDay);
  await expect(page.locator(".tasks[aria-busy=false] .task-content")).toHaveId(
    "task-entry-" + a.id,
  );
  await from.focus();
  await from.press("Backspace");
  expect(await from.evaluate((x) => x.validity.badInput)).toBe(true);
  expect((await showStats(app)).total).toEqual(1);
  const facts = await card(page).innerText();
  for (const fact of [
    "清单页",
    "月结",
    "报表",
    "账目",
    "待完成",
    oldDay,
    "计划日期",
  ])
    expect(facts).toContain(fact);
  await toData(page);
  expect(await card(page).innerText()).toBe(facts);
  await preview(page).click();
  const doc = await written(app, "最后条件");
  expect(doc.tasks.map((t) => t.id)).toEqual([a.id]);
  expect(doc.scope.query).toMatchObject({
    from: oldDay,
    text: "账目",
    state: "open",
    tag_ids: [tag.id],
    list_ids: [id],
  });
});

for (const filter of [
  { view: "all", unknown_selector: ["missing"] },
  { view: "all", from: newDay, to: oldDay, tag_ids: "missing" },
  { calendarDay: "2026-02-31", base: { view: "all", dimension: "due" } },
  { list: { view: "all", list_ids: ["inbox"], text: { label: "未确认" } } },
])
  test(
    "无法确认的历史范围不降级为全部或冒充空交集 · " +
      Object.keys(filter).join(","),
    async ({ app }) => {
      const { page, call } = app;
      const row = await call("save_task", { task: { title: "不可静默导出" } });
      await inNovember(page);
      await toData(page);
      await page.evaluate((filter) => {
        const key = "listcove.scope";
        const stored = JSON.parse(localStorage.getItem(key));
        localStorage.setItem(key, JSON.stringify({ ...stored, filter }));
      }, filter);
      await page.reload();
      await control(page, "范围").selectOption("filter");
      await expect(preview(page)).toBeDisabled();
      await expect(page.getByText(/请先在任务列表或日历中确认/)).toBeVisible();
      await jump(page, "stats");
      await expect(page.locator(".metric strong").first()).toHaveText("1");
      await control(page, "统计范围").selectOption("true");
      await expect(page.getByText(/请先在任务列表或日历中确认/)).toBeVisible();
      expect(app.requests("preview_export")).toHaveLength(0);
      await jump(page, "data");
      await control(page, "范围").selectOption("all");
      await preview(page).click();
      const doc = await written(app, "主动全部");
      expect(doc.tasks.map((t) => t.id)).toEqual([row.id]);
    },
  );

for (const mode of ["日历自动", "今天视图", "当天手选", "固定区间", "无日期"]) {
  test(
    "保存已发出后跨月，按实际依赖决定替换或保留原件 · " + mode,
    async ({ app }) => {
      const { page, files, call, directory } = app;
      const automatic = mode === "日历自动" || mode === "今天视图";
      const { tasks } = await call("create_tasks", {
        tasks: [
          { title: "月末", planned_date: oldDay },
          { title: "月初", planned_date: newDay },
          { title: "未排期" },
        ],
      });
      await inNovember(page);
      if (mode === "今天视图") await jump(page, "today");
      else if (mode === "固定区间") {
        await button(page, "筛选").click();
        for (const label of ["从", "至"])
          await page.getByLabel(label, { exact: true }).fill(oldDay);
      } else {
        await jump(page, "calendar");
        if (mode === "当天手选") await page.locator("#day-" + oldDay).click();
        if (mode === "无日期") await page.locator("#day-undated").click();
      }
      const id = tasks[mode === "无日期" ? 2 : 0].id;
      await expect(
        page.locator(".tasks[aria-busy=false] .task-content,.calendar-task"),
      ).toHaveId(new RegExp(id + "$"));
      await toData(page);
      await preview(page).click();
      await expect(save(page)).toBeEnabled();
      const name = "实物";
      files.save = join(directory, name + ".json");
      await writeFile(files.save, "必须保留的原件");
      const gate = app.holdNextRequest("file_export");
      try {
        await save(page).click();
        expect((await gate.received).automatic_day).toBe(automatic);
        await page.clock.setFixedTime(new Date("2026-11-30T16:00:05Z"));
      } finally {
        gate.release();
      }
      if (automatic) {
        await expect(gate.delivered).rejects.toThrow("export_scope_changed");
        await expect(page.getByRole("alert")).toContainText("重新预览");
        await expect(save(page)).toHaveCount(0);
        expect(await readFile(files.save, "utf8")).toBe("必须保留的原件");
        // The host observed the new day first. A rejected save must initiate
        // a fresh clock read before asking for another decision.
        await expect(card(page)).toContainText(newDay);
        expect(app.requests("desktop_clock").at(-1).at).toBe(
          "2026-11-30T16:00:05.000Z",
        );
        await preview(page).click();
        await expect(save(page)).toBeEnabled();
        expect(app.requests("preview_export")).toHaveLength(2);
        const doc = await written(app, name);
        expect(doc.tasks.map((t) => t.id)).toEqual([tasks[1].id]);
      } else {
        await gate.delivered;
        const doc = JSON.parse(await readFile(files.save, "utf8"));
        expect(doc.tasks.map((t) => t.id)).toEqual([id]);
      }
      expect(app.requests("file_export")).toHaveLength(automatic ? 2 : 1);
    },
  );
}
