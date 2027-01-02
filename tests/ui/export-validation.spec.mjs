import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { test, expect, jump } from "./fixture.mjs";

const button = (area, name) => area.getByRole("button", { name, exact: true });
const combo = (page, name) => page.getByRole("combobox", { name, exact: true });
const save = (page) => button(page, "保存 JSON…");
const preview = (page) => button(page, "预览范围");

// Distort one reply only, after the real desktop host has resolved the scope.
// The subsequent preview and file write pass through unchanged.
async function corrupt(page, fault) {
  await page.evaluate((fault) => {
    const transport = window.listcoveTestTransport;
    window.listcoveTestTransport = async (cmd, args) => {
      const reply = await transport(cmd, args);
      if (cmd !== "dispatch" || args.op !== "preview_export") return reply;
      window.listcoveTestTransport = transport;
      const report = reply.result;
      const [first, second] = report.members;
      switch (fault) {
        case "重复成员":
          report.members[1] = first;
          break;
        case "纳入数量错误":
          report.tasks++;
          break;
        case "未提供排除依据":
          delete first.excluded;
          break;
        case "遗漏被排除项":
          report.members.pop();
          break;
        case "漏报回收站":
          first.excluded = ["completed"];
          break;
        case "缺失标题":
          delete first.title;
          break;
        case "不匹配的修订":
          report.revision = "0".repeat(64);
          break;
        case "截短修订":
          report.revision = report.revision.slice(0, -1);
          break;
        case "缺失修订":
          delete report.revision;
          break;
        case "缺失版本":
          delete first.version;
          break;
        case "缺失内容依据":
          delete first.content_digest;
          break;
        case "无规则却宣称包含":
          first.series_rule = true;
          break;
        case "无效标签":
          first.tag_ids = ["missing"];
          break;
        case "归属矛盾":
          first.unassigned = true;
          break;
        case "清单不符":
          first.list_id = "inbox";
          break;
        case "选中对象被替换":
          first.id = "unknown";
          break;
        case "缺失自动日期":
          delete report.host_day;
          break;
        case "缺失当地截止分钟":
          delete first.due_minute;
          break;
        case "文件数量错误":
          report.files++;
          break;
        case "引用数量错误":
          report.attachments--;
          break;
        case "摘要缺失":
          delete first.attachments[0].sha256;
          break;
        case "同摘要不同大小":
          second.attachments[0].size++;
          break;
        case "重复附件关联":
          first.attachments[1].id = first.attachments[0].id;
          break;
        default:
          if (fault.member) Object.assign(first, fault.member);
          else if (fault.file)
            Object.assign(
              report.members.find((m) => m.attachments.length).attachments[0],
              fault.file,
            );
          else if (fault.total) {
            // Exercise the renderer's boundary without putting 80 MiB of
            // duplicate test payloads through the bridge on every CI run.
            const file = first.attachments[0];
            const limit = 16 * 1024 * 1024;
            first.attachments = Array.from({ length: 6 }, (_, i) => ({
              ...file,
              id: "ref-" + i,
              sha256: String(i).repeat(64),
              size: i < 5 ? limit : fault.extra,
            }));
            second.attachments = [{ ...first.attachments[0], id: "shared" }];
            report.files = 6;
            report.attachments = 7;
          } else throw Error(String(fault));
      }
      return reply;
    };
  }, fault);
}

async function reject(app, ...faults) {
  const { page } = app;
  const panel = page.locator(".export-panel");
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const fault of faults) {
    await test.step(fault.label ?? fault, async () => {
      await corrupt(page, fault);
      const reply = app.observeReply("preview_export");
      await preview(page).click();
      await reply;
      expect(errors).toEqual([]);
      await expect(preview(page)).toBeEnabled();
      expect(await save(page).count()).toBe(0);
      await expect(panel.getByRole("alert")).toContainText("重新预览");
      await expect(panel.locator(".member-review")).toHaveCount(0);
    });
  }
  expect(app.requests("file_export")).toHaveLength(0);
}

async function write(app) {
  const { page, directory, files } = app;
  await preview(page).click();
  await expect(save(page)).toBeEnabled();
  await expect(page.locator(".export-panel").getByRole("alert")).toHaveCount(0);
  files.save = join(directory, "scope.json");
  const issued = app.observeReply("file_export");
  await save(page).click();
  await issued;
  expect(app.requests("file_export")).toHaveLength(1);
  return JSON.parse(await readFile(files.save, "utf8"));
}

async function choose(app, tasks) {
  const { page } = app;
  await button(page, "选择").click();
  for (const { id } of tasks) {
    const checked = app.observeReply("check_task_selection");
    await page
      .locator("#task-entry-" + id)
      .locator("..")
      .getByRole("checkbox", { name: /选择任务/ })
      .check();
    await checked;
  }
  await button(page, "完成选择").click();
}

for (const fault of ["重复成员", "纳入数量错误", "未提供排除依据"]) {
  test("全部导出不沿用上次预览 · " + fault, async ({ app }) => {
    const { page, call } = app;
    const { tasks } = await call("create_tasks", {
      tasks: [{ title: "甲" }, { title: "乙" }],
    });
    await page.reload();
    await jump(page, "data");
    await preview(page).click();
    await expect(save(page)).toBeEnabled();
    await reject(app, fault);
    const doc = await write(app);
    await expect(page.locator(".review-changes")).toHaveCount(0);
    expect(doc.tasks.map((t) => t.id).sort()).toEqual(
      tasks.map((t) => t.id).sort(),
    );
    expect(app.requests("preview_export")).toHaveLength(3);
  });
}

test("预览的任务身份、归属和比较依据须完整，缺失修订不追加目录查询", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "原项目" } });
  await page.reload();
  await jump(page, "data");
  const start = app.requests("workspace_meta").length;
  await reject(
    app,
    "缺失修订",
    "截短修订",
    "缺失版本",
    "缺失标题",
    "归属矛盾",
    "无效标签",
    "缺失内容依据",
    "无规则却宣称包含",
  );
  expect(app.requests("workspace_meta")).toHaveLength(start);
  expect((await write(app)).tasks.map((t) => t.id)).toEqual([id]);
});

test("双重排除也属于核对成员，零项写出仍合法", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "归档" } });
  await call("set_task_completed", { id, completed: true });
  await call("delete_task", { id });
  await page.reload();
  await jump(page, "data");
  await page.getByLabel("包含已完成任务").uncheck();
  await reject(app, "遗漏被排除项", "漏报回收站");
  const doc = await write(app);
  await expect(page.locator(".export-count")).toContainText(
    "将导出 0 项任务 · 排除 1 项",
  );
  await expect(page.locator("[data-member]")).toContainText("回收站 · 已完成");
  expect(doc.tasks).toEqual([]);
});

for (const scope of ["list", "group", "selected"]) {
  test("成员不在用户指定范围内 · " + scope, async ({ app }) => {
    const { page, call } = app;
    const group = await call("create_group", { name: "项目" });
    const list = await call("create_list", {
      name: "任务",
      group_id: group.id,
    });
    const task = await call("save_task", {
      task: { title: "核对", list_id: list.id },
    });
    await page.reload();
    if (scope === "selected") await choose(app, [task]);
    await jump(page, "data");
    await combo(page, "范围").selectOption(scope);
    if (scope === "group") await combo(page, "选择分组").selectOption(group.id);
    if (scope === "list") await combo(page, "选择清单").selectOption(list.id);
    await reject(
      app,
      "不匹配的修订",
      scope === "selected" ? "选中对象被替换" : "清单不符",
    );
    expect((await write(app)).tasks).toMatchObject([
      { id: task.id, list_id: list.id },
    ]);
  });
}

test("今天的筛选预览需要日期与截止投影，闰秒原值仍可导出", async ({ app }) => {
  const { page, call } = app;
  const due = { at: "2016-12-31t23:59:60.123456789z", timezone: "UTC" };
  const { id } = await call("save_task", { task: { title: "逾期", due } });
  await page.reload();
  await jump(page, "today");
  await expect(page.locator("#task-entry-" + id)).toBeVisible();
  await jump(page, "data");
  await combo(page, "范围").selectOption("filter");
  await reject(app, "缺失自动日期", "缺失当地截止分钟");
  expect((await write(app)).tasks).toMatchObject([{ id, due }]);
});

test("标题值域 · 按 UTF-8 字节核对标题，边界处的多字节字符不截断", async ({
  app,
}) => {
  const { page, call } = app;
  const title = "🌿".repeat(512);
  const { id } = await call("save_task", { task: { title } });
  await page.reload();
  await jump(page, "data");
  await reject(app, { label: "多一字节", member: { title: title + "a" } });
  expect((await write(app)).tasks).toMatchObject([{ id, title }]);
});

test("日程值域 · 排除前核验计划、纯日期截止和完成时刻，世纪闰日可重试", async ({
  app,
}) => {
  const { page, call } = app;
  const task = {
    title: "世纪",
    planned_date: "2000-02-29",
    due: { date: "2028-02-29" },
  };
  const { id } = await call("save_task", { task });
  await call("set_task_completed", { id, completed: true });
  await page.reload();
  await jump(page, "data");
  await page.getByLabel("包含已完成任务").uncheck();
  await reject(
    app,
    { label: "平年", member: { planned_date: "2027-02-29" } },
    { label: "世纪平年", member: { planned_date: "1900-02-29" } },
    { label: "不存在的月份", member: { planned_date: "2027-13-01" } },
    { label: "不存在的日", member: { due: { date: "2027-04-31" } } },
    {
      label: "纯日期夹带时间",
      member: { due: { date: "2027-01-22", time: "99:99" } },
    },
    { label: "零号", member: { due: { date: "2027-03-00" } } },
    { label: "完成月份", member: { completed_at: "2027-00-01T01:02:03Z" } },
    { label: "完成时间", member: { completed_at: "2027-01-01T24:00:00Z" } },
  );
  await page.getByLabel("包含已完成任务").check();
  expect((await write(app)).tasks).toMatchObject([{ id, ...task }]);
});

test("日程值域 · 截止时刻和当地投影需有效，极端偏移与小数精度原样导出", async ({
  app,
}) => {
  const { page, call } = app;
  const due = { at: "2000-02-29 23:59:60.9999999991−23:59", timezone: "UTC" };
  const { id } = await call("save_task", { task: { title: "时刻", due } });
  await page.reload();
  await jump(page, "data");
  await combo(page, "范围").selectOption("filter");
  await reject(
    app,
    ...[
      "2027-02-29T01:02:03Z",
      "2027-01-01T24:00:00Z",
      "2027-01-01T23:60:00Z",
      "2027-01-01T23:59:61Z",
      "2027-01-01T00:00:00+24:00",
      "2027-01-01T00:00:00-00:60",
    ].map((at) => ({ label: at, member: { due: { ...due, at } } })),
    {
      label: "不存在的时区",
      member: { due: { ...due, timezone: "Asia/Unknown" } },
    },
    { label: "具体时刻夹带时间", member: { due: { ...due, time: "12:00" } } },
    { label: "当地截止日", member: { due_day: "2027-02-30" } },
    { label: "当地截止分钟", member: { due_minute: "23:60" } },
  );
  expect((await write(app)).tasks).toMatchObject([{ id, due }]);
});

test("日程值域 · 时区投影可跨出四位年份边界，原始年份不能扩大", async ({
  app,
}) => {
  const { page, call } = app;
  const tasks = [
    { title: "前", due: { at: "0000-01-01T00:00:00+23:59", timezone: "UTC" } },
    { title: "后", due: { at: "9999-12-31T23:59:59-23:59", timezone: "UTC" } },
  ];
  await call("create_tasks", { tasks });
  await page.reload();
  await jump(page, "data");
  await combo(page, "范围").selectOption("filter");
  await reject(
    app,
    { label: "不可能的年份", member: { due_day: "+10001-01-01" } },
    { label: "仅当地投影可扩展", member: { planned_date: "-0001-12-31" } },
  );
  const doc = await write(app);
  const rows = page.locator(".member-review");
  await expect(rows).toContainText("-0001-12-31");
  await expect(rows).toContainText("+10000-01-02");
  expect(doc.tasks).toHaveLength(2);
  for (const task of tasks)
    expect(doc.tasks.find((row) => row.title === task.title)).toMatchObject(
      task,
    );
});

test("日程值域 · 查看累计选择也须拦截异常日期并允许重读后导出", async ({
  app,
}) => {
  const { page, call } = app;
  const task = { title: "选择", planned_date: "0000-02-29" };
  const saved = await call("save_task", { task });
  await page.reload();
  await choose(app, [saved]);
  await corrupt(page, { member: { planned_date: "0001-02-29" } });
  const chosen = page.locator(".chosen-tasks");
  await chosen.locator(":scope > summary").click();
  await expect(
    chosen.getByRole("alert").or(chosen.locator("li")),
  ).toBeVisible();
  expect(await chosen.locator("li").count()).toBe(0);
  await expect(chosen.getByRole("alert")).toContainText("请重试");
  await button(chosen, "重试").click();
  await expect(chosen.locator("li")).toContainText(task.planned_date);
  await button(page, "导出已选…").click();
  expect((await write(app)).tasks).toMatchObject([{ id: saved.id, ...task }]);
});

for (const kind of ["文件名", "单文件", "独立内容总量"]) {
  test("附件值域 · " + kind, async ({ app }) => {
    const { page, call, directory } = app;
    const { tasks } = await call("create_tasks", {
      tasks: [{ title: "左" }, { title: "右" }],
    });
    const path = join(directory, "甲  乙.txt");
    await writeFile(path, "零");
    for (const { id } of tasks) {
      await call("add_attachment", { id, path });
      if (kind !== "独立内容总量") break;
    }
    await page.reload();
    await jump(page, "data");
    await page.getByLabel("包含附件", { exact: true }).check();
    if (kind === "文件名") {
      await reject(
        app,
        ...[
          "../a",
          ".",
          "..",
          "a\\b",
          "a:b",
          "a\u0080",
          "文".repeat(85) + "a",
        ].map((name) => ({ label: name, file: { name } })),
      );
      await corrupt(page, { file: { name: "文".repeat(85) } });
    } else if (kind === "单文件") {
      const limit = 16 * 1024 * 1024;
      await reject(app, { label: "超过一字节", file: { size: limit + 1 } });
      await corrupt(page, { file: { size: limit } });
    } else {
      await reject(app, { label: "超过一字节", total: true, extra: 1 });
      await corrupt(page, { total: true, extra: 0 });
    }
    await preview(page).click();
    await expect(save(page)).toBeEnabled();
    expect(app.requests("file_export")).toHaveLength(0);
    // Re-preview actual metadata before writing and inspect the real bytes.
    const doc = await write(app);
    expect(doc.tasks.flatMap((t) => t.attachments.map((f) => f.name))).toEqual(
      Array(kind === "独立内容总量" ? 2 : 1).fill("甲  乙.txt"),
    );
    expect(
      Object.values(doc.files).map((b) => Buffer.from(b, "base64").toString()),
    ).toEqual(["零"]);
    expect(app.requests("read_attachment")).toHaveLength(0);
  });
}

test("核对附件的独立内容、引用和关联，保留多次引用的同一份字节", async ({
  app,
}) => {
  const { page, call, directory } = app;
  const { tasks } = await call("create_tasks", {
    tasks: [{ title: "左" }, { title: "右" }],
  });
  const path = join(directory, "相同.txt");
  await writeFile(path, "原文");
  for (const { id } of tasks) {
    await call("add_attachment", { id, path });
    await call("add_attachment", { id, path });
  }
  await page.reload();
  await jump(page, "data");
  await page.getByLabel("包含附件", { exact: true }).check();
  await reject(
    app,
    "重复附件关联",
    "文件数量错误",
    "引用数量错误",
    "摘要缺失",
    "同摘要不同大小",
  );
  const doc = await write(app);
  expect(doc.tasks.map((t) => t.attachments.length)).toEqual([2, 2]);
  expect(
    Object.values(doc.files).map((b) => Buffer.from(b, "base64").toString()),
  ).toEqual(["原文"]);
  expect(app.requests("get_task")).toHaveLength(0);
  expect(app.requests("read_attachment")).toHaveLength(0);
});

for (const badRead of [false, true]) {
  test(
    "移出同名项立即更新可见及读屏名称 · " +
      (badRead ? "累计选择读取失败后重试" : "直接移出"),
    async ({ app }) => {
      const { page, call } = app;
      const { tasks } = await call("create_tasks", {
        tasks: [{ title: "同名" }, { title: "同名" }],
      });
      await page.reload();
      await choose(app, tasks);
      const chosen = page.locator(".chosen-tasks");
      if (badRead) await corrupt(page, "纳入数量错误");
      await chosen.locator(":scope > summary").click();
      if (badRead) {
        await expect(chosen.getByRole("alert")).toContainText("请重试");
        await expect(chosen.locator("li")).toHaveCount(0);
        await button(chosen, "重试").click();
      }
      const rows = chosen.locator("li");
      await expect(rows.locator(".inline code")).toHaveCount(2);
      const keep = await rows.last().getAttribute("data-member");
      const remove = chosen.getByRole("button", { name: /移出选择/ });
      await expect(remove.last()).toHaveAccessibleName(/ · #/);
      const reads = app.requests("preview_export").length;
      await remove.first().press("Enter");
      await expect(rows).toHaveCount(1);
      await expect(remove).toBeFocused();
      await expect(remove).toHaveAccessibleName("移出选择 同名 · 清单 收集箱");
      await expect(rows.locator(".inline code")).toHaveCount(0);
      expect(app.requests("preview_export")).toHaveLength(reads);
      await button(page, "导出已选…").click();
      expect((await write(app)).tasks.map((t) => t.id)).toEqual([keep]);
      expect(app.requests("preview_export")).toHaveLength(reads + 1);
    },
  );
}

test("宿主时区目录首次缺项时阻止保存，人工重试只重读一次且后续复用", async ({
  app,
}) => {
  const { page, call } = app;
  const due = { at: "2027-01-02T12:15:00+08:00", timezone: "Asia/Hong_Kong" };
  await call("create_tasks", {
    tasks: Array.from({ length: 12 }, (_, i) => ({ title: "会议" + i, due })),
  });
  await page.reload();
  await jump(page, "data");
  await page.evaluate(() => {
    const send = window.listcoveTestTransport;
    window.listcoveTestTransport = async (cmd, args) => {
      const result = await send(cmd, args);
      if (cmd === "dispatch" && args.op === "list_timezones") {
        window.listcoveTestTransport = send;
        result.result = result.result.filter(
          (zone) => zone !== "Asia/Hong_Kong",
        );
      }
      return result;
    };
  });
  await preview(page).click();
  await expect(page.locator(".export-panel").getByRole("alert")).toContainText(
    "重新预览",
  );
  await expect(save(page)).toHaveCount(0);
  expect(app.requests("list_timezones")).toHaveLength(1);
  expect(app.requests("file_export")).toHaveLength(0);
  await preview(page).click();
  await expect(save(page)).toBeEnabled();
  expect((await write(app)).tasks.map((row) => row.due)).toEqual(
    Array(12).fill(due),
  );
  expect(app.requests("list_timezones")).toHaveLength(2);
});
