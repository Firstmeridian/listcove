import { createHash } from "node:crypto";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { test, expect, jump } from "./fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const combo = (root, name) => root.getByRole("combobox", { name, exact: true });
const exporter = (page) =>
  page.locator("main fieldset").filter({ has: button(page, "预览范围") });
const save = (page) => button(page, "保存 JSON…");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const signals = async (root) => ({
  text: await root.innerText(),
  aria: await root.ariaSnapshot(),
});

async function showData(page, value = "selected") {
  await jump(page, "data");
  const scope = combo(page, "范围");
  await expect(scope).toHaveValue("all");
  await scope.selectOption(value);
}

async function select(app, ...rows) {
  const { page } = app;
  const section = page.locator(".task-section");
  await button(section, "选择").click();
  for (const { id } of rows) {
    const checked = app.observeReply("check_task_selection");
    const box = page
      .locator("#task-entry-" + id)
      .locator("..")
      .getByRole("checkbox", { name: /选择任务/ });
    await box.check();
    await checked;
    await expect(box).toBeEnabled();
    await expect(box).toBeChecked();
  }
  await button(section, "完成选择").click();
}

async function refresh(app) {
  const read = app.observeReply("workspace_meta");
  await app.notify();
  return read;
}

async function preview(page, inspect = false) {
  await button(page, "预览范围").click();
  await expect(save(page)).toBeEnabled();
  if (inspect) {
    const area = exporter(page);
    const details = area.locator(".technical");
    await expect(details.locator("code").last()).not.toBeVisible();
    await details.locator("summary").click();
    await expect(details.locator("code").last()).toBeVisible();
  }
  return signals(exporter(page));
}

async function write(app, name) {
  const { page, files, directory } = app;
  files.save = join(directory, name + ".json");
  const done = app.observeReply("file_export");
  await save(page).click();
  await done;
  const raw = await readFile(files.save, "utf8");
  return { doc: JSON.parse(raw), raw };
}

for (const mode of ["完成状态", "回收站", "包含已完成", "仅改范围外"]) {
  test("相同数量也能核对实际导出内容 · " + mode, async ({ app }) => {
    const { page, call, directory } = app;
    const trash = mode === "回收站",
      include = mode === "包含已完成",
      same = mode === "仅改范围外";
    const {
      tasks: [a, b, c],
    } = await call("create_tasks", {
      tasks: [
        { title: "内部核对", notes: "正文甲", planned_date: "2026-12-20" },
        { title: "外部核对", notes: "正文乙", due: { date: "2026-12-21" } },
        { title: "范围外" },
      ],
    });
    for (const row of [a, b, c]) {
      const path = join(directory, row.title + ".dat");
      await writeFile(path, row.title);
      await call("add_attachment", { id: row.id, path });
    }
    await page.reload();
    await select(app, a, b);
    const change = ({ id }, flag) =>
      trash
        ? call(flag ? "delete_task" : "restore_task", { id })
        : call("set_task_completed", { id, completed: flag });
    await change(b, true);
    await refresh(app);
    await showData(page);
    if (!include)
      await page.getByRole("checkbox", { name: "包含已完成任务" }).uncheck();
    await page.getByRole("checkbox", { name: "包含附件", exact: true }).check();
    const before = await preview(page);
    const first = await write(app, "第一批");
    if (same) await call("update_task", { id: c.id, notes: "无关修改" });
    else {
      await change(b, false);
      await change(a, true);
    }
    await refresh(app);
    await expect(save(page)).toHaveCount(0);
    const after = await preview(page);
    const second = await write(app, "第二批");
    for (const [stamp, members, excluded] of [
      [first, include ? [a, b] : [a], b],
      [second, include ? [a, b] : same ? [a] : [b], same ? b : a],
    ]) {
      const { doc, raw } = stamp;
      expect(doc.scope.ids).toEqual([a.id, b.id]);
      expect(doc.tasks.map((t) => [t.id, t.notes]).sort()).toEqual(
        members.map((t) => [t.id, t.notes]).sort(),
      );
      expect(Object.keys(doc.files).sort()).toEqual(
        members.map((t) => digest(t.title)).sort(),
      );
      for (const t of members)
        expect(
          Buffer.from(doc.files[digest(t.title)], "base64").toString(),
        ).toBe(t.title);
      expect(raw).not.toContain(c.title);
      if (!include) {
        expect(raw).not.toContain(excluded.title);
        expect(raw).not.toContain(excluded.notes);
      }
    }
    expect(app.requests("file_export")).toHaveLength(2);
    for (const key of ["text", "aria"]) {
      if (same) expect(after[key]).toBe(before[key]);
      else expect(after[key]).not.toBe(before[key]);
      for (const signal of [before[key], after[key]]) {
        for (const value of [
          a.title,
          b.title,
          "2026-12-20",
          "2026-12-21",
          trash ? "回收站" : "已完成",
        ])
          expect(signal).toContain(value);
        expect(signal).not.toContain(c.title);
      }
      if (!same) expect(after[key]).toContain("更新 2 项");
    }
    const panel = exporter(page);
    await expect(panel.locator(".export-count")).toContainText(
      "排除 " + (include ? 0 : 1) + " 项",
    );
    for (const row of [a, b]) {
      const included = include || (same ? row === a : row === b);
      const line = panel.locator('[data-member="' + row.id + '"]');
      await expect(line).toContainText(
        included ? "将导出" : "排除 · " + (trash ? "回收站" : "已完成"),
      );
      if (included) await expect(line).toContainText(digest(row.title));
      else await expect(line).not.toContainText("SHA-256");
    }
  });
}

for (const when of ["选择路径中", "宿主写入前"]) {
  for (const change of ["改题并移单", "分组改名", "同名等长文件", "其他任务"]) {
    test(
      "旧导出失效后按最新明细保存一次 · " + when + " · " + change,
      async ({ app }) => {
        const { page, files, directory, call } = app;
        const group = await call("create_group", { name: "甲组" });
        const group2 = await call("create_group", { name: "乙组" });
        const list = await call("create_list", {
          name: "台账",
          group_id: group.id,
        });
        const list2 = await call("create_list", {
          name: "台账",
          group_id: group2.id,
        });
        const {
          tasks: [row, other],
        } = await call("create_tasks", {
          tasks: [
            { title: "明细甲", list_id: list.id, notes: "一笔" },
            { title: "排除任务", list_id: list2.id },
          ],
        });
        const path = join(directory, "附件.dat"),
          id = row.id;
        await writeFile(path, "内容甲");
        const file = await call("add_attachment", { id, path });
        await page.reload();
        await select(app, row);
        await showData(page);
        await page
          .getByRole("checkbox", { name: "包含附件", exact: true })
          .check();
        const before = await preview(page, true);
        files.save = join(directory, "原文件.json");
        await writeFile(files.save, "原字节");
        const host = when === "宿主写入前";
        const gate = host ? app.holdNextRequest("file_export") : null;
        const moved = change === "改题并移单",
          groupName = change === "分组改名",
          bytes = change === "同名等长文件",
          same = change === "其他任务";
        const alter = async () => {
          if (moved)
            await call("update_task", {
              id,
              title: "明细乙",
              list_id: list2.id,
            });
          else if (groupName)
            await call("rename_group", { id: group.id, name: "更名后" });
          else if (bytes) {
            await call("remove_attachment", {
              id,
              attachment_id: file.attachments[0].id,
            });
            await writeFile(path, "内容乙");
            await call("add_attachment", { id, path });
          } else await call("update_task", { id: other.id, notes: "新备注" });
        };
        if (!host)
          files.beforeSave = async () => {
            await alter();
            await refresh(app);
            await expect(save(page)).toHaveCount(0);
          };
        await save(page).click();
        if (gate) {
          await gate.received;
          try {
            await alter();
          } finally {
            gate.release();
          }
          await expect(gate.delivered).rejects.toThrow(
            "workspace changed since preview",
          );
        }
        await expect(
          page.getByRole("alert").filter({ hasText: "重新预览" }),
        ).toBeVisible();
        expect(await readFile(files.save, "utf8")).toBe("原字节");
        expect(app.requests("file_export")).toHaveLength(host ? 1 : 0);
        const after = await preview(page, true);
        const { doc } = await write(app, "原文件");
        expect(app.requests("file_export")).toHaveLength(host ? 2 : 1);
        const title = moved ? "明细乙" : row.title;
        const owner = moved ? "乙组" : groupName ? "更名后" : "甲组";
        const body = bytes ? "内容乙" : "内容甲";
        expect(doc.tasks).toMatchObject([
          { id, title, notes: "一笔", list_id: moved ? list2.id : list.id },
        ]);
        expect(doc.groups.map((g) => g.name)).toEqual([owner]);
        expect(Object.keys(doc.files)).toEqual([digest(body)]);
        expect(Buffer.from(doc.files[digest(body)], "base64").toString()).toBe(
          body,
        );
        for (const key of ["text", "aria"]) {
          if (same) expect(after[key]).toEqual(before[key]);
          else {
            expect(after[key]).not.toEqual(before[key]);
            expect(after[key]).toContain(bytes ? "附件已变化" : "归属已变化");
          }
          for (const fact of [owner, title, "附件.dat", digest(body)])
            expect(after[key]).toContain(fact);
          expect(after[key]).not.toContain("排除任务");
        }
      },
    );
  }
}

test("跨清单选择保留可见总数，同题逐项移出或清空后旧预览不可再用", async ({
  app,
}) => {
  const { page, call } = app;
  const a = await call("create_list", { name: "私人" });
  const b = await call("create_list", { name: "工作" });
  const {
    tasks: [first, second],
  } = await call("create_tasks", {
    tasks: [
      { title: "核对", notes: "私人文档", list_id: a.id },
      { title: "核对", notes: "工作文档", list_id: b.id },
    ],
  });
  await page.reload();
  await jump(page, "list/" + a.id);
  await select(app, first);
  const choices = page.locator(".chosen-tasks"),
    toggle = choices.locator(":scope > summary");
  const visible = await page.locator("main").innerText();
  await showData(page);
  await preview(page);
  expect((await write(app, "个人")).doc.scope.ids).toEqual([first.id]);
  await jump(page, "list/" + b.id);
  await select(app, second);
  const joined = await page.locator("main").innerText();
  await showData(page);
  await preview(page);
  const accumulated = await write(app, "合并");
  expect(accumulated.doc.scope.ids).toEqual([first.id, second.id]);
  expect(accumulated.doc.tasks.map((x) => x.notes).sort()).toEqual(
    ["私人文档", "工作文档"].sort(),
  );
  expect(visible).toContain("已勾选 1 项");
  expect(joined).toContain("已勾选 2 项");
  await expect(toggle).toContainText("已勾选 2 项");
  await expect(choices.locator("li")).toHaveCount(0);
  await toggle.press("Enter");
  const line = choices.locator('[data-member="' + first.id + '"]');
  await expect(line).toContainText("私人");
  await expect(
    choices.locator('[data-member="' + second.id + '"]'),
  ).toContainText("工作");
  await expect(line.getByRole("button")).toHaveAccessibleName(
    /移出选择 核对.*私人/,
  );
  await expect(choices.locator("li .inline code")).toHaveCount(0);
  for (const disclosure of await choices.locator("li .technical summary").all())
    await disclosure.click();
  const codes = await choices.locator("li code").allInnerTexts();
  expect(codes.sort()).toEqual(
    [first.id, second.id].map((id) => "任务 ID " + id).sort(),
  );
  expect(new Set(codes).size).toBe(2);
  const reads = app.requests("preview_export").length;
  await line.getByRole("button", { name: /移出选择 核对/ }).click();
  await expect(choices.locator("li")).toHaveCount(1);
  await expect(save(page)).toHaveCount(0);
  expect(app.requests("preview_export")).toHaveLength(reads);
  await preview(page);
  await expect(exporter(page)).toContainText("移出 1 项");
  const next = await write(app, "工作");
  expect(next.doc.scope.ids).toEqual([second.id]);
  expect(next.doc.tasks).toMatchObject([{ id: second.id, notes: "工作文档" }]);
  expect(next.raw).not.toContain("私人文档");
  await button(choices, "清空选择").click();
  await expect(choices).toHaveCount(0);
  await expect(save(page)).toHaveCount(0);
  await expect(button(page, "预览范围")).toBeDisabled();
  await jump(page, "all");
  await button(page, "选择").click();
  await expect(
    page
      .getByRole("checkbox", { name: /选择任务/ })
      .and(page.locator(":checked")),
  ).toHaveCount(0);
  expect(app.requests("file_export")).toHaveLength(3);
});

for (const mode of ["旧成功", "旧拒绝"]) {
  test(
    "清空再勾选同一任务，迟到的" + mode + "不覆盖本次选择",
    async ({ app }) => {
      const { page, call } = app;
      const row = await call("save_task", { task: { title: "再勾选" } });
      await page.reload();
      await button(page, "选择").click();
      const box = page.getByRole("checkbox", { name: "选择任务 再勾选" });
      const first = (
        mode === "旧成功" ? app.holdNextReply : app.holdNextRequest
      )("check_task_selection");
      const next = app.holdNextReply("check_task_selection");
      const selection = page.locator(".chosen-tasks");
      try {
        await box.check();
        await first.received;
        await selection.locator("summary").click();
        await button(selection, "清空选择").click();
        await expect(box).not.toBeChecked();
        if (mode === "旧拒绝") {
          await call("update_task", { id: row.id, title: "重新核对" });
          await refresh(app);
        }
        await page
          .getByRole("checkbox", {
            name: mode === "旧拒绝" ? "选择任务 重新核对" : "选择任务 再勾选",
          })
          .check();
        await next.received;
        await showData(page);
        const previewButton = button(page, "预览范围");
        await expect(previewButton).toBeDisabled();
        first.release();
        if (mode === "旧成功") await first.delivered;
        else await expect(first.delivered).rejects.toThrow("stale_version");
        await expect(selection).toContainText("正在核对");
        await expect(previewButton).toBeDisabled();
        expect(app.requests("preview_export")).toHaveLength(0);
      } finally {
        first.release();
        next.release();
      }
      await next.delivered;
      await expect(selection).toContainText("查看选择");
      await preview(page);
      const { doc } = await write(app, "重选");
      expect(doc.tasks.map((t) => t.id)).toEqual([row.id]);
      expect(app.requests("check_task_selection")).toHaveLength(2);
      expect(app.requests("file_export")).toHaveLength(1);
    },
  );
}

test("已选面板原位重读，分页和移出只消费同一修订，不逐项读取附件与任务", async ({
  app,
}) => {
  const { page, call } = app;
  const { tasks } = await call("create_tasks", {
    tasks: Array.from({ length: 13 }, (_, i) => ({
      title: "相同标题",
      notes: "页" + i,
    })),
  });
  await page.reload();
  await select(app, ...tasks);
  await showData(page);
  const chosen = page.locator(".chosen-tasks");
  app.failNextRead("preview_export");
  await chosen.locator("summary").click();
  await expect(chosen.getByRole("alert")).toContainText("无法核对");
  await button(chosen, "重试").click();
  const ids = (area) =>
    area
      .locator("[data-member]")
      .evaluateAll((nodes) => nodes.map((n) => n.dataset.member));
  await expect(chosen.locator("li")).toHaveCount(12);
  const original = await ids(chosen);
  await button(chosen, "下一页").press("Enter");
  await expect(chosen.locator(".review-pages span")).toBeFocused();
  const [last] = await ids(chosen);
  expect([...original, last].sort()).toEqual(tasks.map((t) => t.id).sort());
  expect(app.requests("preview_export")).toHaveLength(2);
  await preview(page);
  const review = exporter(page).locator(".member-review");
  await review.locator(":scope > summary").click();
  await expect(review.locator("li")).toHaveCount(12);
  expect(await ids(review)).toEqual(original);
  await button(review, "下一页").click();
  expect(await ids(review)).toEqual([last]);
  await chosen.getByRole("button", { name: /移出选择/ }).press("Enter");
  await expect(
    chosen.getByRole("button", { name: /移出选择/ }).last(),
  ).toBeFocused();
  await expect(chosen.locator("li")).toHaveCount(12);
  await expect(save(page)).toHaveCount(0);
  expect(app.requests("preview_export")).toHaveLength(3);
  await preview(page);
  const { doc } = await write(app, "删一项后");
  expect(doc.tasks.map((t) => t.id)).toEqual(original);
  expect(app.requests("get_task")).toHaveLength(0);
  expect(app.requests("read_attachment")).toHaveLength(0);
  expect(app.requests("preview_export")).toHaveLength(4);
});

test("预览回执在路上时清空选择，不能恢复旧文件决定", async ({ app }) => {
  const { page, call } = app;
  const row = await call("save_task", { task: { title: "暂存候选" } });
  await page.reload();
  await select(app, row);
  await showData(page);
  const chosen = page.locator(".chosen-tasks");
  await chosen.locator("summary").click();
  await expect(chosen.locator("li")).toHaveCount(1);
  const gate = app.holdNextReply("preview_export");
  try {
    await button(page, "预览范围").click();
    expect((await gate.received).members.map((m) => m.id)).toEqual([row.id]);
    await button(chosen, "清空选择").click();
  } finally {
    gate.release();
  }
  await gate.delivered;
  await expect(exporter(page).getByRole("alert")).toContainText("重新预览");
  await expect(save(page)).toHaveCount(0);
  expect(app.requests("file_export")).toHaveLength(0);
  await combo(page, "范围").selectOption("all");
  await preview(page);
  await expect(exporter(page)).not.toContainText("与上次预览相比");
  const { doc } = await write(app, "新范围");
  expect(doc.scope.scope).toBe("all");
  expect(doc.tasks.map((t) => t.id)).toEqual([row.id]);
});

for (const kind of ["list", "group", "selected"]) {
  test(
    "同一备份换写入者，旧预览迟到不接管新面板 · " + kind,
    async ({ app }) => {
      const { call, directory, files } = app;
      const group = await call("create_group", { name: "归档" });
      const list = await call("create_list", {
        name: "核对",
        group_id: group.id,
      });
      const row = await call("save_task", {
        task: { title: "相同任务", list_id: list.id },
      });
      const path = join(directory, "same.lcb");
      await call("backup", { path });
      const old = await app.openWindow();
      await button(old, "选择").click();
      const checked = app.observeReply("check_task_selection", () => true, old);
      await old.getByRole("checkbox", { name: "选择任务 相同任务" }).check();
      await checked;
      await showData(old, kind);
      const choice =
        kind === "selected"
          ? null
          : combo(old, kind === "list" ? "选择清单" : "选择分组");
      if (choice)
        await choice.selectOption(kind === "list" ? list.id : group.id);
      const snapshots = await call("workspace_meta");
      await preview(old);
      await expect(old.locator(".chosen-tasks")).toContainText("已勾选 1 项");
      await old
        .getByRole("checkbox", { name: "包含附件", exact: true })
        .check();
      const late = app.holdNextReply("preview_export", () => true, old);
      const again = button(old, "预览范围");
      try {
        await again.click();
        expect((await late.received).members.map((m) => m.id)).toEqual([
          row.id,
        ]);
        await app.restart(true, { keepOtherWindows: true });
        await call("restore_backup", { path });
        const read = app.observeReply("workspace_meta", () => true, old);
        await app.notify(old);
        const current = await read;
        expect([current.workspace_id, current.revision]).toEqual([
          snapshots.workspace_id,
          snapshots.revision,
        ]);
        expect(current.writer_id).not.toEqual(snapshots.writer_id);
        await expect(old.locator(".chosen-tasks")).toHaveCount(0);
        await expect(save(old)).toHaveCount(0);
        expect(await combo(old, "范围").isEnabled()).toBe(true);
        if (choice) expect(await choice.inputValue()).toBe("");
        expect(await again.isEnabled()).toBe(false);
        await combo(old, "范围").selectOption("all");
        await preview(old);
        await expect(exporter(old)).not.toContainText("与上次预览相比");
      } finally {
        late.release();
      }
      await late.delivered;
      await expect(save(old)).toBeEnabled();
      await expect(
        old.getByRole("checkbox", { name: "包含附件", exact: true }),
      ).not.toBeChecked();
      await expect(exporter(old)).not.toContainText("与上次预览相比");
      files.save = join(directory, "新写入者.json");
      const wrote = app.observeReply("file_export", () => true, old);
      await save(old).click();
      await wrote;
      const doc = JSON.parse(await readFile(files.save, "utf8"));
      expect(doc.scope.scope).toBe("all");
      expect(doc.tasks.map((t) => t.id)).toEqual([row.id]);
      expect(app.requests("file_export", old)).toHaveLength(1);
    },
  );
}
