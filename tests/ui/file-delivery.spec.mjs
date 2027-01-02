import { test, expect, jump } from "./fixture.mjs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const save = (p) => button(p, "保存 JSON…");
const box = (p) => p.locator(".export-panel");
const status = (p) => box(p).getByRole("status");
async function preview(p, completed = true) {
  await p.getByLabel("包含已完成任务").setChecked(completed);
  await button(p, "预览范围").click();
  await expect(save(p)).toBeEnabled();
}
async function setup(app) {
  const { call, page } = app;
  const {
    tasks: [keep, exclude],
  } = await call("create_tasks", {
    tasks: [{ title: "保留" }, { title: "不要分享" }],
  });
  await call("set_task_completed", { id: exclude.id, completed: true });
  await page.reload();
  await jump(page, "data");
  await preview(page);
  return { keep, exclude };
}
async function fileIds(path) {
  return JSON.parse(await readFile(path, "utf8"))
    .tasks.map((t) => t.id)
    .sort();
}
async function write(app, p) {
  const done = app.observeReply("file_export", () => true, p);
  await save(p).click();
  await done;
}
for (const phase of ["许可回程", "请求送达前", "已落盘", "另一窗口"]) {
  test("同一文件不能被在途旧决定覆盖 · " + phase, async ({ app }) => {
    const { page, files, directory } = app;
    const second = phase === "另一窗口" ? await app.openWindow() : page;
    const { keep, exclude } = await setup(app);
    const path = (files.save = join(directory, "交付.json"));
    await writeFile(path, "原始内容");
    const reserved = phase === "许可回程",
      written = phase === "已落盘";
    const gate = reserved
      ? app.holdNextReply("reserve_action")
      : written
        ? app.holdNextReply("file_export")
        : app.holdNextRequest("file_export");
    try {
      await save(page).click();
      await gate.received;
      if (second === page) await jump(page, "all");
      await jump(second, "data");
      await preview(second, false);
      await save(second).click();
      await expect(box(second).getByRole("alert")).toContainText(
        "此文件仍有保存操作",
      );
      expect(app.requests("file_export", second)).toHaveLength(
        second === page && !reserved ? 1 : 0,
      );
      if (written)
        expect(await fileIds(path)).toEqual([keep.id, exclude.id].sort());
      else expect(await readFile(path, "utf8")).toBe("原始内容");
    } finally {
      gate.release();
    }
    await gate.delivered;
    await expect(status(page)).toContainText("已导出 2 项任务");
    if (second === page)
      await expect(box(page).getByRole("alert")).toHaveCount(0);
    expect(await fileIds(path)).toEqual([keep.id, exclude.id].sort());
    await write(app, second);
    await expect(status(second)).toContainText("已导出 1 项任务");
    expect(await fileIds(path)).toEqual([keep.id]);
    if (second !== page) await second.close();
  });
}

test("两个文件交错写入，较新路径保留反馈，较旧结果未知仍能核对", async ({
  app,
}) => {
  const { page: p, directory, files } = app;
  const { keep, exclude } = await setup(app);
  const first = (files.save = join(directory, "甲  文件.json")),
    second = join(directory, "乙.json");
  await p.evaluate(() => {
    const prior = window.listcoveTestTransport;
    window.listcoveTestTransport = async (cmd, args) => {
      const value = await prior(cmd, args);
      if (
        cmd === "dispatch" &&
        args.op === "file_export" &&
        args.input.include_completed
      )
        value.result = null;
      return value;
    };
  });
  const gate = app.holdNextRequest("file_export");
  try {
    await save(p).click();
    await gate.received;
    await jump(p, "all");
    await jump(p, "data");
    await preview(p, false);
    files.save = second;
    await write(app, p);
    await expect(status(p)).toContainText(second);
  } finally {
    gate.release();
  }
  await gate.delivered;
  const warning = box(p).getByRole("alert");
  await expect(warning).toContainText("暂未收到保存结果");
  expect(await warning.innerText()).toContain(first);
  await expect(status(p)).toContainText(second);
  expect(await fileIds(first)).toEqual([keep.id, exclude.id].sort());
  expect(await fileIds(second)).toEqual([keep.id]);
  await p.setViewportSize({ width: 340, height: 360 });
  const dismiss = button(p, "收起核对提示");
  await expect(dismiss).toHaveAccessibleDescription(/甲 +文件.json/);
  expect(
    await warning.evaluate(
      (el) =>
        el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth,
    ),
  ).toBe(true);
  await dismiss.press("Enter");
  await expect(
    box(p).getByRole("combobox", { name: "范围", exact: true }),
  ).toBeFocused();
  await expect(warning).toHaveCount(0);
  expect(app.requests("file_export")).toHaveLength(2);
});
test("导出丢回执后重选、取消、切页、重新预览均不能清除核对路径", async ({
  app,
}) => {
  const { page: p, files, directory } = app;
  const { keep } = await setup(app);
  const path = (files.save = join(directory, "结果  A.json"));
  const dropped = app.dropNextReply("file_export");
  await save(p).click();
  await dropped;
  const alert = box(p).getByRole("alert");
  await expect(alert).toContainText("暂未收到保存结果");
  await preview(p, false);
  await expect(alert).toContainText(path);
  files.save = null;
  await save(p).click();
  await expect(save(p)).toBeEnabled();
  await jump(p, "settings");
  await jump(p, "data");
  await expect(alert).toContainText(path);
  expect(app.requests("file_export")).toHaveLength(1);
  expect(await fileIds(path)).toHaveLength(2);
  files.save = path;
  await preview(p, false);
  await write(app, p);
  expect(await fileIds(path)).toEqual([keep.id]);
  await expect(alert).toHaveCount(0);
});
for (const unknown of [false, true]) {
  test(
    "备份回执交付前切页又取消另一选择器 · " + (unknown ? "未知" : "成功"),
    async ({ app }) => {
      const { page: p, files, directory, call } = app;
      const { keep } = await setup(app);
      const path = (files.save = join(directory, "实际备份.lcb"));
      if (unknown)
        await p.evaluate(() => {
          const prior = window.listcoveTestTransport;
          window.listcoveTestTransport = async (cmd, args) => {
            const r = await prior(cmd, args);
            if (cmd === "dispatch" && args.op === "backup")
              r.result.sha256 = "";
            return r;
          };
        });
      const gate = app.holdNextReply("backup");
      try {
        await button(p, "创建备份…").click();
        await gate.received;
        await jump(p, "all");
        await jump(p, "data");
        files.open = null;
        await button(p, "选择备份…").click();
        await expect(button(p, "选择备份…")).toBeEnabled();
      } finally {
        gate.release();
      }
      await gate.delivered;
      await expect(
        p
          .getByRole(unknown ? "alert" : "status")
          .filter({ hasText: "实际备份.lcb" }),
      ).toBeVisible();
      if (unknown) {
        await button(p, "收起核对提示").press("Space");
        await expect(button(p, "创建备份…")).toBeFocused();
      }
      expect(app.requests("backup")).toHaveLength(1);
      await app.restart(true);
      await call("restore_backup", { path });
      await app.restart();
      expect((await call("get_task", { id: keep.id })).title).toBe("保留");
    },
  );
}
async function openAttachment(p, id) {
  await p.locator("#task-entry-" + id).click();
  const d = p.getByRole("dialog");
  await d.locator("summary").filter({ hasText: "附件" }).click();
  return d;
}
async function attachment(app) {
  const { page: p, call, directory, files } = app;
  const { id } = await call("save_task", { task: { title: "附件归属" } });
  const path = join(directory, "原文.txt");
  await writeFile(path, "附件内容");
  await call("add_attachment", { id, path });
  await p.reload();
  const d = await openAttachment(p, id);
  const output = (files.save = join(directory, "副本  B.txt"));
  return { id, d, output };
}
async function selectedText(locator) {
  return locator.evaluate((el) => {
    const range = document.createRange(),
      selection = getSelection();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    const text = selection.toString();
    selection.removeAllRanges();
    return text;
  });
}
for (const unknown of [false, true]) {
  test(
    "另存后关闭重开原详情，保留结果且不串到另一任务 · " +
      (unknown ? "未知" : "成功"),
    async ({ app }) => {
      const { page: p, call } = app;
      const other = await call("save_task", { task: { title: "无关" } });
      const { d, id, output } = await attachment(app);
      if (unknown)
        await p.evaluate(() => {
          const prior = window.listcoveTestTransport;
          window.listcoveTestTransport = async (cmd, args) => {
            const r = await prior(cmd, args);
            if (cmd === "dispatch" && args.op === "file_attachment")
              r.result = null;
            return r;
          };
        });
      const gate = app.holdNextReply("file_attachment");
      try {
        await button(d, "保存附件副本").click();
        await gate.received;
        await p.keyboard.press("Escape");
        await expect(d).not.toBeVisible();
        await p.locator("#task-entry-" + other.id).click();
      } finally {
        gate.release();
      }
      await gate.delivered;
      await expect(d).not.toContainText(/文件已保存|暂未收到保存结果/);
      await p.keyboard.press("Escape");
      await expect(d).not.toBeVisible();
      await openAttachment(p, id);
      if (unknown) {
        const alert = d.getByRole("alert");
        await expect(alert).toContainText("暂未收到保存结果");
        expect(await selectedText(alert)).toContain(output);
        await button(d, "收起核对提示").press("Enter");
        await expect(
          d.locator("summary").filter({ hasText: "附件" }),
        ).toBeFocused();
      } else await expect(d.getByRole("status")).toContainText("文件已保存");
      expect(await readFile(output, "utf8")).toBe("附件内容");
      expect(app.requests("file_attachment")).toHaveLength(1);
    },
  );
}
test("附件另存与 JSON 共用目标保护，结束后可明确覆盖", async ({ app }) => {
  const { page: p } = app;
  const { d, id, output } = await attachment(app);
  const gate = app.holdNextRequest("file_attachment");
  try {
    await button(d, "保存附件副本").click();
    await gate.received;
    await p.keyboard.press("Escape");
    await expect(d).not.toBeVisible();
    await jump(p, "data");
    await preview(p);
    await save(p).click();
    await expect(box(p).getByRole("alert")).toContainText("此文件仍有保存操作");
    expect(app.requests("file_export")).toHaveLength(0);
  } finally {
    gate.release();
  }
  await gate.delivered;
  expect(await readFile(output, "utf8")).toBe("附件内容");
  await expect(box(p).getByRole("alert")).toHaveCount(0);
  await write(app, p);
  expect(await fileIds(output)).toEqual([id]);
});

test("首次发令失联后核销许可，晚到的原命令不能覆盖新文件", async ({ app }) => {
  const { page: p, directory, files } = app;
  const { keep } = await setup(app);
  const path = (files.save = join(directory, "核销.json"));
  await writeFile(path, "原文件");
  await p.evaluate(() => {
    const original = window.listcoveTestTransport;
    window.listcoveTestTransport = async (cmd, args) => {
      if (cmd === "dispatch" && args.op === "file_export") {
        window.deliverOld = () => original(cmd, args);
        window.listcoveTestTransport = original;
        throw Error("lost_contact");
      }
      return original(cmd, args);
    };
  });
  await save(p).click();
  await expect(box(p).getByRole("alert")).toContainText("暂未收到保存结果");
  expect(await readFile(path, "utf8")).toBe("原文件");
  expect(app.requests("retire_action")).toHaveLength(1);
  await preview(p, false);
  await write(app, p);
  await expect(status(p)).toContainText(path);
  expect(await p.evaluate(() => window.deliverOld())).toMatchObject({
    refused: "action_expired",
  });
  expect(await fileIds(path)).toEqual([keep.id]);
});
test("附件明确拒绝在关闭详情后仍可见，更换目标后保存到正确路径", async ({
  app,
}) => {
  const { page: p, directory, files } = app;
  const { d, id, output } = await attachment(app);
  const invalid = (files.save = join(directory, "missing", "无效.txt"));
  const gate = app.holdNextRequest("file_attachment");
  try {
    await button(d, "保存附件副本").click();
    await gate.received;
    await p.keyboard.press("Escape");
    await expect(d).not.toBeVisible();
    await openAttachment(p, id);
  } finally {
    gate.release();
  }
  await expect(gate.delivered).rejects.toThrow();
  const alert = d.getByRole("alert");
  await expect(alert).toContainText("保存时出错");
  expect(await selectedText(alert)).toContain(invalid);
  files.save = output;
  await button(d, "保存附件副本").click();
  await expect(d.getByRole("status")).toContainText("文件已保存");
  expect(await selectedText(d.getByRole("status"))).toContain(output);
  await expect(alert).toHaveCount(0);
  expect(await readFile(output, "utf8")).toBe("附件内容");
});
for (const shared of [true, false]) {
  test(
    "两窗口选文件后旧许可请求迟到 · " +
      (shared ? "同一路径保留较新范围" : "不同路径分别保存"),
    async ({ app }) => {
      const { page: p, files, directory } = app;
      const second = await app.openWindow();
      const { keep, exclude } = await setup(app);
      const path = (files.save = join(directory, "较早.json")),
        other = shared ? path : join(directory, "另一份.json");
      const old = app.holdNextRequest("reserve_action");
      try {
        await save(p).click();
        await old.received;
        await jump(second, "data");
        await preview(second, false);
        files.save = other;
        await write(app, second);
        expect(await fileIds(other)).toEqual([keep.id]);
      } finally {
        old.release();
      }
      if (shared) {
        await expect(old.delivered).rejects.toThrow("output_changed");
        await expect(box(p).getByRole("alert")).toContainText(
          "此文件已有新的保存操作",
        );
        expect(app.requests("file_export")).toHaveLength(0);
        expect(await fileIds(path)).toEqual([keep.id]);
        await expect(save(p)).toBeEnabled();
        await write(app, p);
      } else await old.delivered;
      await expect(status(p)).toContainText("已导出 2");
      expect(await fileIds(path)).toEqual([keep.id, exclude.id].sort());
      expect(app.requests("file_export")).toHaveLength(1);
      if (!shared) expect(await fileIds(other)).toEqual([keep.id]);
      await second.close();
    },
  );
}

for (const restored of [false, true]) {
  test(
    "已落盘后旧窗口的异常回执不能泄露路径 · " +
      (restored ? "原工作区换写入者" : "切换工作区"),
    async ({ app }) => {
      const { call, directory, files } = app;
      const { id } = await call("save_task", { task: { title: "原有工作" } });
      const backup = join(directory, "writer.lcb");
      if (restored) await call("backup", { path: backup });
      const owner = await app.owner();
      const page = await app.openWindow();
      try {
        await jump(page, "data");
        await preview(page);
        const original = (files.save = join(directory, "原库私有路径.json"));
        await page.evaluate(() => {
          const transport = window.listcoveTestTransport;
          window.listcoveTestTransport = async (cmd, args) => {
            const reply = await transport(cmd, args);
            if (cmd === "dispatch" && args.op === "file_export") {
              window.listcoveTestTransport = transport;
              reply.result = null;
            }
            return reply;
          };
        });
        const late = app.holdNextReply("file_export", () => true, page);
        try {
          await save(page).click();
          await late.received;
          expect(await fileIds(original)).toEqual([id]);
          await app.restart(true, { keepOtherWindows: true });
          if (restored) await call("restore_backup", { path: backup });
          const next = await app.owner();
          expect(next.expected_writer_id).not.toBe(owner.expected_writer_id);
          expect(
            next.expected_workspace_id === owner.expected_workspace_id,
          ).toBe(restored);
          const read = app.observeReply("workspace_meta", () => true, page);
          await app.notify(page);
          await read;
          await expect(save(page)).toHaveCount(0);
        } finally {
          late.release();
        }
        await late.delivered;
        const newer = (files.save = join(directory, "本次写出.json"));
        await preview(page);
        await write(app, page);
        await expect(status(page)).toContainText(newer);
        await expect(box(page)).not.toContainText("原库私有路径");
        expect(await fileIds(newer)).toEqual(restored ? [id] : []);
        expect(app.requests("file_export", page)).toHaveLength(2);
      } finally {
        await page.close();
      }
    },
  );
}

// Observe intermediate DOM commits too. The final text alone misses a
// successful receipt announced alongside the same operation's busy state.
for (const action of ["创建备份", "另存附件", "步骤草稿下另存附件"]) {
  test(action + "的进度与结果不会同时播报", async ({ app }) => {
    const { page: p, files, directory } = app;
    const backup = action === "创建备份",
      draft = action.startsWith("步骤");
    const path = backup
      ? join(directory, "验收备份.lcb")
      : (await attachment(app)).output;
    const task = backup ? (await setup(app)).keep : null;
    files.save = path;
    const panel = backup
      ? p.locator("fieldset").filter({
          has: p.getByRole("heading", {
            name: "完整备份与恢复",
            exact: true,
          }),
        })
      : p.getByRole("dialog");
    if (draft) {
      await panel.locator("summary").filter({ hasText: "任务步骤" }).click();
      await panel.getByLabel("步骤名称").fill("等保存后继续");
    }
    const start = button(panel, backup ? "创建备份…" : "保存附件副本");
    const gate = app.holdNextReply(backup ? "backup" : "file_attachment");
    const track = await panel.evaluateHandle((el) => {
      const collisions = [];
      const observer = new MutationObserver(() => {
        const status = Array.from(
          el.querySelectorAll('[role="status"]'),
          (p) => p.innerText,
        );
        // An independent draft may have its own guidance. Only compare
        // announcements of this save and its duplicated progress.
        const saving = status.filter((s) =>
          /正在处理，请稍候|正在等待本次操作结果|正在创建备份|已保存完整备份|文件已保存/.test(
            s,
          ),
        );
        if (saving.length > 1) collisions.push(saving);
      });
      observer.observe(el, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["role"],
      });
      return () => {
        observer.disconnect();
        return collisions;
      };
    });
    try {
      await start.click();
      await gate.received;
      await expect(start).toBeDisabled();
      await expect(
        panel.getByRole("status").filter({
          hasText: backup ? "正在创建备份" : "正在等待本次操作结果",
        }),
      ).toHaveCount(1);
    } finally {
      gate.release();
    }
    await gate.delivered;
    await expect(start).toBeEnabled();
    await expect(
      panel.getByRole("status").filter({ hasText: path }),
    ).toHaveCount(1);
    expect(app.requests(backup ? "backup" : "file_attachment")).toHaveLength(1);
    if (draft) {
      await expect(
        panel.getByRole("status").filter({ hasText: "步骤尚未保存" }),
      ).toBeVisible();
      await expect(panel.getByLabel("步骤名称")).toHaveValue("等保存后继续");
    }
    expect(await track.evaluate((f) => f())).toEqual([]);
    if (backup) {
      await app.restart(true);
      await app.call("restore_backup", { path });
      await app.restart();
      await jump(p, "all");
      await expect(p.locator("#task-entry-" + task.id)).toContainText("保留");
    } else expect(await readFile(path, "utf8")).toBe("附件内容");
  });
}

// An older decision still needs its own outcome even if a newer message
// was correct and both files on disk contain exactly the requested rows.
const outcomes = ["成功", "拒绝", "未知"];
for (const [i, first] of outcomes.entries())
  for (const [j, second] of outcomes.entries()) {
    const newerFirst = (i + j) % 2 === 1 || i === j;
    test(`逐笔交付 · 甲${first}乙${second} · ${newerFirst ? "乙" : "甲"}先返回`, async ({
      app,
    }) => {
      const { page: p, files, directory, workspace } = app;
      const { keep, exclude } = await setup(app);
      const a = join(first === "拒绝" ? workspace : directory, "甲  文件.json");
      const b = join(second === "拒绝" ? workspace : directory, "乙.json");
      const lost = [first === "未知" && a, second === "未知" && b].filter(
        Boolean,
      );
      await p.evaluate((paths) => {
        const dispatch = window.listcoveTestTransport;
        window.listcoveTestTransport = async (cmd, args) => {
          const reply = await dispatch(cmd, args);
          if (
            cmd === "dispatch" &&
            args.op === "file_export" &&
            paths.includes(args.input.path)
          )
            reply.result = null;
          return reply;
        };
      }, lost);
      const gates = [];
      async function start(path) {
        await writeFile(path, "原始内容");
        files.save = path;
        const gate = app.holdNextRequest(
          "file_export",
          (req) => req.path === path,
        );
        gates.push(gate);
        await save(p).click();
        await gate.received;
      }
      const entries = [
        [a, first, [keep.id, exclude.id].sort()],
        [b, second, [keep.id]],
      ];
      async function settle(index) {
        const [path, result, ids] = entries[index];
        const gate = gates[index];
        gate.release();
        if (result === "拒绝") {
          await expect(gate.delivered).rejects.toThrow(
            "outside the active workspace",
          );
          expect(await readFile(path, "utf8")).toBe("原始内容");
        } else {
          await gate.delivered;
          expect(await fileIds(path)).toEqual(ids);
        }
        const row = box(p)
          .getByRole(result === "成功" ? "status" : "alert")
          .filter({ hasText: path });
        await expect(row).toContainText(
          result === "成功"
            ? `已导出 ${ids.length} 项任务`
            : result === "拒绝"
              ? "工作区以外"
              : "暂未收到保存结果",
        );
      }
      try {
        await start(a);
        await jump(p, "all");
        await jump(p, "data");
        await preview(p, false);
        await start(b);
        await settle(+newerFirst);
        await settle(+!newerFirst);
        const messages = box(p).locator(".file-result");
        await expect(messages).toHaveCount(2);
        expect(await messages.allInnerTexts()).toEqual([
          expect.stringContaining(b),
          expect.stringContaining(a),
        ]);
        expect(app.requests("file_export").map((x) => x.path)).toEqual([a, b]);
        await preview(p, false);
        await expect(messages).toHaveCount(lost.length);
        const c = (files.save = join(directory, "下一份.json"));
        await write(app, p);
        await expect(status(p)).toContainText(c);
        expect(await fileIds(c)).toEqual([keep.id]);
        for (const path of lost)
          await expect(
            box(p).getByRole("alert").filter({ hasText: path }),
          ).toContainText("暂未收到保存结果");
        expect(app.requests("file_export")).toHaveLength(3);
      } finally {
        for (const gate of gates) gate.release();
      }
    });
  }

test("逐笔交付 · 备份迟到失败与新成功在英文页面分别交付", async ({ app }) => {
  const { page: p, directory, files, call } = app;
  const { keep } = await setup(app);
  const a = (files.save = join(directory, "甲  原件.lcb"));
  const b = join(directory, "乙  存档.lcb");
  await writeFile(a, "原件");
  const first = app.holdNextRequest("backup");
  const second = app.holdNextReply("backup");
  try {
    await button(p, "创建备份…").click();
    await first.received;
    await jump(p, "all");
    await jump(p, "data");
    files.save = b;
    await button(p, "创建备份…").click();
    await second.received;
    await jump(p, "settings");
    await p.getByLabel("界面语言").selectOption("en");
    second.release();
    await second.delivered;
    first.release();
    await expect(first.delivered).rejects.toThrow("choose a new filename");
    await jump(p, "data");
    const success = p.getByRole("status").filter({ hasText: b });
    const failure = p.getByRole("alert").filter({ hasText: a });
    await expect(success).toContainText("Full backup saved");
    await expect(failure).toContainText("Choose a new filename");
    expect(await selectedText(success)).toContain(b);
    expect(await selectedText(failure)).toContain(a);
    expect(app.requests("backup").map((x) => x.path)).toEqual([a, b]);
    expect(await readFile(a, "utf8")).toBe("原件");
    await app.restart(true);
    await call("restore_backup", { path: b });
    await app.restart();
    expect((await call("get_task", { id: keep.id })).title).toBe("保留");
  } finally {
    first.release();
    second.release();
  }
});

for (const op of ["file_export", "file_attachment", "backup"]) {
  test(
    "逐笔交付 · 未知先于许可清理，切换语言后继续核对 · " + op,
    async ({ app }) => {
      const { page: p, directory, files } = app;
      const copy = op === "file_attachment",
        backup = op === "backup";
      const task = copy ? await attachment(app) : (await setup(app)).keep;
      const path = (files.save = copy
        ? task.output
        : join(directory, backup ? "备份  1.lcb" : "导出  1.json"));
      const action = button(
        p,
        copy ? "保存附件副本" : backup ? "创建备份…" : "保存 JSON…",
      );
      const gate = app.holdNextRequest("retire_action");
      const lost = app.dropNextReply(op);
      const alert = p.getByRole("alert").filter({ hasText: path });
      try {
        await action.click();
        await lost;
        await gate.received;
        if (copy) {
          await p.keyboard.press("Escape");
          await expect(task.d).not.toBeVisible();
          await openAttachment(p, task.id);
        }
        await expect(alert).toContainText("暂未收到保存结果");
        await expect(
          p.getByRole("status").filter({
            hasText:
              /正在等待本次操作结果|正在创建备份|已导出|已保存完整备份|文件已保存/,
          }),
        ).toHaveCount(0);
        if (copy) {
          await p.keyboard.press("Escape");
          await expect(task.d).not.toBeVisible();
        }
        await jump(p, "settings");
        await p.getByLabel("界面语言").selectOption("en");
        await jump(p, copy ? "all" : "data");
        if (copy) await p.locator("#task-entry-" + task.id).click();
        await expect(alert).toContainText("Save result unknown");
        expect(await selectedText(alert)).toContain(path);
      } finally {
        gate.release();
      }
      await gate.delivered;
      await expect(alert).toContainText("Save result unknown");
      expect(app.requests(op)).toHaveLength(1);
      expect(app.requests("retire_action")).toHaveLength(1);
      if (copy) expect(await readFile(path, "utf8")).toBe("附件内容");
      else if (backup) {
        await app.restart(true);
        await app.call("restore_backup", { path });
        await app.restart();
        expect((await app.call("get_task", { id: task.id })).title).toBe(
          "保留",
        );
      } else expect(await fileIds(path)).toContain(task.id);
    },
  );

  test(
    "逐笔交付 · 选择前检查失败不误报选择器异常，可直接再试 · " + op,
    async ({ app }) => {
      const { page: p, directory, files } = app;
      const copy = op === "file_attachment",
        backup = op === "backup";
      const task = copy ? await attachment(app) : (await setup(app)).keep;
      const path = (files.save = copy
        ? task.output
        : join(directory, backup ? "存档.lcb" : "导出.json"));
      const action = button(
        p,
        copy ? "保存附件副本" : backup ? "创建备份…" : "保存 JSON…",
      );
      let selected = false;
      files.beforeSave = () => {
        selected = true;
      };
      app.failNextRead("output_checkpoint");
      await action.click();
      await expect(p.getByRole("alert")).toContainText("无法准备保存");
      await expect(p.getByRole("alert")).not.toContainText(
        /无法选择文件|暂未收到保存结果/,
      );
      expect(selected).toBe(false);
      expect(app.requests(op)).toHaveLength(0);
      const done = app.observeReply(op);
      await action.click();
      await done;
      expect(selected).toBe(true);
      expect(app.requests(op)).toHaveLength(1);
      await expect(p.getByRole("alert")).toHaveCount(0);
      if (copy) expect(await readFile(path, "utf8")).toBe("附件内容");
      else if (backup) expect((await readFile(path)).length).toBeGreaterThan(0);
      else {
        expect(await fileIds(path)).toContain(task.id);
        expect(app.requests("preview_export")).toHaveLength(1);
      }
    },
  );
}

test("逐笔交付 · 重复选择在途的甲不擦除乙的有效结果", async ({ app }) => {
  const { page: p, files, directory } = app;
  const { keep, exclude } = await setup(app);
  const a = (files.save = join(directory, "甲.json"));
  const b = join(directory, "乙.json");
  const gate = app.holdNextRequest("file_export");
  try {
    await save(p).click();
    await gate.received;
    await jump(p, "all");
    await jump(p, "data");
    await preview(p, false);
    files.save = b;
    await write(app, p);
    await expect(status(p)).toContainText(b);
    files.save = a;
    await save(p).click();
    const blocked = box(p).getByRole("alert");
    await expect(blocked).toContainText("此文件仍有保存操作");
    await expect(blocked).toContainText(a);
    await expect(status(p)).toContainText(b);
    expect(app.requests("file_export")).toHaveLength(2);
  } finally {
    gate.release();
  }
  await gate.delivered;
  await expect(box(p).getByRole("alert")).toHaveCount(0);
  await expect(status(p)).toHaveCount(2);
  await expect(status(p).first()).toContainText(b);
  await expect(status(p).last()).toContainText(a);
  expect(await fileIds(a)).toEqual([keep.id, exclude.id].sort());
  expect(await fileIds(b)).toEqual([keep.id]);
});

test("逐笔交付 · 导航离场期间到达的已知结果只能在返回后消费", async ({
  app,
}) => {
  const { page: p, directory, files } = app;
  const { keep } = await setup(app);
  const path = (files.save = join(directory, "切换  窗口.json"));
  const gate = app.holdNextReply("file_export");
  try {
    await save(p).click();
    await gate.received;
    // Hold only the transition callback. The app has already made the page
    // inert, but its React panel is still mounted and can receive the reply.
    await p.evaluate(() => {
      const original = document.startViewTransition;
      document.startViewTransition = (commit) => {
        document.startViewTransition = original;
        window.finishExit = commit;
        return { ready: Promise.resolve(), skipTransition() {} };
      };
    });
    await p.locator('[data-nav="settings"]').click();
    await expect(p.locator("main")).toHaveAttribute("inert", "");
  } finally {
    gate.release();
  }
  await gate.delivered;
  await p.evaluate(() => window.finishExit());
  await p.getByLabel("界面语言").selectOption("en");
  await jump(p, "data");
  await expect(status(p)).toContainText("Exported 2 tasks");
  expect(await selectedText(status(p))).toContain(path);
  expect(await fileIds(path)).toContain(keep.id);
  expect(app.requests("file_export")).toHaveLength(1);
});

test("逐笔交付 · 许可核销尚未送达时同目标拒绝，其他目标可用", async ({
  app,
}) => {
  const { page: p, directory, files } = app;
  const { keep } = await setup(app);
  const a = (files.save = join(directory, "原始.json")),
    b = join(directory, "独立.json");
  await writeFile(a, "未覆盖");
  const retire = app.holdNextRequest("retire_action");
  await p.evaluate(() => {
    const original = window.listcoveTestTransport;
    window.listcoveTestTransport = (cmd, args) => {
      if (cmd === "dispatch" && args.op === "file_export") {
        window.listcoveTestTransport = original;
        window.deliverOriginal = () => original(cmd, args);
        throw Error("lost_before_dispatch");
      }
      return original(cmd, args);
    };
  });
  const warning = box(p)
    .getByRole("alert")
    .filter({ hasText: "暂未收到保存结果" });
  try {
    await save(p).click();
    await retire.received;
    await expect(warning).toContainText(a);
    await preview(p, false);
    const refused = app.observeReply("reserve_action");
    await save(p).click();
    await expect(refused).rejects.toThrow("output_pending");
    await expect(
      box(p).getByRole("alert").filter({ hasText: "仍有保存操作" }),
    ).toContainText(a);
    await expect(warning).toContainText(a);
    expect(app.requests("file_export")).toHaveLength(0);
    expect(await readFile(a, "utf8")).toBe("未覆盖");
    files.save = b;
    await write(app, p);
    expect(await fileIds(b)).toEqual([keep.id]);
    await expect(warning).toContainText(a);
  } finally {
    retire.release();
  }
  await retire.delivered;
  expect(await p.evaluate(() => window.deliverOriginal())).toMatchObject({
    refused: "action_expired",
  });
  await expect(warning).toContainText(a);
  expect(await readFile(a, "utf8")).toBe("未覆盖");
  files.save = a;
  await write(app, p);
  await expect(warning).toHaveCount(0);
  expect(await fileIds(a)).toEqual([keep.id]);
  expect(app.requests("file_export").map((x) => x.path)).toEqual([b, a, a]);
});

for (const unknown of [false, true])
  test(
    "逐笔交付 · 关闭附件详情后同路径改存 JSON，旧副本只作历史结果" +
      (unknown ? " · 后次未知" : ""),
    async ({ app }) => {
      const { page: p } = app;
      const { id, d, output } = await attachment(app);
      const gate = app.holdNextReply("file_attachment");
      try {
        await button(d, "保存附件副本").click();
        await gate.received;
        await p.keyboard.press("Escape");
        await expect(d).not.toBeVisible();
        await jump(p, "data");
      } finally {
        gate.release();
      }
      await gate.delivered;
      expect(await readFile(output, "utf8")).toBe("附件内容");
      await preview(p);
      if (unknown) {
        const lost = app.dropNextReply("file_export");
        await save(p).click();
        await lost;
        await expect(box(p).getByRole("alert")).toContainText(
          "暂未收到保存结果",
        );
      } else {
        await write(app, p);
        await expect(status(p)).toContainText(output);
      }
      await jump(p, "all");
      await p.locator("#task-entry-" + id).click();
      await expect(
        d
          .locator("details")
          .filter({ has: p.locator("summary").filter({ hasText: "附件" }) })
          .first(),
      ).not.toHaveAttribute("open", "");
      const result = d.getByRole("status").filter({ hasText: output });
      await expect(result).toContainText(
        unknown ? "同一路径的保存结果未确认" : "此后该路径已另存",
      );
      expect(await fileIds(output)).toEqual([id]);
      expect(app.requests("file_export")).toHaveLength(1);
      expect(app.requests("file_attachment")).toHaveLength(1);
    },
  );

test("回到数据页只露出错误边框，不能当作已交付", async ({ app }) => {
  const { page: p, workspace, files } = app;
  await p.setViewportSize({ width: 1040, height: 360 });
  await p.emulateMedia({ reducedMotion: "reduce" });
  await setup(app);
  files.save = join(workspace, "private.json");
  const gate = app.holdNextRequest("file_export");
  try {
    await save(p).click();
    await gate.received;
    await jump(p, "all");
  } finally {
    gate.release();
  }
  await expect(gate.delivered).rejects.toThrow("outside");
  await jump(p, "data");
  const msg = box(p).getByRole("alert");
  await expect(msg).toContainText(files.save);
  // Fit the same layout to the visible border without showing either line.
  await msg.evaluate((node) => {
    const main = node.closest("main");
    main.scrollTop +=
      node.getBoundingClientRect().top -
      main.getBoundingClientRect().bottom +
      4;
  });
  await expect(msg).toBeInViewport();
  await expect(msg.locator("span")).not.toBeInViewport();
  await jump(p, "all");
  await jump(p, "data");
  await expect(msg).toContainText(files.save);
  await msg.scrollIntoViewIfNeeded();
  await expect(msg.locator("bdi")).toBeInViewport({ ratio: 1 });
  await jump(p, "all");
  await jump(p, "data");
  await expect(msg).toHaveCount(0);
});

for (const samePanel of [false, true])
  test(
    "旧导出晚到不把用户新聚焦的" +
      (samePanel ? "导出范围" : "备份入口") +
      "滚出视口",
    async ({ app }) => {
      const { page: p, files, directory } = app;
      await p.emulateMedia({ reducedMotion: "reduce" });
      await p.setViewportSize({ width: 1040, height: 360 });
      const { keep, exclude } = await setup(app);
      files.save = join(directory, "valid.json");
      const gate = app.holdNextReply("file_export");
      const focused = samePanel
        ? box(p).getByRole("combobox", { name: "范围", exact: true })
        : button(p, "创建备份…");
      try {
        await save(p).click();
        await gate.received;
        await jump(p, "all");
        await jump(p, "data");
        if (samePanel) {
          await focused.selectOption("filter");
          await preview(p, false);
        }
        await focused.focus();
        await expect(focused).toBeInViewport();
      } finally {
        gate.release();
      }
      await gate.delivered;
      await expect(status(p)).toContainText(files.save);
      await expect(focused).toBeFocused();
      await expect(focused).toBeInViewport({ ratio: 1 });
      expect(await fileIds(files.save)).toEqual([keep.id, exclude.id].sort());
      if (samePanel) {
        await expect(focused).toHaveValue("filter");
        const next = (files.save = join(directory, "current.json"));
        await write(app, p);
        expect(await fileIds(next)).toEqual([keep.id]);
        expect(app.requests("file_export")).toHaveLength(2);
      }
    },
  );

// Native dialogs do not necessarily hide the WebView. Keep the second
// picker open across the first refusal and a complete observation cycle.
for (const savePicker of [true, false])
  test(
    "逐笔交付 · " +
      (savePicker ? "另存" : "打开") +
      "选择器遮挡时不能消费上一笔失败",
    async ({ app }) => {
      const { page: p, files, workspace, directory, call } = app;
      const { keep } = await setup(app);
      const op = savePicker ? "file_export" : "backup";
      const earlier = (files.save = join(
        savePicker ? workspace : directory,
        "旧  目标",
      ));
      await writeFile(earlier, "旧文件");
      const later = join(directory, savePicker ? "新目标.json" : "备份.lcb");
      if (!savePicker) {
        await call("backup", { path: later });
        await app.restart(true);
        await jump(p, "data");
      }
      const hold = app.holdNextRequest(op);
      const failure = p.getByRole("alert").filter({ hasText: earlier });
      try {
        await (savePicker ? save(p) : button(p, "创建备份…")).click();
        await hold.received;
        await jump(p, "all");
        await jump(p, "data");
        if (savePicker) {
          await preview(p, false);
          files.save = later;
        } else {
          files.open = later;
        }
        await p.evaluate(() => {
          const dispatch = window.listcoveTestTransport;
          window.listcoveTestTransport = async (cmd, args) => {
            if (cmd.startsWith("plugin:dialog|")) {
              window.listcoveTestTransport = dispatch;
              await new Promise((resolve) => {
                window.releasePicker = resolve;
              });
            }
            return dispatch(cmd, args);
          };
        });
        await (savePicker ? save(p) : button(p, "选择备份…")).click();
        await p.waitForFunction(
          () => typeof window.releasePicker === "function",
        );
        hold.release();
        await expect(hold.delivered).rejects.toThrow(
          savePicker ? "outside" : "choose a new filename",
        );
        await expect(failure).toContainText(
          savePicker ? "工作区以外" : "新的文件名",
        );
        await failure.scrollIntoViewIfNeeded();
        await expect(failure.locator("bdi")).toBeInViewport({ ratio: 1 });
        await p.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
      } finally {
        hold.release();
        await p.evaluate(() => window.releasePicker?.());
      }
      if (savePicker) {
        await expect(status(p)).toContainText(later);
        expect(await fileIds(later)).toEqual([keep.id]);
        expect(app.requests(op)).toHaveLength(2);
      } else {
        await expect(button(p, "恢复到本机")).toBeEnabled();
        expect(app.requests("preview_backup")).toHaveLength(1);
        expect(app.requests("restore_backup")).toHaveLength(0);
      }
      await expect(failure).toContainText(earlier);
      expect(await readFile(earlier, "utf8")).toBe("旧文件");
      await failure.scrollIntoViewIfNeeded();
      await expect(failure.locator("bdi")).toBeInViewport({ ratio: 1 });
      await jump(p, "all");
      await jump(p, "data");
      await expect(failure).toHaveCount(0);
    },
  );
