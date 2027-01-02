import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as base, expect, jump, startHost } from "./fixture.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const scopePicker = (page) =>
  page.getByRole("combobox", { name: "范围", exact: true });
const sourceList = (page, source) =>
  page.locator('[data-nav="list/' + source.rows[0].list.id + '"]');
const today = "2026-11-30";
const yesterday = "2026-11-29";
const zone = "Asia/Hong_Kong";
const title = "同名安排";
const test = base.extend({
  source: async ({ app }, use) => {
    const peer = startHost(join(app.directory, "source"));
    try {
      // The same title deliberately matches both sides of every date boundary.
      // Each ID has distinct dependencies and a different completion history.
      const rows = [];
      for (const [i, dates, actions] of [
        [
          0,
          {
            planned_date: yesterday,
            due: { at: "2026-11-29T16:30:00Z", timezone: "UTC" },
          },
          [true, false],
        ],
        [
          1,
          {
            planned_date: today,
            due: { date: yesterday },
            priority: "important",
          },
          [true, false, true],
        ],
        [2, {}, []],
      ]) {
        const group = await peer.command("create_group", { name: "组" + i });
        const list = await peer.command("create_list", {
          name: "清单" + i,
          group_id: group.id,
        });
        const tag = await peer.command("create_tag", { name: "标签" + i });
        const { id } = await peer.command("save_task", {
          task: { title, ...dates, list_id: list.id, tag_ids: [tag.id] },
        });
        for (const completed of actions)
          await peer.command("set_task_completed", { id, completed });
        const path = join(app.directory, i + ".txt");
        const bytes = Buffer.from("附件内容" + i);
        await writeFile(path, bytes);
        const {
          attachments: [file],
        } = await peer.command("add_attachment", { id, path });
        rows.push({ id, list, tag, group, file, bytes });
      }
      const backup = { path: join(app.directory, "source.lcb") };
      await peer.command("backup", backup);
      await use({ rows, backup, call: peer.command });
    } finally {
      await peer.stop();
    }
  },
});

async function startCalendar(page, day, dimension = "planned") {
  await page.clock.setFixedTime(new Date("2026-11-30T15:59:00Z"));
  await page.reload();
  await expect(page.locator(".eyeline")).toHaveText("2026年11月30日");
  await jump(page, "calendar");
  if (dimension !== "planned")
    await page.getByLabel("日期维度", { exact: true }).selectOption(dimension);
  if (day !== today) await page.locator("#day-" + day).click();
  await expect(page.locator("#day-" + day)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
}

async function expectDay(page, day, row, dimension = "planned") {
  const panel = page.locator(".calendar .panel");
  await expect(page.locator("#day-" + day)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(panel.locator("h2")).toHaveText(
    day === "undated" ? "未指定日期" : "2026年11月" + day.slice(-2) + "日",
  );
  await expect(panel.locator(".section-heading .meta")).toHaveText(
    dimension === "planned" ? "计划日期" : "截止日期",
  );
  const task = panel.locator(".calendar-task");
  await expect(task).toHaveCount(1);
  await expect(task).toHaveAttribute(
    "id",
    `calendar-${dimension}-${day}-${row.id}`,
  );
  await expect(task).toContainText(title);
}

async function adoptWorkspace(app, source, mode) {
  const { page } = app;
  if (mode === "single-window") {
    app.files.open = source.backup.path;
    await jump(page, "data");
    await button(page, "选择备份…").click();
    const held = app.holdNextRequest("restore_backup");
    try {
      await button(page, "恢复到本机").click();
      await held.received;
      await jump(page, "calendar");
      await expect(page.locator("#day-" + yesterday)).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    } finally {
      held.release();
    }
    await held.delivered;
  } else {
    if (mode === "join") {
      for (const command of [app.call, source.call])
        await command("sync_auto", { enabled: false });
      const { invitation } = await source.call("sync_invite");
      const input = {
        invitation,
        expected_workspace_id: (await app.call("workspace_meta")).workspace_id,
      };
      expect((await app.call("sync_join", input)).status).toBe("pending");
      const { pending } = await source.call("sync_status");
      expect(pending.length).toBe(1);
      await source.call("sync_confirm", pending[0]);
      expect((await app.call("sync_join", input)).status).toBe("paired");
    } else await app.call("restore_backup", source.backup);
    await app.notify();
  }
  expect((await app.call("workspace_meta")).workspace_id).toBe(
    (await source.call("workspace_meta")).workspace_id,
  );
  // Wait for the adopted directory before leaving this view.
  await expect(sourceList(page, source)).toBeVisible();
}

async function statistics(app, index, row, query) {
  const { page } = app;
  const { workspace_id, writer_id, revision } =
    await app.call("workspace_meta");
  await jump(page, "stats");
  await expect(page.locator(".metric strong").first()).toHaveText("3");
  const read = app.observeReply("stats");
  await page.getByLabel("统计范围").selectOption("true");
  const result = await read;
  await expect(page.locator(".metric strong")).toHaveCount(4);
  const [open, completed, important, actions] = [
    [1, 0, 0, 1],
    [0, 1, 1, 2],
    [1, 0, 0, 0],
  ][index];
  // Keep going through the real save even if the counters leaked other IDs.
  expect.soft(result).toMatchObject({
    total: 1,
    open,
    completed,
    important,
    completion_actions: actions,
    timezone: query.timezone,
    by_tag: [{ id: row.tag.id, count: 1 }],
  });
  expect.soft(app.requests("stats").at(-1)).toEqual({
    ...query,
    expected_workspace_id: workspace_id,
    expected_writer_id: writer_id,
    expected_revision: revision,
  });
  expect
    .soft(await page.locator(".metric strong").allTextContents())
    .toEqual([1, open, completed, important].map(String));
  expect
    .soft(await page.locator(".panel.inline b").textContent())
    .toBe(String(actions));
}

// A separate completed restore can still have its own announcement.
const exportResult = (page) =>
  page
    .getByRole("group", { name: "导出 JSON", exact: true })
    .getByRole("status");

async function exportOne(app, row, query, automatic = false) {
  const { page, files, directory } = app;
  const { workspace_id, writer_id, revision } =
    await app.call("workspace_meta");
  await jump(page, "data");
  const scope = scopePicker(page);
  await scope.selectOption("filter");
  await expect(scope).toHaveValue("filter");
  await page.getByLabel("包含附件", { exact: true }).check();
  const preview = app.observeReply("preview_export");
  await button(page, "预览范围").click();
  const counts = await preview;
  const save = button(page, "保存 JSON…");
  await expect(save).toBeVisible();
  const summary = await save.locator("..").innerText();
  files.save = join(directory, "scoped.json");
  await save.click();
  await expect(exportResult(page)).toContainText("scoped.json");
  const doc = JSON.parse(await readFile(files.save, "utf8"));
  const options = {
    include_completed: true,
    include_deleted: false,
    include_attachments: true,
  };
  const scopeRequest = {
    scope: "filter",
    ...options,
    include_series: false,
    query,
  };
  expect.soft(counts).toEqual({
    member_count: 1,
    tasks: 1,
    files: 1,
    revision,
    attachments: 1,
    members: [
      expect.objectContaining({
        id: row.id,
        title,
        list_id: row.list.id,
        attachments: [row.file],
        excluded: [],
      }),
    ],
    ...(automatic ? { host_day: today } : {}),
  });
  expect.soft(summary).toContain("1 项任务 · 1 个附件文件");
  const owner = {
    expected_workspace_id: workspace_id,
    expected_writer_id: writer_id,
  };
  expect
    .soft(app.requests("preview_export"))
    .toEqual([{ ...scopeRequest, ...owner, automatic_day: automatic }]);
  expect.soft(app.requests("file_export")).toEqual([
    {
      ...scopeRequest,
      ...owner,
      automatic_day: automatic,
      ...(automatic ? { expected_host_day: today } : {}),
      expected_revision: counts.revision,
      path: files.save,
    },
  ]);
  expect.soft(doc.scope).toEqual(scopeRequest);
  expect(doc.options).toEqual({
    ...options,
    series_rules: false,
    views: false,
    conflicts: false,
  });
  expect(doc.tasks.map((task) => task.id)).toEqual([row.id]);
  expect(doc.tasks[0]).toMatchObject({
    list_id: row.list.id,
    tag_ids: [row.tag.id],
    attachments: [row.file],
  });
  expect(doc.lists).toMatchObject([
    { id: row.list.id, name: row.list.name, group_id: row.group.id },
  ]);
  for (const key of ["group", "tag"])
    expect(doc[key + "s"]).toMatchObject([
      { id: row[key].id, name: row[key].name },
    ]);
  expect(doc.files).toEqual({
    [row.file.sha256]: row.bytes.toString("base64"),
  });
}

const calendarQuery = (day, dimension = "planned") => ({
  view: "all",
  sort: "created",
  timezone: zone,
  today,
  dimension,
  ...(day === "undated" ? { undated: true } : { from: day, to: day }),
});
for (const [mode, day, index] of [
  ["single-window", yesterday, 0],
  ["selected", yesterday, 0],
  ["today", today, 1],
  ["undated", "undated", 2],
  ["prior-search", yesterday, 0],
  ["after-switch", yesterday, 0],
]) {
  test(`恢复工作区 · ${mode} · 日历、当前筛选统计及 JSON 按同一任务 ID`, async ({
    app,
    source,
  }) => {
    const { page } = app;
    const row = source.rows[index];
    await startCalendar(page, day);
    const search = page.getByLabel("搜索任务");
    if (mode === "prior-search") await search.fill("旧库");
    await adoptWorkspace(app, source, mode);
    await expectDay(page, day, row);
    await expect(search).toHaveValue("");
    const query = calendarQuery(day);
    if (mode === "after-switch") {
      query.text = title;
      await search.fill(title);
      await expectDay(page, day, row);
    }
    await statistics(app, index, row, query);
    await exportOne(app, row, query, mode === "today");
  });
}

for (const [mode, dimension, index] of [
  ["restore", "planned", 0],
  ["join", "due", 1],
]) {
  test(`${mode} · 切库后旧月查询迟到，按 ${dimension} 单日直接导出`, async ({
    app,
    source,
  }) => {
    const { page } = app;
    const old = app.holdNextReply(
      "search_tasks",
      (q) => q.dimension === dimension && q.from === "2026-11-01",
    );
    const row = source.rows[index];
    try {
      await startCalendar(page, yesterday, dimension);
      expect((await old.received).tasks).toEqual([]);
      await adoptWorkspace(app, source, mode);
      await expectDay(page, yesterday, row, dimension);
    } finally {
      old.release();
    }
    await old.delivered;
    await expectDay(page, yesterday, row, dimension);
    // An unchanged workspace must reuse the month read.
    const reads = app.requests("search_tasks").length;
    const meta = app.observeReply("workspace_meta");
    await app.notify();
    await meta;
    await expectDay(page, yesterday, row, dimension);
    expect(app.requests("search_tasks")).toHaveLength(reads);
    app.files.beforeSave = async () => {
      const unchanged = app.observeReply("workspace_meta");
      await app.notify();
      await unchanged;
    };
    await exportOne(app, row, calendarQuery(yesterday, dimension));
  });
}

test("已计划列表在切库后复用当前范围，选中任务核对完成前不能导出", async ({
  app,
  source,
}) => {
  const { page, files, directory } = app;
  await page.clock.setFixedTime(new Date("2026-11-30T15:59:00Z"));
  await page.reload();
  await jump(page, "planned");
  await adoptWorkspace(app, source, "restore");
  const [row] = source.rows;
  await expect(page.locator(".task-content")).toHaveAttribute(
    "id",
    "task-entry-" + row.id,
  );
  const query = { view: "planned", sort: "created", today, timezone: zone };
  await statistics(app, 0, row, query);
  await exportOne(app, row, query);
  await jump(page, "planned");
  await button(page, "选择").click();
  const held = app.holdNextReply("check_task_selection");
  const preview = button(page, "预览范围");
  try {
    await page.getByRole("checkbox", { name: "选择任务 " + title }).check();
    await held.received;
    await jump(page, "data");
    await scopePicker(page).selectOption("selected");
    await expect(preview).toBeDisabled();
    await expect(button(page, "保存 JSON…")).toHaveCount(0);
  } finally {
    held.release();
  }
  await held.delivered;
  await preview.click();
  files.save = join(directory, "selected.json");
  await button(page, "保存 JSON…").click();
  await expect(exportResult(page)).toContainText("selected.json");
  const doc = JSON.parse(await readFile(files.save, "utf8"));
  expect(doc.scope).toMatchObject({ scope: "selected", ids: [row.id] });
  expect(doc.tasks.map((t) => t.id)).toEqual([row.id]);
  expect(doc.files).toEqual({});
  expect(doc.tasks[0].attachments).toEqual([]);
});

test("预览回执迟到，数据页切库不能把未确定的当前筛选当作全部，重启后明确选择全部仍可导出", async ({
  app,
  source,
}) => {
  const { page, files, directory } = app;
  await startCalendar(page, yesterday);
  await jump(page, "data");
  const scope = scopePicker(page);
  await scope.selectOption("filter");
  const held = app.holdNextReply("preview_export");
  const preview = button(page, "预览范围");
  try {
    await preview.click();
    expect((await held.received).tasks).toBe(0);
    const switched = app.observeReply("workspace_meta");
    await adoptWorkspace(app, source, "restore");
    await switched;
  } finally {
    held.release();
  }
  await held.delivered;
  await expect(button(page, "保存 JSON…")).toHaveCount(0);
  await expect(scope).toBeEnabled();
  expect.soft(await preview.isDisabled()).toBe(true);
  await app.restart();
  await scope.selectOption("filter");
  expect.soft(await preview.isDisabled()).toBe(true);
  await expect(page.getByText("当前筛选没有匹配的任务")).toHaveCount(0);
  await jump(page, "stats");
  await expect(page.locator(".metric strong").first()).toHaveText("3");
  const before = app.requests("stats").length;
  await page.getByLabel("统计范围").selectOption("true");
  await expect(page.locator(".metrics")).toHaveCount(0);
  await jump(page, "data");
  expect.soft(app.requests("stats")).toHaveLength(before);
  expect(app.requests("preview_export")).toHaveLength(1);
  expect(app.requests("file_export")).toHaveLength(0);
  await scope.selectOption("all");
  await preview.click();
  files.save = join(directory, "everything.json");
  await button(page, "保存 JSON…").click();
  await expect(exportResult(page)).toContainText("everything.json");
  const doc = JSON.parse(await readFile(files.save, "utf8"));
  expect(doc.scope.scope).toBe("all");
  expect(doc.tasks.map((t) => t.id).sort()).toEqual(
    source.rows.map((t) => t.id).sort(),
  );
  expect(app.requests("file_export")).toHaveLength(1);
});

for (const exists of [false, true]) {
  test(`已发出的旧导出请求切库后不能${exists ? "覆盖" : "创建"}文件`, async ({
    app,
    source,
  }) => {
    const { page, files, directory } = app;
    await startCalendar(page, yesterday);
    await jump(page, "data");
    await scopePicker(page).selectOption("filter");
    const read = app.observeReply("preview_export");
    await button(page, "预览范围").click();
    const preview = await read;
    files.save = join(directory, "unchanged.json");
    if (exists) await writeFile(files.save, "保留原文");
    const held = app.holdNextRequest("file_export");
    try {
      await button(page, "保存 JSON…").click();
      expect((await held.received).expected_revision).toBe(preview.revision);
      await app.call("restore_backup", source.backup);
    } finally {
      held.release();
    }
    await expect(held.delivered).rejects.toThrow("workspace_changed");
    await expect(button(page, "保存 JSON…")).toHaveCount(0);
    expect(app.requests("file_export")).toHaveLength(1);
    if (exists) expect(await readFile(files.save, "utf8")).toBe("保留原文");
    else
      await expect(readFile(files.save)).rejects.toMatchObject({
        code: "ENOENT",
      });
  });
}

test("选保存路径时自动日期跨午夜，失效预览不得写文件，重新预览采用新日期", async ({
  app,
  source,
}) => {
  const { page, files, directory } = app;
  await app.call("restore_backup", source.backup);
  await startCalendar(page, today);
  await expectDay(page, today, source.rows[1]);
  await jump(page, "data");
  await scopePicker(page).selectOption("filter");
  const preview = button(page, "预览范围");
  await preview.click();
  files.save = join(directory, "midnight.json");
  files.beforeSave = async () => {
    await page.clock.setFixedTime(new Date("2026-11-30T16:01:00Z"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator(".eyeline")).toHaveText("2026年12月1日");
  };
  await button(page, "保存 JSON…").click();
  await expect(button(page, "保存 JSON…")).toHaveCount(0);
  await expect(page.locator(".export-panel").getByRole("alert")).toContainText(
    /日期或时区已变化|导出范围已变化/,
  );
  await expect(preview).toBeEnabled();
  expect.soft(app.requests("file_export")).toHaveLength(0);
  await expect
    .soft(readFile(files.save))
    .rejects.toMatchObject({ code: "ENOENT" });
  await preview.click();
  await button(page, "保存 JSON…").click();
  await expect(exportResult(page)).toContainText("midnight.json");
  const doc = JSON.parse(await readFile(files.save, "utf8"));
  expect(doc.scope.query).toMatchObject({
    today: "2026-12-01",
    from: "2026-12-01",
    to: "2026-12-01",
  });
  expect(doc.tasks).toEqual([]);
});

for (const late of ["success", "failure"]) {
  test(`切库通知前已勾选，旧选中核对迟到 · ${late} · 不得增删新库的选中项`, async ({
    app,
    source,
  }) => {
    // Begin with a legitimate selection in the old renderer. A search
    // against the new host with the old directory must itself be refused.
    const [row] = source.rows;
    await app.call("restore_backup", source.backup);
    const page = await app.openWindow();
    const original = await app.owner();
    await jump(page, "planned");
    await expect(page.locator(".task-content")).toHaveAttribute(
      "id",
      "task-entry-" + row.id,
    );
    await button(page, "选择").click();
    const box = page.getByRole("checkbox", { name: "选择任务 " + title });
    const success = late === "success";
    const held = (success ? app.holdNextReply : app.holdNextRequest)(
      "check_task_selection",
      () => true,
      page,
    );
    try {
      await box.check();
      await held.received;
      await app.restart(true, { keepOtherWindows: true });
      await app.call("restore_backup", source.backup);
      const current = await app.owner();
      expect(current.expected_workspace_id).toBe(
        original.expected_workspace_id,
      );
      expect(current.expected_writer_id).not.toBe(original.expected_writer_id);
      if (!success)
        await app.call("update_task", { id: row.id, notes: "更新后的备注" });
      const read = app.observeReply(
        "search_tasks",
        (q) => q.view === "planned",
        page,
      );
      await app.notify(page);
      await read;
      await expect(box).toBeEnabled();
      await expect(box).not.toBeChecked();
      if (!success) {
        const accepted = app.observeReply(
          "check_task_selection",
          () => true,
          page,
        );
        await box.check();
        await accepted;
        await expect(box).toBeEnabled();
        await expect(box).toBeChecked();
      }
      await jump(page, "data");
      await scopePicker(page).selectOption("selected");
    } finally {
      held.release();
    }
    if (success) await held.delivered;
    else await expect(held.delivered).rejects.toThrow("workspace_changed");
    await expect(
      page.getByText((success ? 0 : 1) + " 项已选任务"),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    const preview = button(page, "预览范围");
    if (success) {
      await expect(preview).toBeDisabled();
      expect(app.requests("preview_export", page)).toHaveLength(0);
    } else {
      await preview.click();
      app.files.save = join(app.directory, "new-selection.json");
      await button(page, "保存 JSON…").click();
      await expect(exportResult(page)).toContainText("new-selection.json");
      const doc = JSON.parse(await readFile(app.files.save, "utf8"));
      expect(doc.tasks).toMatchObject([{ id: row.id, notes: "更新后的备注" }]);
    }
  });
}

test("切库后在统计与导出提示失效的标签条件，明确移除后保留有效标签", async ({
  app,
  source,
}) => {
  const { page } = app;
  await startCalendar(page, yesterday);
  await adoptWorkspace(app, source, "restore");
  const [row, other] = source.rows;
  await expectDay(page, yesterday, row);
  await button(page, "筛选").click();
  await button(page, "标签筛选").click();
  for (const item of [row, other])
    await page
      .getByRole("checkbox", { name: item.tag.name, exact: true })
      .check();
  await button(page, "标签筛选").click();
  await jump(page, "data");
  await scopePicker(page).selectOption("filter");
  await expect(button(page, "预览范围")).toBeEnabled();
  await app.call("delete_tag", { id: other.tag.id });
  await app.notify();
  await expect(page.getByText(/筛选中的标签已不可用/)).toBeVisible();
  await expect(button(page, "预览范围")).toBeDisabled();
  await jump(page, "stats");
  await expect(page.locator(".metric strong").first()).toHaveText("3");
  await page.getByLabel("统计范围").selectOption("true");
  const unchanged = app.observeReply("workspace_meta");
  await app.notify();
  await unchanged;
  expect(app.requests("stats")).toHaveLength(1);
  await expect(page.locator(".metrics")).toHaveCount(0);
  await expect(page.getByText(/筛选中的标签已不可用/)).toBeVisible();
  await jump(page, "calendar");
  await button(page, "移除失效条件").click();
  await expectDay(page, yesterday, row);
  const query = { ...calendarQuery(yesterday), tag_ids: [row.tag.id] };
  await statistics(app, 0, row, query);
  await exportOne(app, row, query);
});

test("切库后的截止时刻随已确认时区归日，换区回执前不预览，纯日期保持原日", async ({
  app,
  source,
}) => {
  const { page } = app;
  await startCalendar(page, yesterday, "due");
  await adoptWorkspace(app, source, "restore");
  const [timed, dated] = source.rows;
  await expectDay(page, yesterday, dated, "due");
  const clock = app.holdNextReply("desktop_clock", (q) => q.timezone === "UTC");
  const preview = button(page, "预览范围");
  try {
    await jump(page, "settings");
    await button(page, "显示时区").click();
    await page.getByRole("textbox", { name: "搜索选项" }).fill("UTC");
    await page.getByRole("radio", { name: "UTC", exact: true }).click();
    await clock.received;
    await jump(page, "data");
    await scopePicker(page).selectOption("filter");
    await expect(preview).toBeDisabled();
    await expect(button(page, "保存 JSON…")).toHaveCount(0);
    expect(app.requests("preview_export")).toHaveLength(0);
  } finally {
    clock.release();
  }
  await clock.delivered;
  await preview.click();
  app.files.save = join(app.directory, "utc.json");
  await button(page, "保存 JSON…").click();
  await expect(exportResult(page)).toContainText("utc.json");
  const doc = JSON.parse(await readFile(app.files.save, "utf8"));
  expect(doc.tasks.map((t) => t.id).sort()).toEqual(
    [timed.id, dated.id].sort(),
  );
  expect(doc.scope.query).toEqual({
    ...calendarQuery(yesterday, "due"),
    timezone: "UTC",
  });
  await jump(page, "calendar");
  await expect(page.locator(".calendar-task")).toHaveCount(2);
  await expect(
    page.locator("#calendar-due-" + yesterday + "-" + timed.id),
  ).toHaveText(title + " · 16:30");
  await expect(
    page.locator("#calendar-due-" + yesterday + "-" + dated.id),
  ).toHaveText(title);
});

test("统计页切库后不接受旧查询，也不将旧版未绑定的全部范围当作当前筛选", async ({
  app,
  source,
}) => {
  const { page } = app;
  await startCalendar(page, yesterday);
  // The old host really completed this read. Its reply is delivered only
  // after the new directory has invalidated the remembered filter.
  await jump(page, "planned");
  await jump(page, "stats");
  await expect(page.locator(".metric strong").first()).toHaveText("0");
  const old = app.holdNextReply("stats");
  try {
    await page.getByLabel("统计范围").selectOption("true");
    expect((await old.received).total).toBe(0);
    await adoptWorkspace(app, source, "restore");
  } finally {
    old.release();
  }
  await old.delivered;
  expect.soft(app.requests("stats")).toHaveLength(2);
  expect.soft(await page.locator(".metrics").count()).toBe(0);
  await jump(page, "data");
  await page.evaluate(() =>
    localStorage.setItem("listcove.scope", JSON.stringify({ view: "all" })),
  );
  await app.restart();
  await scopePicker(page).selectOption("filter");
  expect.soft(await button(page, "预览范围").isDisabled()).toBe(true);
  await expect(button(page, "保存 JSON…")).toHaveCount(0);
  await jump(page, "calendar");
  await expectDay(page, yesterday, source.rows[0]);
  await exportOne(app, source.rows[0], calendarQuery(yesterday));
});

test("旧日历的统计请求送达前切库，新目录回执迟到时也不能将新任务计入旧范围", async ({
  app,
  source,
}) => {
  const { page } = app;
  await startCalendar(page, today, "due");
  await page.getByLabel("搜索任务").fill(title);
  await jump(page, "stats");
  await expect(page.locator(".metric strong").first()).toHaveText("0");
  const pending = app.holdNextRequest("stats", (q) => q.dimension === "due");
  await page.getByLabel("统计范围").selectOption("true");
  expect(await pending.received).toMatchObject({
    from: today,
    to: today,
    text: title,
  });
  await app.call("restore_backup", source.backup);
  const directory = app.holdNextReply("workspace_meta");
  try {
    await app.notify();
    expect((await directory.received).workspace_id).toBe(
      (await source.call("workspace_meta")).workspace_id,
    );
    await expect(sourceList(page, source)).toHaveCount(0);
    pending.release();
    await expect(pending.delivered).rejects.toThrow("workspace_changed");
    await expect(page.locator(".metrics")).toHaveCount(0);
  } finally {
    pending.release();
    directory.release();
  }
  await directory.delivered;
  await expect(sourceList(page, source)).toBeVisible();
  await expect(page.getByText(/请先在任务列表或日历中确认/)).toBeVisible();
  expect(app.requests("stats")).toHaveLength(2);
  await jump(page, "data");
  await scopePicker(page).selectOption("filter");
  await expect(button(page, "预览范围")).toBeDisabled();
  await jump(page, "calendar");
  const [row] = source.rows;
  await expectDay(page, today, row, "due");
  const query = calendarQuery(today, "due");
  await statistics(app, 0, row, query);
  await exportOne(app, row, query, true);
});

for (const issued of [false, true])
  test(
    issued
      ? "取得许可后同快照换写入者仍须拒绝真正的写出请求"
      : "另一个目录恢复相同快照，工作区和修订相同也须拒绝原写入者的统计、预览和保存",
    async ({ app, source }) => {
      const { page, files, directory } = app;
      await app.call("restore_backup", source.backup);
      const first = await app.call("workspace_meta");
      // Keep a second window on its old renderer while the fixture replaces
      // the writer. Restoring over a live workspace is deliberately forbidden.
      await expect(app.call("restore_backup", source.backup)).rejects.toThrow(
        "restore_requires_fresh_workspace",
      );
      const old = await app.openWindow();
      await jump(old, "planned");
      await jump(old, "stats");
      await expect(old.locator(".metric strong").first()).toHaveText("3");
      await old.getByLabel("统计范围").selectOption("true");
      await expect(old.locator(".metric strong").first()).toHaveText("1");
      await jump(old, "data");
      await scopePicker(old).selectOption("filter");
      await button(old, "预览范围").click();
      const save = button(old, "保存 JSON…");
      await expect(save).toBeVisible();
      files.save = join(directory, "protected.json");
      await writeFile(files.save, "保留原文");
      // An obsolete writer must be rejected on both sides of admission.
      // Freeze the actual write only when its permit was already granted.
      const held = app.holdNextRequest(
        issued ? "file_export" : "reserve_action",
        () => true,
        old,
      );
      try {
        if (issued) {
          await save.click();
          expect(await held.received).toMatchObject({
            expected_writer_id: first.writer_id,
            expected_revision: first.revision,
            path: files.save,
          });
        }
        await app.restart(true, { keepOtherWindows: true });
        await app.call("restore_backup", source.backup);
        const next = await app.call("workspace_meta");
        expect(next.workspace_id).toBe(first.workspace_id);
        expect(next.revision).toBe(first.revision);
        expect(next.writer_id).not.toBe(first.writer_id);
        for (const op of ["stats", "preview_export"]) {
          await expect(
            app.call(op, app.requests(op, old).at(-1)),
          ).rejects.toThrow("workspace_changed");
        }
        if (!issued) {
          await save.click();
          expect(await held.received).toMatchObject({
            action: "file_export",
            id: files.save,
            expected_writer_id: first.writer_id,
            expected_workspace_id: first.workspace_id,
          });
        }
      } finally {
        held.release();
      }
      await expect(held.delivered).rejects.toThrow("workspace_changed");
      await expect(save).toHaveCount(0);
      await expect(button(old, "预览范围")).toBeDisabled();
      expect(await readFile(files.save, "utf8")).toBe("保留原文");
      expect(
        app
          .requests("reserve_action", old)
          .filter((x) => x.action === "file_export"),
      ).toHaveLength(1);
      expect(app.requests("file_export", old)).toHaveLength(Number(issued));
      await page.reload();
      await jump(page, "planned");
      await expect(page.locator(".task-content")).toHaveAttribute(
        "id",
        "task-entry-" + source.rows[0].id,
      );
      await jump(page, "data");
      await scopePicker(page).selectOption("filter");
      await button(page, "预览范围").click();
      await button(page, "保存 JSON…").click();
      await expect(exportResult(page)).toContainText("protected.json");
      const doc = JSON.parse(await readFile(files.save, "utf8"));
      expect(doc.tasks.map((t) => t.id)).toEqual([source.rows[0].id]);
      expect(app.requests("file_export")).toHaveLength(1);
    },
  );

for (const fast of [false, true])
  for (const mode of ["calendar", "today", "pinned"]) {
    test(`选路径时已跨月${fast ? "且时钟先到" : "但时钟回执迟到"} · ${mode} · 自动日期须重新预览，手选日期可用`, async ({
      app,
    }) => {
      const { page, files, directory } = app;
      const tomorrow = "2026-12-01";
      const { tasks } = await app.call("create_tasks", {
        tasks: [
          { title, planned_date: today },
          { title, planned_date: tomorrow },
          { title },
        ],
      });
      await startCalendar(page, today);
      if (mode === "today") await jump(page, "today");
      else if (mode === "pinned") await page.locator("#day-" + today).click();
      await jump(page, "data");
      await scopePicker(page).selectOption("filter");
      const preview = button(page, "预览范围"),
        save = button(page, "保存 JSON…");
      const before = app.observeReply("preview_export");
      await preview.click();
      let receipt = await before;
      expect(receipt.tasks).toBe(1);
      files.save = join(directory, "month.json");
      await writeFile(files.save, "保留原文");
      const afterMidnight = "2026-11-30T16:01:00.000Z";
      const clock = app.holdNextReply(
        "desktop_clock",
        (q) => q.at === afterMidnight,
      );
      files.beforeSave = async () => {
        await page.clock.setFixedTime(new Date(afterMidnight));
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await clock.received;
        if (fast) {
          clock.release();
          await clock.delivered;
          await expect(page.locator(".eyeline")).toHaveText("2026年12月1日");
        }
      };
      const pinned = mode === "pinned";
      try {
        await save.click();
        expect((await clock.received).day).toBe(tomorrow);
        await expect(scopePicker(page)).toBeEnabled();
        if (pinned) {
          expect(app.requests("file_export")).toHaveLength(1);
          const doc = JSON.parse(await readFile(files.save, "utf8"));
          expect(doc.tasks.map((t) => t.id)).toEqual([tasks[0].id]);
        } else {
          expect(app.requests("file_export")).toHaveLength(0);
          expect(await readFile(files.save, "utf8")).toBe("保留原文");
          await expect(save).toHaveCount(0);
        }
      } finally {
        clock.release();
      }
      await clock.delivered;
      await expect(page.locator(".eyeline")).toHaveText("2026年12月1日");
      if (!pinned) {
        const next = app.observeReply("preview_export");
        await preview.click();
        receipt = await next;
        expect(receipt.tasks).toBe(1);
        await save.click();
      }
      await expect(exportResult(page)).toContainText("month.json");
      expect(app.requests("file_export")).toHaveLength(1);
      expect(app.requests("file_export")[0].query).toEqual(
        app.requests("preview_export").at(-1).query,
      );
      expect(app.requests("file_export")[0].expected_revision).toBe(
        receipt.revision,
      );
      const doc = JSON.parse(await readFile(files.save, "utf8"));
      expect(doc.tasks.map((t) => t.id)).toEqual([tasks[pinned ? 0 : 1].id]);
      const day = pinned ? today : tomorrow;
      expect(doc.scope.query).toMatchObject(
        mode === "today"
          ? { view: "today", today: day }
          : { from: day, to: day },
      );
    });
  }

test("进入统计后跨月，刷新时钟尚未返回时不能再查昨天的自动日期", async ({
  app,
}) => {
  const { page } = app;
  const tomorrow = "2026-12-01";
  await app.call("create_tasks", {
    tasks: [today, tomorrow, tomorrow].map((date) => ({
      title,
      due: { date },
    })),
  });
  await startCalendar(page, today, "due");
  await jump(page, "stats");
  await expect(page.locator(".metric strong").first()).toHaveText("3");
  const at = "2026-11-30T16:01:00.000Z";
  const clock = app.holdNextReply("desktop_clock", (q) => q.at === at);
  const next = app.observeReply("stats", (q) => q.from === tomorrow);
  try {
    await page.clock.setFixedTime(new Date(at));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    expect((await clock.received).day).toBe(tomorrow);
    await page.getByLabel("统计范围").selectOption("true");
    const same = app.observeReply("workspace_meta");
    await app.notify();
    await same;
    expect(
      await page.locator(".metric strong").first().allTextContents(),
    ).not.toEqual(["1"]);
  } finally {
    clock.release();
  }
  await clock.delivered;
  expect(await next).toMatchObject({ total: 2, open: 2 });
  await expect(page.locator(".metric strong").first()).toHaveText("2");
  expect(app.requests("stats").map((q) => q.from)).toEqual([
    undefined,
    tomorrow,
  ]);
});

for (const phase of ["request", "reply"]) {
  test(`筛选标签删除时统计${phase === "request" ? "请求" : "回执"}在途，重启后仍须明确移除失效条件`, async ({
    app,
    source,
  }) => {
    const { page } = app;
    await startCalendar(page, today);
    await adoptWorkspace(app, source, "restore");
    await jump(page, "all");
    const [live, gone] = source.rows;
    await button(page, "筛选").click();
    await button(page, "标签筛选").click();
    for (const { tag } of [live, gone])
      await page.getByRole("checkbox", { name: tag.name, exact: true }).check();
    await button(page, "标签筛选").click();
    await expect(page.locator(".task-content")).toHaveCount(2);
    await jump(page, "stats");
    await expect(page.locator(".metric strong").first()).toHaveText("3");
    const request = phase === "request";
    const prior = (request ? app.holdNextRequest : app.holdNextReply)(
      "stats",
      (q) => q.tag_ids?.length === 2,
    );
    const alert = page.getByText(/筛选中的标签已不可用/);
    try {
      await page.getByLabel("统计范围").selectOption("true");
      const received = await prior.received;
      if (!request) expect(received.total).toBe(2);
      await app.call("delete_tag", { id: gone.tag.id });
      if (!request) {
        await app.notify();
        await expect(alert).toBeVisible();
      }
    } finally {
      prior.release();
    }
    if (request) await expect(prior.delivered).rejects.toThrow("stale_version");
    else await prior.delivered;
    // A rejected request must prompt its own directory refresh, even if
    // the ordinary workspace notification has not arrived.
    await expect(alert).toBeVisible();
    await expect(page.locator(".metrics")).toHaveCount(0);
    expect(app.requests("stats")).toHaveLength(2);
    await jump(page, "data");
    await app.restart();
    await scopePicker(page).selectOption("filter");
    await expect(alert).toBeVisible();
    await expect(button(page, "预览范围")).toBeDisabled();
    expect(app.requests("preview_export")).toHaveLength(0);
    await jump(page, "all");
    await button(page, "移除失效条件").click();
    await expect(page.locator(".task-content")).toHaveAttribute(
      "id",
      "task-entry-" + live.id,
    );
    await exportOne(app, live, {
      view: "all",
      sort: "created",
      today,
      timezone: zone,
      tag_ids: [live.tag.id],
    });
  });
}

test("月末自动日期与下月边界无交集，重启后换区，统计与直接导出按新日期重建", async ({
  app,
}) => {
  const { page, files, directory } = app;
  const tomorrow = "2026-12-01";
  const { tasks } = await app.call("create_tasks", {
    tasks: [
      { title, due: { date: today } },
      { title, due: { at: "2026-11-30T16:31:00Z", timezone: "UTC" } },
      { title },
    ],
  });
  await startCalendar(page, today, "due");
  await button(page, "筛选").click();
  await page.locator(".filter-options input[type=date]").first().fill(tomorrow);
  await expect(page.getByText("当天没有符合条件的任务")).toBeVisible();
  await jump(page, "data");
  await app.restart();
  await scopePicker(page).selectOption("filter");
  const empty = page.getByText("当前筛选没有匹配的任务");
  await expect(empty).toBeVisible();
  await expect(button(page, "预览范围")).toBeDisabled();
  await jump(page, "stats");
  await expect(page.locator(".metric strong").first()).toHaveText("3");
  await page.getByLabel("统计范围").selectOption("true");
  await expect(empty).toBeVisible();
  await expect(page.locator(".metrics")).toHaveCount(0);
  expect(app.requests("stats")).toHaveLength(1);
  expect(app.requests("preview_export")).toHaveLength(0);
  expect(app.requests("file_export")).toHaveLength(0);
  await jump(page, "settings");
  await button(page, "显示时区").click();
  await page.getByRole("radio", { name: "东京", exact: true }).click();
  await expect(page.locator(".eyeline")).toHaveText("2026年12月1日");
  await jump(page, "stats");
  await expect(page.locator(".metric strong").first()).toHaveText("3");
  const now = app.observeReply("stats", (q) => q.today === tomorrow);
  await page.getByLabel("统计范围").selectOption("true");
  expect(await now).toMatchObject({ total: 1, timezone: "Asia/Tokyo" });
  await expect(page.locator(".metric strong").first()).toHaveText("1");
  await jump(page, "data");
  await scopePicker(page).selectOption("filter");
  const preview = app.observeReply("preview_export");
  await button(page, "预览范围").click();
  const counts = await preview;
  expect(counts.tasks).toBe(1);
  files.save = join(directory, "tokyo.json");
  await button(page, "保存 JSON…").click();
  await expect(exportResult(page)).toContainText("tokyo.json");
  const doc = JSON.parse(await readFile(files.save, "utf8"));
  expect(doc.scope.query).toMatchObject({
    dimension: "due",
    timezone: "Asia/Tokyo",
    from: tomorrow,
    to: tomorrow,
  });
  expect(doc.tasks.map((t) => t.id)).toEqual([tasks[1].id]);
  expect(app.requests("file_export")).toHaveLength(1);
  expect(app.requests("file_export")[0].expected_revision).toBe(
    counts.revision,
  );
});

for (const mode of ["手选截止日期", "无日期", "列表日期区间"]) {
  test("固定筛选收到新日时钟后才点保存 · " + mode, async ({ app }) => {
    const { page, files, directory } = app;
    const undated = mode === "无日期";
    const list = mode === "列表日期区间";
    const { tasks } = await app.call("create_tasks", {
      tasks: [
        {
          title,
          planned_date: today,
          due: { at: "2026-11-30T15:59:59Z", timezone: "UTC" },
        },
        {
          title,
          planned_date: "2026-12-01",
          due: { at: "2026-11-30T16:00:00Z", timezone: "UTC" },
        },
        { title },
      ],
    });
    await startCalendar(
      page,
      undated ? "undated" : today,
      list ? "planned" : "due",
    );
    if (list) {
      await jump(page, "all");
      await button(page, "筛选").click();
      await page.getByLabel("从", { exact: true }).fill(today);
      await page.getByLabel("至", { exact: true }).fill(today);
    } else if (!undated)
      await button(page, "今天").and(page.locator("main button")).click();
    const id = tasks[undated ? 2 : 0].id;
    await expect(
      page.locator(
        list ? ".tasks[aria-busy=false] .task-content" : ".calendar-task",
      ),
    ).toHaveAttribute("id", new RegExp(id + "$"));
    await jump(page, "data");
    await scopePicker(page).selectOption("filter");
    const save = button(page, "保存 JSON…");
    const before = app.requests("desktop_clock").length;
    const first = app.observeReply("preview_export");
    await button(page, "预览范围").click();
    expect((await first).tasks).toBe(1);
    await expect(save).toBeEnabled();
    await page.clock.setFixedTime(new Date("2026-11-30T16:01:00Z"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator(".eyeline")).toHaveText("2026年12月1日");
    expect(await save.count()).toBe(1);
    files.save = join(directory, "stable.json");
    await save.click();
    await expect(exportResult(page)).toContainText("stable.json");
    expect(app.requests("desktop_clock").length - before).toBe(1);
    expect(app.requests("preview_export")).toHaveLength(1);
    expect(app.requests("file_export")).toHaveLength(1);
    const doc = JSON.parse(await readFile(files.save, "utf8"));
    expect(doc.tasks.map((t) => t.id)).toEqual([id]);
    expect(doc.scope.query).toEqual(app.requests("preview_export")[0].query);
    await jump(page, "stats");
    await expect(page.locator(".metric strong").first()).toHaveText("3");
    await page.getByLabel("统计范围").selectOption("true");
    await expect(page.locator(".metric strong").first()).toHaveText("1");
    expect(app.requests("stats").at(-1)).toMatchObject(doc.scope.query);
  });
}

test.describe("固定日期仍绑定时区", () => {
  test.use({ timezoneId: "" });
  test("选路径期间系统换区，未等到通知也不覆盖文件，新预览按新时区写一次", async ({
    app,
  }) => {
    const { page, files, directory } = app;
    const session = await page.context().newCDPSession(page);
    const change = (timezoneId) =>
      session.send("Emulation.setTimezoneOverride", { timezoneId });
    await change("Asia/Hong_Kong");
    const { tasks } = await app.call("create_tasks", {
      tasks: [
        { title, due: { at: "2026-11-29T16:30:00Z", timezone: "UTC" } },
        { title, due: { at: "2026-11-30T16:30:00Z", timezone: "UTC" } },
      ],
    });
    await startCalendar(page, today, "due");
    await page.locator("#day-" + today).click();
    await expect(page.locator(".calendar-task")).toHaveAttribute(
      "id",
      "calendar-due-" + today + "-" + tasks[0].id,
    );
    await jump(page, "data");
    await scopePicker(page).selectOption("filter");
    const preview = button(page, "预览范围");
    const save = button(page, "保存 JSON…");
    await preview.click();
    files.save = join(directory, "protected.json");
    await writeFile(files.save, "保留原文");
    files.beforeSave = () => change("UTC");
    await save.click();
    await expect(page.getByRole("alert")).toContainText("时区已变化");
    await expect(save).toHaveCount(0);
    expect(app.requests("file_export")).toHaveLength(0);
    expect(await readFile(files.save, "utf8")).toBe("保留原文");
    await preview.click();
    await save.click();
    await expect(exportResult(page)).toContainText("protected.json");
    expect(app.requests("file_export")).toHaveLength(1);
    const doc = JSON.parse(await readFile(files.save, "utf8"));
    expect(doc.scope.query).toMatchObject({
      from: today,
      to: today,
      timezone: "UTC",
    });
    expect(doc.tasks.map((t) => t.id)).toEqual([tasks[1].id]);
  });
});
