import { test as base, expect } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// The test substitutes only the WebView transport and the OS file picker.
// Every business operation runs the same Rust local_command as the desktop.
function startHost(directory) {
  const binary =
    process.env.LISTCOVE_FORM_DRIVER ||
    path.resolve(
      "target/debug/examples/form_driver" +
        (process.platform === "win32" ? ".exe" : ""),
    );
  const processHost = spawn(binary, [directory], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const replies = [];
  const closed = new Promise((resolve) => processHost.once("close", resolve));
  const rejectAll = (e) => {
    while (replies.length) replies.shift().reject(e);
  };
  processHost.on("error", rejectAll);
  processHost.on("close", () => rejectAll(Error("Rust form driver closed")));
  createInterface({ input: processHost.stdout }).on("line", (line) => {
    const next = replies.shift();
    const reply = JSON.parse(line);
    if ("error" in reply) next.reject(Error(reply.error));
    else next.resolve(reply.ok);
  });
  return {
    command: (op, input = {}) =>
      new Promise((resolve, reject) => {
        if (processHost.exitCode !== null) {
          reject(Error("Rust form driver stopped"));
          return;
        }
        replies.push({ resolve, reject });
        processHost.stdin.write(JSON.stringify({ op, input }) + "\n");
      }),
    stop: async () => {
      processHost.stdin.end();
      await closed;
    },
  };
}
const test = base.extend({
  app: async ({ page }, use) => {
    const directory = await mkdtemp(path.join(tmpdir(), "listcove-form-"));
    let workspace = path.join(directory, "工作区 A");
    let host = startHost(workspace);
    const files = { open: null, save: null };
    const heldReplies = new Map();
    async function attachPage(page) {
      await page.exposeFunction("listcoveTestTransport", async (cmd, args) => {
        if (cmd === "dispatch") {
          const pending = heldReplies.get(args.op);
          const hold = pending?.matches(args.input);
          if (hold) heldReplies.delete(args.op);
          const result = await host.command(args.op, args.input);
          if (hold) {
            pending.received.resolve(result);
            await pending.resume.promise;
          }
          return result;
        }
        if (cmd.startsWith("plugin:event|")) return 1;
        if (cmd === "plugin:dialog|open") return files.open;
        if (cmd === "plugin:dialog|save") {
          const before = files.beforeSave;
          files.beforeSave = null;
          if (before) await before();
          return files.save;
        }
        throw Error("Unexpected native invocation " + cmd);
      });
      await page.addInitScript(() => {
        window.__TAURI_INTERNALS__ = {
          invoke: (cmd, args) => window.listcoveTestTransport(cmd, args),
          transformCallback: () => 1,
          unregisterCallback: () => {},
        };
      });
      await page.goto("/");
      await expect(page.locator("#quick-title")).toBeVisible();
    }
    try {
      await attachPage(page);
      await use({
        page,
        files,
        directory,
        openWindow: async () => {
          const second = await page.context().newPage();
          await attachPage(second);
          return second;
        },
        holdNextReply: (op, matches = () => true) => {
          const received = Promise.withResolvers();
          const resume = Promise.withResolvers();
          heldReplies.set(op, { matches, received, resume });
          return { received: received.promise, release: resume.resolve };
        },
        get workspace() {
          return workspace;
        },
        call: (...args) => host.command(...args),
        restart: async (fresh = false) => {
          await host.stop();
          if (fresh) workspace = path.join(directory, "fresh");
          host = startHost(workspace);
          await page.reload();
        },
      });
    } finally {
      await host.stop();
      await rm(directory, { recursive: true, force: true });
    }
  },
});
async function draftCategory(context, kind, name) {
  await context.getByRole("button", { name: kind, exact: true }).click();
  const action = kind === "标签" ? "新增标签" : "新建清单";
  await context.getByRole("button", { name: action, exact: true }).click();
  const field = context.getByRole("textbox", { name: action, exact: true });
  await field.fill(name);
  await field.press("Enter");
}
async function jump(page, id) {
  await page.locator('[data-nav="' + id + '"]').click();
}
async function newTask(page, title) {
  await page.locator("#quick-title").fill(title);
  await page.locator("#quick-title").press("Enter");
  await expect(
    page.locator(".task-content").filter({ hasText: title }),
  ).toBeVisible();
}
const quick = (p) => p.locator(".composer");
test("快速新增空表单在首次进入、保存及切换清单后使用当前清单", async ({
  app,
}) => {
  const { page, call } = app;
  const a = await call("create_list", { name: "清单 A" });
  const b = await call("create_list", { name: "清单 B" });
  await page.reload();
  await jump(page, "list/" + a.id);
  await newTask(page, "A 中第一项");
  await jump(page, "list/" + b.id);
  await newTask(page, "B 中第一项");

  const title = page.locator("#quick-title");
  const picker = quick(page).getByRole("button", {
    name: "所属清单",
    exact: true,
  });
  await title.click();
  await expect(picker).toHaveText("清单 B");
  await picker.click();
  await quick(page).getByRole("textbox", { name: "搜索选项" }).fill("清单 A");
  await jump(page, "all");
  await title.click();
  await expect(picker).toHaveText("收集箱");
  await title.fill("全部页第一项");
  await title.press("Enter");
  await expect(page.locator(".task-content")).toHaveCount(3);
  const { tasks } = await call("snapshot");
  expect(Object.fromEntries(tasks.map((t) => [t.title, t.list_id]))).toEqual({
    "A 中第一项": a.id,
    "B 中第一项": b.id,
    全部页第一项: "inbox",
  });
});

test("快速新增在切页时保留手选清单、草稿字段以及草稿中的新分类", async ({
  app,
}) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "项目" });
  await page.reload();
  await jump(page, "list/" + list.id);
  const q = quick(page);
  const title = q.locator("#quick-title");
  const picker = q.getByRole("button", { name: "所属清单", exact: true });
  await title.click();
  await picker.click();
  await q.getByRole("radio", { name: "收集箱", exact: true }).click();
  await jump(page, "calendar");
  await jump(page, "list/" + list.id);
  await title.fill("显式收集箱");
  await expect(picker).toHaveText("收集箱");
  await title.press("Enter");
  await expect.poll(async () => (await call("snapshot")).tasks.length).toBe(1);

  await jump(page, "list/inbox");
  await title.click();
  await q.getByLabel("标记重要").check();
  await jump(page, "list/" + list.id);
  await title.click();
  await expect(picker).toHaveText("收集箱");
  await expect(q.getByLabel("标记重要")).toBeChecked();
  await q.getByLabel("计划日期").fill("2027-01-05");
  await title.fill("有字段的草稿");
  await q.locator("textarea").fill("草稿备注");
  await draftCategory(q, "标签", "草稿标签");
  await jump(page, "calendar");
  await jump(page, "list/" + list.id);
  await title.click();
  await expect(picker).toHaveText("收集箱");
  await expect(title).toHaveValue("有字段的草稿");
  await title.press("Enter");
  await expect.poll(async () => (await call("snapshot")).tasks.length).toBe(2);
  const result = await call("snapshot");
  expect(result.tasks.find((t) => t.title === "显式收集箱").list_id).toBe(
    "inbox",
  );
  expect(result.tasks.find((t) => t.title === "有字段的草稿")).toMatchObject({
    list_id: "inbox",
    notes: "草稿备注",
    planned_date: "2027-01-05",
    priority: "important",
    tag_ids: [result.tags[0].id],
  });
});

test("快速新增清空内容恢复清单默认值，明确点选当前清单会保留归属", async ({
  app,
}) => {
  const { page, call } = app;
  const list = await call("create_list", { name: "项目" });
  await page.reload();
  const title = page.locator("#quick-title");
  const picker = quick(page).getByRole("button", {
    name: "所属清单",
    exact: true,
  });
  await jump(page, "list/" + list.id);
  await title.fill("稍后清空");
  await title.fill("");
  await jump(page, "all");
  await title.click();
  await expect(picker).toHaveText("收集箱");
  await picker.click();
  await quick(page).getByRole("radio", { name: "收集箱", exact: true }).click();
  await jump(page, "list/" + list.id);
  await title.fill("选中的当前清单");
  await expect(picker).toHaveText("收集箱");
  await title.press("Enter");
  await expect
    .poll(async () => (await call("snapshot")).tasks[0]?.list_id)
    .toBe("inbox");
});

test("分类草稿、提交失败、中文输入与重启", async ({ app }) => {
  const { page, call, restart } = app,
    q = quick(page);
  await page.locator("#quick-title").fill("取消的草稿");
  await draftCategory(q, "所属清单", "临时清单");
  await draftCategory(q, "标签", "临时标签");
  expect((await call("snapshot")).tags).toHaveLength(0);
  await q.getByRole("button", { name: "取消", exact: true }).click();
  expect((await call("snapshot")).lists).toHaveLength(1);
  await page.locator("#quick-title").fill("超".repeat(1000));
  await draftCategory(q, "所属清单", "项目 A");
  await draftCategory(q, "标签", "核对");
  await q.getByRole("button", { name: "保存", exact: true }).click();
  await expect(q.getByRole("alert")).toContainText("title");
  expect((await call("snapshot")).tags).toHaveLength(0);
  expect((await call("snapshot")).lists).toHaveLength(1);
  await page.locator("#quick-title").fill("从界面写入");
  await page.locator("#quick-title").dispatchEvent("compositionstart");
  await page.locator("#quick-title").press("Enter");
  expect((await call("snapshot")).tasks).toHaveLength(0);
  await page.locator("#quick-title").dispatchEvent("compositionend");
  await q.getByLabel("标记重要", { exact: true }).check();
  await page.locator("#quick-title").press("Enter");
  await expect(page.locator(".task-content")).toContainText("从界面写入");
  const snapshot = await call("snapshot");
  expect(snapshot.tasks[0]).toMatchObject({
    list_id: snapshot.lists.find((x) => x.name === "项目 A").id,
    tag_ids: [snapshot.tags[0].id],
    priority: "important",
  });
  await restart();
  await expect(page.locator(".task-content")).toContainText("从界面写入");
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  await draftCategory(dialog, "标签", "修改后取消");
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  expect((await call("snapshot")).tags).toHaveLength(1);
});
test("日历改期、两种日期预填、关闭焦点、单日及无日期任务", async ({ app }) => {
  const { page } = app;
  await jump(page, "calendar");
  const selected = page.locator(".day[aria-pressed=true]");
  let date = (await selected.getAttribute("id")).slice(4);
  await page.getByRole("button", { name: "添加任务", exact: true }).click();
  const d = page.getByRole("dialog");
  await expect(d.getByLabel("计划日期")).toHaveValue(date);
  await expect(d.locator("#detail-due")).toHaveValue("");
  await d.locator("#detail-title").fill("日历任务");
  await d.getByRole("button", { name: "保存", exact: true }).click();
  const task = page.getByRole("button", { name: "日历任务", exact: true });
  await task.click();
  await d.locator("#detail-title").focus();
  await page.keyboard.press("Escape");
  await expect(task).toBeFocused();
  await task.click();
  await d.getByLabel("计划日期").fill("");
  await d.getByRole("button", { name: "保存", exact: true }).click();
  await expect(task).toHaveCount(0);
  await expect(selected).toHaveAttribute("id", "day-" + date);
  await expect(selected).toBeFocused();
  await page.getByRole("button", { name: "无计划日期", exact: true }).click();
  await expect(task).toBeVisible();

  await page.locator("#day-" + date).click();
  await page.getByLabel("日期维度", { exact: true }).selectOption("due");
  await page.getByRole("button", { name: "添加任务", exact: true }).click();
  await expect(d.getByLabel("计划日期")).toHaveValue("");
  await expect(d.locator("#detail-due")).toHaveValue(date);
});
test("日历维度切换后不能打开上一查询的同名无日期任务", async ({ app }) => {
  const { page, call } = app;
  const {
    tasks: [a, b],
  } = await call("create_tasks", {
    tasks: [
      { title: "同名任务", due: { date: "2026-12-10" } },
      { title: "同名任务", planned_date: "2026-12-10" },
    ],
  });
  await jump(page, "calendar");
  await page.locator("#day-undated").click();
  const row = page.locator(".calendar-task");
  await expect(row).toHaveCount(1);
  const pending = app.holdNextReply(
    "search_tasks",
    (q) => q.undated && q.dimension === "due",
  );
  try {
    await page.getByLabel("日期维度", { exact: true }).selectOption("due");
    expect((await pending.received).tasks.map((t) => t.id)).toEqual([b.id]);
    await expect(row).toHaveCount(0);
  } finally {
    pending.release();
  }
  await row.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("备注").fill("无截止日期");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await app.restart();
  expect((await call("get_task", { id: a.id })).notes).toBe("");
  expect((await call("get_task", { id: b.id })).notes).toBe("无截止日期");
});

for (const [zone, minute] of [
  ["UTC", "2016-12-31T23:59"],
  ["Asia/Hong_Kong", "2017-01-01T07:59"],
]) {
  test.describe(zone, () => {
    test.use({ timezoneId: zone });
    test("闰秒按所在分钟显示，改备注保留原时刻，主动改期和清空仍生效", async ({
      app,
    }) => {
      const { page, call } = app;
      const due = { at: "2016-12-31T23:59:60Z", timezone: "UTC" };
      const reminder = {
        at: "2017-01-01t05:44:60.123456789+05:45",
        timezone: "Asia/Kathmandu",
      };
      const {
        tasks: [task],
      } = await call("create_tasks", {
        tasks: [{ title: "跨年提醒", due, reminder }],
      });
      const day = minute.slice(0, 10);
      await page.evaluate((day) => {
        localStorage.setItem("listcove.month", JSON.stringify(day.slice(0, 7)));
        localStorage.setItem("listcove.calendar.day", JSON.stringify(day));
        localStorage.setItem(
          "listcove.calendar.dimension",
          JSON.stringify("due"),
        );
      }, day);
      await app.restart();
      await expect(page.locator(".task-content")).toContainText(task.title);
      await jump(page, "calendar");
      await expect(page.locator("#day-" + day + " small")).toHaveText("1");
      await page.locator(".calendar-task").click();
      const dialog = page.getByRole("dialog");
      const deadline = dialog.locator("#detail-due");
      const alarm = dialog.getByLabel("提醒时间");
      const save = dialog.getByRole("button", { name: "保存", exact: true });
      await expect(deadline).toHaveValue(minute);
      await expect(alarm).toHaveValue(minute);
      await dialog.getByLabel("备注").fill("只改备注");
      await save.click();
      await expect(dialog).toHaveCount(0);
      await app.restart();
      expect(await call("get_task", { id: task.id })).toMatchObject({
        notes: "只改备注",
        due,
        reminder,
      });
      await jump(page, "all");
      await page.locator(".task-content").click();
      await deadline.fill("2017-01-02T12:00");
      await alarm.fill("");
      await save.click();
      await expect(dialog).toHaveCount(0);
      expect(await call("get_task", { id: task.id })).toMatchObject({
        due: {
          at:
            zone === "UTC"
              ? "2017-01-02T12:00:00.000Z"
              : "2017-01-02T04:00:00.000Z",
          timezone: zone,
        },
        reminder: null,
      });
    });
  });
}

test("导入预览拒绝无效警告后可重新选文件，不沿用旧预览", async ({ app }) => {
  const { page, call, files, directory } = app;
  await newTask(page, "待复制");
  files.open = path.join(directory, "warnings.json");
  const { revision } = await call("preview_export", { scope: "all" });
  await call("file_export", {
    scope: "all",
    path: files.open,
    expected_revision: revision,
  });
  const data = JSON.parse(await readFile(files.open, "utf8"));
  await jump(page, "data");
  const preview = page.getByRole("button", { name: "选择并预览…" });
  const apply = page.getByRole("button", { name: "导入为副本" });
  const alert = page.locator("main").getByRole("alert");
  await preview.click();
  await expect(apply).toBeVisible();
  for (const warnings of ["one note", ["ok", {}]]) {
    await writeFile(files.open, JSON.stringify({ ...data, warnings }));
    await preview.click();
    await expect(alert).toContainText("warnings");
    await expect(apply).toHaveCount(0);
    expect((await call("workspace_meta")).revision).toBe(revision);
  }
  await writeFile(
    files.open,
    JSON.stringify({ ...data, warnings: ["可预览"] }),
  );
  await preview.click();
  await expect(page.getByText("可预览", { exact: true })).toBeVisible();
  await expect(alert).toHaveCount(0);
  await apply.click();
  await expect(page.locator("main").getByRole("status")).toContainText(
    "导入完成",
  );
  expect((await call("snapshot")).tasks).toHaveLength(2);
});

test("当前筛选与选定范围、JSON 导入预览、恢复标题保留后改备注", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  await newTask(page, "要导出的任务");
  await newTask(page, "其他任务");
  await page.getByLabel("搜索任务", { exact: true }).fill("要导出");
  await expect(page.locator(".task-content")).toHaveCount(1);
  await page.getByRole("button", { name: "选择", exact: true }).click();
  await page.getByRole("checkbox", { name: "选择任务 要导出的任务" }).check();
  await jump(page, "data");
  await page
    .getByRole("combobox", { name: "范围", exact: true })
    .selectOption("filter");
  await page.getByRole("button", { name: "预览范围" }).click();
  files.save = path.join(directory, "scoped.json");
  await page.getByRole("button", { name: "保存 JSON…" }).click();
  await expect(page.locator("main").getByRole("status")).toContainText(
    "scoped.json",
  );
  expect(
    JSON.parse(await readFile(files.save, "utf8")).tasks.map((t) => t.title),
  ).toEqual(["要导出的任务"]);
  await page
    .getByRole("combobox", { name: "范围", exact: true })
    .selectOption("selected");
  await page.getByRole("button", { name: "预览范围" }).click();
  await expect(page.getByRole("button", { name: "保存 JSON…" })).toBeVisible();
  files.open = files.save;
  await page.getByRole("button", { name: "选择并预览…" }).click();
  await page.getByRole("button", { name: "导入为副本" }).click();
  await expect(page.locator("main").getByRole("status")).toContainText(
    "导入完成",
  );
  const snap = await call("snapshot");
  expect(snap.tasks).toHaveLength(3);
  await jump(page, "all");
  await page.getByLabel("搜索任务", { exact: true }).fill("其他任务");
  await page.locator(".task-content").filter({ hasText: "其他任务" }).click();
  const d = page.getByRole("dialog");
  await d.locator("#detail-title").fill("新标题");
  await d.getByRole("button", { name: "保存", exact: true }).click();
  await expect(d).toHaveCount(0);
  await page.getByLabel("搜索任务", { exact: true }).fill("新标题");
  await page.locator(".task-content").filter({ hasText: "新标题" }).click();
  await d.getByLabel("备注").fill("后续备注");
  await draftCategory(d, "标签", "后加标签");
  await d.getByRole("button", { name: "保存", exact: true }).click();
  await expect(d).toHaveCount(0);
  await page.locator(".task-content").filter({ hasText: "新标题" }).click();
  await d.getByText("历史与字段恢复", { exact: true }).click();
  const history = d.getByRole("combobox", { name: "变更记录", exact: true });
  const first = history.locator('option[data-op="create_task"]');
  await expect(first).toHaveCount(1);
  await history.selectOption(await first.getAttribute("value"));
  await d
    .getByRole("combobox", { name: "字段", exact: true })
    .selectOption("title");
  await d.getByRole("button", { name: "恢复此字段" }).click();
  await expect(d).toHaveCount(0);
  const after = await call("snapshot"),
    restored = after.tasks.find((t) => t.title === "其他任务");
  expect(restored.notes).toBe("后续备注");
  expect(restored.tag_ids).toEqual([
    after.tags.find((t) => t.name === "后加标签").id,
  ]);
});
test("共享排序点击替代、双语、短窄窗与折叠偏好", async ({ app }) => {
  const { page, call } = app;
  await jump(page, "list/inbox");
  await newTask(page, "First");
  await newTask(page, "Second");
  const before = await call("snapshot");
  await page.getByLabel("排序方式").selectOption("manual");
  await page.getByRole("button", { name: "上移 Second", exact: true }).click();
  await expect(page.locator(".task-content").first()).toContainText("Second");
  expect((await call("get_task", { id: before.tasks[0].id })).version).toBe(
    before.tasks[0].version,
  );
  await page.getByLabel("展开或折叠侧栏").click();
  await expect(page.locator(".shell")).toHaveClass(/compact/);
  await jump(page, "settings");
  await page.getByLabel("界面语言").selectOption("en");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.setViewportSize({ width: 370, height: 440 });
  await page.getByLabel("Open navigation").click();
  await jump(page, "all");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.locator(".task-content").first().click();
  const d = page.getByRole("dialog");
  await expect(d).toBeInViewport();
  await d.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(d).toHaveCount(0);
  await page.setViewportSize({ width: 1000, height: 760 });
  await expect(page.locator(".shell")).toHaveClass(/compact/);
});
test("桌面详情日期并排对齐，窄窗长清单和标签不挤出任务操作", async ({
  app,
}) => {
  const { page, call } = app;
  const name = "LongWorkList".repeat(12);
  const list = await call("create_list", { name });
  const tag = await call("create_tag", { name: "Research".repeat(15) });
  await call("save_task", {
    task: { title: "核对日期", list_id: list.id, tag_ids: [tag.id] },
  });
  await page.reload();
  const row = page.locator(".task-content");
  await row.click();
  const dialog = page.getByRole("dialog");
  for (const mode of ["date", "time"]) {
    await dialog.getByLabel("截止类型").selectOption(mode);
    const offsets = await dialog
      .locator(".date-fields input")
      .evaluateAll((inputs) => inputs.map((input) => input.offsetTop));
    expect(offsets).toHaveLength(2);
    expect(offsets[0]).toBe(offsets[1]);
  }
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 360, height: 600 });
  await expect(row.locator(".tag")).toHaveText("#" + tag.name);
  await expect(page.getByLabel("标记重要 核对日期")).toBeInViewport();
  expect(
    await row.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await page.getByLabel("打开导航").click();
  await jump(page, "list/" + list.id);
  await expect(page.locator("h1")).toHaveAttribute("title", name);
  expect(
    await page
      .locator("main")
      .evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
});
test("步骤和真实附件经界面备份恢复至全新工作区", async ({ app }) => {
  const { page, call, files, directory, restart } = app;
  const bytes = Buffer.from([0, 11, 255, 247, 11, 42, 10]);
  files.open = path.join(directory, "sample.bin");
  await writeFile(files.open, bytes);
  await newTask(page, "打包并恢复");
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog");
  await d.locator("summary").filter({ hasText: "任务步骤" }).click();
  await d.getByLabel("步骤名称").fill("核对摘要");
  await d.getByRole("button", { name: "添加", exact: true }).click();
  await expect(
    d.getByRole("checkbox", { name: "核对摘要", exact: true }),
  ).toBeVisible();
  await d.locator("summary").filter({ hasText: "附件" }).click();
  await d.getByRole("button", { name: "选择文件…", exact: true }).click();
  await expect(d.getByText("sample.bin", { exact: false })).toBeVisible();
  await d.getByRole("button", { name: "关闭", exact: true }).click();
  const before = await call("snapshot");
  const task = before.tasks[0];
  const digest = createHash("sha256").update(bytes).digest("hex");
  expect(task.attachments[0]).toMatchObject({
    name: "sample.bin",
    size: bytes.length,
    sha256: digest,
  });
  await jump(page, "data");
  files.save = path.join(directory, "workspace.lcb");
  await page.getByRole("button", { name: "创建备份…" }).click();
  await expect(page.locator("main").getByRole("status")).toContainText(
    "workspace.lcb",
  );
  files.open = files.save;
  await page.getByRole("button", { name: "选择备份…" }).click();
  await page.getByRole("button", { name: "恢复到本机" }).click();
  await expect(page.locator("main").getByRole("alert")).toContainText(
    "请在全新安装的空工作区恢复此备份",
  );
  expect((await call("snapshot")).tasks).toEqual(before.tasks);
  await restart(true);
  expect((await call("snapshot")).tasks).toHaveLength(0);
  await page.getByRole("button", { name: "选择备份…" }).click();
  await page.getByRole("button", { name: "恢复到本机" }).click();
  await expect(page.locator("main").getByRole("status")).toContainText(
    "恢复完成",
  );
  const recovered = await call("snapshot");
  expect(recovered.writer_id).not.toBe(before.writer_id);
  expect(recovered.tasks[0].id).toBe(task.id);
  expect(recovered.tasks[0].steps).toEqual(task.steps);
  expect(recovered.tasks[0].attachments).toEqual(task.attachments);
  await jump(page, "all");
  await page.locator(".task-content").click();
  await d.locator("summary").filter({ hasText: "附件" }).click();
  files.save = path.join(directory, "recovered.bin");
  await d.getByRole("button", { name: "保存附件副本" }).click();
  await expect(d.getByRole("status")).toContainText("文件已保存");
  const recoveredBytes = await readFile(files.save);
  expect(recoveredBytes).toEqual(bytes);
  expect(createHash("sha256").update(recoveredBytes).digest("hex")).toBe(
    digest,
  );
});
test("多清单与多标签筛选、切换固定清单范围", async ({ app }) => {
  const { call, page } = app;
  const l = await call("create_list", { name: "项目 B" });
  const a = await call("create_tag", { name: "红" });
  const b = await call("create_tag", { name: "蓝" });
  await call("create_tasks", {
    tasks: [
      { title: "甲", list_id: "inbox", tag_ids: [a.id, b.id] },
      { title: "乙", list_id: l.id, tag_ids: [a.id] },
      { title: "丙", list_id: l.id, tag_ids: [] },
    ],
  });
  await page.reload();
  await expect(page.locator(".task-content")).toHaveCount(3);
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  await page.getByRole("button", { name: "标签筛选", exact: true }).click();
  await page.getByRole("checkbox", { name: "红", exact: true }).check();
  await page.getByRole("checkbox", { name: "蓝", exact: true }).check();
  await expect(page.locator(".task-content")).toHaveCount(2);
  await page.getByRole("radio", { name: "全部满足", exact: true }).check();
  await expect(page.locator(".task-content")).toHaveCount(1);
  await page.getByRole("button", { name: "不限标签", exact: true }).click();
  await expect(page.locator(".task-content")).toHaveCount(3);
  await page.getByRole("button", { name: "清单筛选", exact: true }).click();
  await page.getByRole("checkbox", { name: "收集箱", exact: true }).check();
  await expect(page.locator(".task-content")).toHaveCount(1);
  await jump(page, "list/" + l.id);
  await expect(page.locator(".task-content")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "清单筛选" })).toHaveCount(0);
  await jump(page, "all");
  await expect(page.locator(".task-content")).toHaveCount(1);
  await expect(page.locator(".task-content")).toContainText("甲");
});

test("从任务详情保存每月规则并按原计划日期生成实例", async ({ app }) => {
  const { page, call } = app;
  await newTask(page, "月末检查");
  await page.locator(".task-content").click();
  const d = page.getByRole("dialog");
  await d.locator("summary").filter({ hasText: "重复任务" }).click();
  await d
    .getByRole("combobox", { name: "频率", exact: true })
    .selectOption("monthly");
  await d.getByLabel("起始日期", { exact: true }).fill("2024-01-31");
  await d.getByLabel("结束日期（可选）", { exact: true }).fill("2024-04-30");
  await d.getByRole("button", { name: "保存重复规则", exact: true }).click();
  await d.getByLabel("生成实例至", { exact: true }).fill("2024-04-30");
  const generate = d.getByRole("button", { name: "生成实例", exact: true });
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect.poll(async () => (await call("snapshot")).tasks.length).toBe(3);
  const rows = (await call("snapshot")).tasks;
  const seed = rows.find((t) => t.recurrence);
  expect(seed.recurrence).toMatchObject({
    frequency: "monthly",
    start: "2024-01-31",
    until: "2024-04-30",
    timezone: "Asia/Hong_Kong",
  });
  expect(
    rows
      .filter((t) => t.series_id === seed.id)
      .map((t) => t.original_date)
      .sort(),
  ).toEqual(["2024-01-31", "2024-03-31"]);
  await generate.click();
  await expect(d.getByRole("status")).toContainText("本机已保存");
  expect((await call("snapshot")).tasks).toHaveLength(3);
});

test("单独保存步骤保留规则草稿，回读前可继续编辑刚保存的规则", async ({
  app,
}) => {
  const { page, call } = app;
  const {
    tasks: [series],
  } = await call("create_tasks", { tasks: [{ title: "例行检查" }] });
  await call("set_recurrence", {
    id: series.id,
    frequency: "weekly",
    start: "2026-12-01",
    timezone: "Asia/Hong_Kong",
  });
  await page.reload();
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  const frequency = dialog.getByLabel("频率");
  const interval = dialog.getByLabel("间隔");
  const save = dialog.getByRole("button", { name: "保存重复规则" });
  const generate = dialog.getByRole("button", {
    name: "生成实例",
    exact: true,
  });
  await dialog.getByText("重复任务", { exact: true }).click();
  await interval.fill("2");
  await expect(generate).toBeDisabled();
  await interval.fill("1");
  await expect(generate).toBeEnabled();
  await frequency.selectOption("monthly");
  await dialog.locator("summary").filter({ hasText: "任务步骤" }).click();
  await dialog.getByLabel("步骤名称").fill("核对清单");
  await dialog.getByRole("button", { name: "添加", exact: true }).click();
  await expect(dialog.getByText("核对清单", { exact: true })).toBeVisible();
  await expect(save).toBeEnabled();
  const pending = app.holdNextReply("get_task");
  try {
    await save.click();
    await pending.received;
    await expect(frequency).toHaveValue("monthly");
    await expect(generate).toBeEnabled();
    await interval.fill("2");
    await save.click();
    await expect
      .poll(async () => (await call("get_task", { id: series.id })).recurrence)
      .toMatchObject({ frequency: "monthly", interval: 2 });
  } finally {
    pending.release();
  }
  await expect(frequency).toHaveValue("monthly");
  await expect(interval).toHaveValue("2");
  await expect(generate).toBeEnabled();
  expect((await call("get_task", { id: series.id })).steps).toMatchObject([
    { title: "核对清单" },
  ]);
});

async function holdDetailReads(page) {
  // Hold only the detail reads in this window. The other window and both
  // save commands still use the real host, including its version check.
  await page.evaluate(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const reads = new Promise((resolve) => {
      window.releaseDetailReads = resolve;
    });
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "dispatch" && args.op === "get_task") await reads;
      return invoke(cmd, args);
    };
  });
}

test("尚未刷新且无草稿时，不能用另一窗口刚保存的规则生成实例", async ({
  app,
}) => {
  const { page, call } = app;
  const {
    tasks: [series],
  } = await call("create_tasks", {
    tasks: [{ title: "核对实例生成" }],
  });
  const rule = {
    id: series.id,
    start: "2026-12-01",
    timezone: "Asia/Hong_Kong",
  };
  await call("set_recurrence", { ...rule, frequency: "weekly" });
  await page.reload();
  await page.locator(".task-content").click();
  await page.getByText("重复任务", { exact: true }).click();
  await page.getByLabel("生成实例至").fill("2026-12-14");
  await holdDetailReads(page);
  try {
    await call("set_recurrence", { ...rule, frequency: "daily" });
    await expect(page.getByLabel("频率")).toHaveValue("weekly");
    await page.getByRole("button", { name: "生成实例", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("未生成实例");
  } finally {
    await page.evaluate(() => window.releaseDetailReads());
  }
  await expect(page.getByLabel("频率")).toHaveValue("daily");
  await app.restart();
  expect((await call("snapshot")).tasks).toMatchObject([
    { id: series.id, recurrence: { frequency: "daily" } },
  ]);
});

test("重复规则草稿遇到另一窗口的提交时保留草稿并要求载入最新规则", async ({
  app,
}) => {
  const { page, call, openWindow } = app;
  const {
    tasks: [series],
  } = await call("create_tasks", {
    tasks: [{ title: "两窗口系列" }],
  });
  await call("set_recurrence", {
    id: series.id,
    frequency: "weekly",
    start: "2026-12-01",
    timezone: "Asia/Hong_Kong",
  });
  await page.reload();
  const other = await openWindow();
  const save = (p) => p.getByRole("button", { name: "保存重复规则" });
  for (const p of [page, other]) {
    await p.locator(".task-content").filter({ hasText: "两窗口系列" }).click();
    await p.getByText("重复任务", { exact: true }).click();
    await expect(p.getByLabel("频率")).toHaveValue("weekly");
  }
  await page.getByLabel("间隔").fill("2");
  await holdDetailReads(page);
  await other.getByLabel("频率").selectOption("monthly");
  await save(other).click();
  const readRule = async () =>
    (await call("get_task", { id: series.id })).recurrence;
  await expect
    .poll(readRule)
    .toMatchObject({ frequency: "monthly", interval: 1 });
  await save(page).click();
  await expect(page.getByRole("alert")).toContainText("重复规则未保存");
  await page.evaluate(() => window.releaseDetailReads());
  await expect(save(page)).toBeDisabled();
  const generate = page.getByRole("button", { name: "生成实例", exact: true });
  await expect(generate).toBeDisabled();
  await expect(page.getByLabel("间隔")).toHaveValue("2");
  expect(await readRule()).toMatchObject({ frequency: "monthly", interval: 1 });
  await page.getByRole("button", { name: "放弃草稿并载入最新规则" }).click();
  await expect(page.getByLabel("频率")).toHaveValue("monthly");
  await expect(page.getByLabel("间隔")).toHaveValue("1");
  await expect(generate).toBeEnabled();
  await page.getByLabel("间隔").fill("2");
  await save(page).click();
  await expect
    .poll(readRule)
    .toMatchObject({ frequency: "monthly", interval: 2 });
  await other.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(other.getByLabel("间隔")).toHaveValue("2");
});

test("系统保存对话框期间工作区变更须重新预览", async ({ app }) => {
  const { page, files, directory, call } = app;
  await newTask(page, "预览前");
  await jump(page, "data");
  await page.getByRole("button", { name: "预览范围", exact: true }).click();
  files.save = path.join(directory, "preview-bound.json");
  files.beforeSave = () =>
    call("create_tasks", { tasks: [{ title: "预览后" }] });
  await page.getByRole("button", { name: "保存 JSON…", exact: true }).click();
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "保存 JSON…", exact: true }),
  ).toHaveCount(0);
  await expect(readFile(files.save)).rejects.toMatchObject({ code: "ENOENT" });
  await page.getByRole("button", { name: "预览范围", exact: true }).click();
  await page.getByRole("button", { name: "保存 JSON…", exact: true }).click();
  await expect(page.locator("main").getByRole("status")).toContainText(
    "preview-bound.json",
  );
  expect(JSON.parse(await readFile(files.save, "utf8")).tasks).toHaveLength(2);
});

test("授权配置、撤销和当前完成数与历史动作", async ({ app }) => {
  const { page, call } = app;
  await jump(page, "ai");
  await page.getByLabel("客户端名称").fill("本机测试");
  await page.getByRole("button", { name: "添加只读客户端" }).click();
  const config = page.getByLabel("MCP 客户端配置");
  const profile = JSON.parse(await config.inputValue()).mcpServers.listcove;
  expect(profile.command).toBe((await call("ai_state")).executable);
  expect(profile.args).toEqual(["--mcp"]);
  expect(profile.env.LISTCOVE_WORKSPACE).toBe(app.workspace);
  expect(profile.env.LISTCOVE_TOKEN.startsWith("lc_")).toBe(true);
  await call("test_start_mcp");
  function readFromProfile() {
    const requests = [
      { id: 1, method: "initialize", params: {} },
      {
        id: 2,
        method: "tools/call",
        params: { name: "list_lists", arguments: {} },
      },
    ];
    const child = spawnSync(profile.command, profile.args, {
      cwd: app.directory,
      env: {
        ...process.env,
        LISTCOVE_WORKSPACE: path.join(app.directory, "other workspace"),
        ...profile.env,
      },
      input: requests
        .map((request) => JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n")
        .join(""),
      encoding: "utf8",
      timeout: 15000,
    });
    expect(child.status).toBe(0);
    return JSON.parse(child.stdout.trim().split("\n").at(-1));
  }
  expect(
    readFromProfile().result.structuredContent.lists.map((l) => l.id),
  ).toEqual(["inbox"]);
  await page.getByRole("button", { name: "完成并隐藏" }).click();
  await expect(config).toHaveCount(0);
  await page.locator("details.client summary").click();
  await page
    .getByRole("checkbox", { name: "create_tasks", exact: true })
    .check();
  await page
    .getByRole("checkbox", { name: "允许访问所有清单", exact: true })
    .uncheck();
  await page.getByRole("button", { name: "可访问清单", exact: true }).click();
  await page.getByRole("checkbox", { name: "收集箱", exact: true }).check();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "保存授权", exact: true }).click();
  await expect
    .poll(async () => (await call("ai_state")).clients[0].list_ids)
    .toEqual(["inbox"]);
  expect((await call("ai_state")).clients[0].tools).toEqual(["create_tasks"]);
  await page.locator("details.client summary").click();
  await page.getByRole("button", { name: "撤销客户端", exact: true }).click();
  await page.getByRole("button", { name: "确认撤销凭据", exact: true }).click();
  await expect(page.locator(".client")).toHaveCount(0);
  expect(readFromProfile().error.code).toBe(-32000);
  await jump(page, "all");
  await newTask(page, "当前与历史");
  await page
    .getByRole("button", { name: "完成 当前与历史", exact: true })
    .click();
  await page
    .getByRole("button", { name: "重新打开 当前与历史", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "完成 当前与历史", exact: true }),
  ).toBeVisible();
  await jump(page, "stats");
  await expect(
    page.locator(".metric").filter({ hasText: "当前已完成" }).locator("strong"),
  ).toHaveText("0");
  await expect(
    page
      .locator(".panel.inline")
      .filter({ hasText: "历史完成动作" })
      .locator("b"),
  ).toHaveText("1");
});

test("五种导出范围从设置保存到真实 JSON 文件", async ({ app }) => {
  const { page, call, files, directory } = app;
  const group = await call("create_group", { name: "归档" });
  const first = await call("create_list", { name: "资料", group_id: group.id });
  const second = await call("create_list", { name: "待办" });
  await call("create_tasks", {
    tasks: [
      { title: "甲", list_id: first.id },
      { title: "乙", list_id: second.id },
      { title: "丙", list_id: "inbox" },
    ],
  });
  await page.reload();
  await expect(page.locator(".task-content")).toHaveCount(3);
  await page.getByRole("button", { name: "选择", exact: true }).click();
  await page
    .getByRole("checkbox", { name: "选择任务 丙", exact: true })
    .check();
  await page
    .getByRole("searchbox", { name: "搜索任务", exact: true })
    .fill("乙");
  await expect(page.locator(".task-content")).toHaveCount(1);
  await jump(page, "data");
  for (const [mode, expected] of [
    ["all", ["甲", "乙", "丙"]],
    ["group", ["甲"]],
    ["list", ["乙"]],
    ["filter", ["乙"]],
    ["selected", ["丙"]],
  ]) {
    await page
      .getByRole("combobox", { name: "范围", exact: true })
      .selectOption(mode);
    if (mode === "group")
      await page
        .getByRole("combobox", { name: "选择分组", exact: true })
        .selectOption(group.id);
    if (mode === "list")
      await page
        .getByRole("combobox", { name: "选择清单", exact: true })
        .selectOption(second.id);
    await page.getByRole("button", { name: "预览范围", exact: true }).click();
    files.save = path.join(directory, mode + ".json");
    await page.getByRole("button", { name: "保存 JSON…", exact: true }).click();
    await expect(page.locator("main").getByRole("status")).toContainText(
      mode + ".json",
    );
    const doc = JSON.parse(await readFile(files.save, "utf8"));
    expect(doc.tasks.map((t) => t.title).sort()).toEqual(expected.sort());
    expect(doc.scope.scope).toBe(mode);
  }
});

test("打开详情时以单任务最新值初始化编辑草稿", async ({ app }) => {
  const { page, call } = app;
  const {
    tasks: [task],
  } = await call("create_tasks", {
    tasks: [{ title: "Details consistency" }],
  });
  await jump(page, "all");
  const row = page.locator(".task-content").filter({ hasText: task.title });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(row).toBeVisible();
  // Model the measured interval between a commit and the next list projection.
  await call("update_task", {
    id: task.id,
    notes: "Committed after the list query",
  });
  await row.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("备注")).toHaveValue(
    "Committed after the list query",
  );
  await dialog.getByLabel("任务标题").fill("Edited from the current version");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const reopened = await call("get_task", { id: task.id });
  expect(reopened.notes).toBe("Committed after the list query");
  expect(reopened.title).toBe("Edited from the current version");
});

test("详情加载可关闭、旧读取隔离、失败可重试且刷新保留输入草稿", async ({
  app,
}) => {
  const { page, call } = app;
  const {
    tasks: [first, second],
  } = await call("create_tasks", {
    tasks: [{ title: "First detail" }, { title: "Second detail" }],
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const row = (title) =>
    page.locator(".task-content").filter({ hasText: title });
  await expect(row(first.title)).toBeVisible();
  await page.evaluate((id) => {
    const native = window.__TAURI_INTERNALS__.invoke;
    window.readDetailCount = 0;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === "dispatch" && args.op === "get_task") {
        window.readDetailCount++;
        if (args.input.id === id) {
          const result = await native(cmd, args);
          await new Promise((resolve) => {
            window.releaseFirstRead = resolve;
          });
          return result;
        }
        if (window.failNextDetail) {
          window.failNextDetail = false;
          throw Error("Cannot read this task yet");
        }
      }
      return native(cmd, args);
    };
  }, first.id);
  await row(first.title).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("status")).toContainText("正在读取任务");
  await expect(dialog.getByLabel("任务标题")).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => !!window.releaseFirstRead))
    .toBe(true);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await page.evaluate(() => {
    window.failNextDetail = true;
  });
  await row(second.title).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "Cannot read this task yet",
  );
  await dialog.getByRole("button", { name: "重新读取" }).click();
  await expect(dialog.getByLabel("任务标题")).toHaveValue(second.title);
  await expect(dialog.getByLabel("任务标题")).toBeFocused();
  await page.evaluate(() => window.releaseFirstRead());
  await dialog.getByLabel("备注").fill("Uncommitted input");
  const before = await page.evaluate(() => window.readDetailCount);
  await call("update_task", {
    id: second.id,
    title: "Updated by another client",
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect
    .poll(() => page.evaluate(() => window.readDetailCount))
    .toBeGreaterThan(before);
  await expect(dialog.getByLabel("任务标题")).toHaveValue(second.title);
  await expect(dialog.getByLabel("备注")).toHaveValue("Uncommitted input");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByLabel("备注")).toHaveValue("Uncommitted input");
  expect((await call("get_task", { id: second.id })).title).toBe(
    "Updated by another client",
  );
});

test("切换清单后等待对应查询，再操作同名任务", async ({ app }) => {
  const { page, call } = app;
  const firstList = await call("create_list", { name: "清单 A" });
  const secondList = await call("create_list", { name: "清单 B" });
  const {
    tasks: [first, second],
  } = await call("create_tasks", {
    tasks: [firstList, secondList].map((list) => ({
      title: "相同标题",
      list_id: list.id,
    })),
  });
  await page.reload();
  await jump(page, "list/" + firstList.id);
  const complete = page.getByRole("button", {
    name: "完成 相同标题",
    exact: true,
  });
  await expect(page.locator(".task-row")).toHaveCount(1);
  await expect(complete).toBeVisible();

  const next = app.holdNextReply("search_tasks");
  try {
    await jump(page, "list/" + secondList.id);
    await expect(page.getByRole("heading", { name: "清单 B" })).toBeVisible();
    expect((await next.received).tasks.map((row) => row.id)).toEqual([
      second.id,
    ]);
    await expect(page.locator(".task-row")).toHaveCount(0);
  } finally {
    next.release();
  }

  await complete.click();
  await expect
    .poll(async () => (await call("get_task", { id: second.id })).state)
    .toBe("completed");
  expect((await call("get_task", { id: first.id })).state).toBe("open");
});

test("快速新增提交至收到回执期间锁定草稿，随后可继续新增", async ({ app }) => {
  const { page, call } = app;
  const composer = quick(page);
  const title = composer.getByRole("textbox", { name: "添加待办" });
  const notes = composer.getByLabel("备注");
  await title.fill("第一项");
  await notes.fill("先提交的备注");
  const saved = app.holdNextReply("save_task");
  try {
    await title.press("Enter");
    const { id } = await saved.received;
    expect(await call("get_task", { id })).toMatchObject({
      title: "第一项",
      notes: "先提交的备注",
    });
    for (const control of [
      title,
      notes,
      composer.getByRole("button", { name: "所属清单" }),
      composer.getByRole("button", { name: "标签" }),
      composer.getByLabel("计划日期"),
      composer.getByLabel("截止要求"),
      composer.getByLabel("标记重要"),
      composer.getByRole("button", { name: "正在保存…" }),
    ]) {
      await expect(control).toBeDisabled();
    }
  } finally {
    saved.release();
  }
  await expect(title).toBeEnabled();
  await expect(title).toHaveValue("");
  await title.fill("第二项");
  await notes.fill("后提交的备注");
  await title.press("Enter");
  await expect(page.locator(".task-row")).toHaveCount(2);
  await app.restart();
  expect(
    (await call("snapshot")).tasks
      .map(({ title, notes }) => [title, notes])
      .sort(),
  ).toEqual([
    ["第一项", "先提交的备注"],
    ["第二项", "后提交的备注"],
  ]);
});

test("详情的迟到保存回执保留此后打开的草稿，包括同一任务", async ({ app }) => {
  const { page, call } = app;
  const {
    tasks: [first, second],
  } = await call("create_tasks", {
    tasks: [{ title: "详情 A" }, { title: "详情 B" }],
  });
  await page.reload();
  const row = (task) =>
    page.locator(".task-content").filter({ hasText: task.title });
  const dialog = page.getByRole("dialog");
  const notes = dialog.getByLabel("备注");
  const toast = page.getByRole("status").filter({ hasText: "本机已保存" });
  for (const nextTask of [second, first]) {
    await row(first).click();
    const submitted = "已提交 · " + nextTask.title;
    await notes.fill(submitted);
    const pending = app.holdNextReply("save_task");
    const unsaved = "未提交 · " + nextTask.title;
    try {
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await pending.received;
      await dialog.getByRole("button", { name: "关闭", exact: true }).click();
      await row(nextTask).click();
      await expect(dialog.getByLabel("任务标题")).toHaveValue(nextTask.title);
      await notes.fill(unsaved);
      await expect(toast).toHaveCount(0);
    } finally {
      pending.release();
    }
    await expect(toast).toBeVisible();
    await expect(notes).toHaveValue(unsaved);
    expect((await call("get_task", { id: first.id })).notes).toBe(submitted);
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect((await call("get_task", { id: nextTask.id })).notes).toBe(unsaved);
  }
});
