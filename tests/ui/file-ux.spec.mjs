import { createHash } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const button = (p, name) => p.getByRole("button", { name, exact: true });
const panel = (page, name) =>
  page.locator("fieldset").filter({
    has: page.getByRole("heading", { name, exact: true }),
  });

async function holdEnter(page, trigger, target, opens) {
  await page.evaluate(() => {
    const prior = window.listcoveTestTransport;
    window.opens = 0;
    window.listcoveTestTransport = (cmd, args) => {
      if (cmd === "plugin:dialog|open") window.opens++;
      return prior(cmd, args);
    };
  });
  await trigger.focus();
  try {
    await page.keyboard.down("Enter");
    await expect(target).toBeFocused();
    await page.keyboard.down("Enter");
  } finally {
    await page.keyboard.up("Enter");
  }
  expect(await page.evaluate(() => window.opens)).toBe(opens);
  await expect(target).toBeFocused();
}

for (const dispatched of [false, true]) {
  test(
    "保存结果未知 · " + (dispatched ? "已落盘" : "旧文件仍在"),
    async ({ app }) => {
      const { page, call, files, directory } = app;
      const { id } = await call("save_task", { task: { title: "旧内容" } });
      const path = join(directory, "备份.lcb"),
        json = join(directory, "任务.json");
      if (!dispatched) {
        await call("backup", { path });
        await call("file_export", {
          path: json,
          scope: "all",
          expected_revision: (await call("workspace_meta")).revision,
        });
      }
      await call("update_task", { id, title: "新内容" });
      await page.reload();
      await jump(page, "data");
      if (!dispatched)
        await page.evaluate(() => {
          const transport = window.listcoveTestTransport;
          window.listcoveTestTransport = (cmd, args) => {
            if (
              cmd === "dispatch" &&
              ["file_export", "backup"].includes(args.op)
            )
              throw Error("Response lost after dispatch");
            return transport(cmd, args);
          };
        });
      for (const op of ["file_export", "backup"]) {
        const backup = op === "backup";
        files.save = backup ? path : json;
        const box = panel(page, backup ? "完整备份与恢复" : "导出 JSON");
        if (!backup) await button(box, "预览范围").click();
        const dropped = dispatched && app.dropNextReply(op);
        await button(box, backup ? "创建备份…" : "保存 JSON…").click();
        if (dropped) await dropped;
        const warning = box.getByRole("alert");
        await expect(warning).toContainText(
          "暂未收到保存结果，请先检查目标文件",
        );
        await expect(warning).toContainText(files.save);
        await expect(warning).not.toContainText(/重试|Response lost/);
        expect(app.requests(op)).toHaveLength(Number(dispatched));
      }
      const title = dispatched ? "新内容" : "旧内容";
      expect(JSON.parse(await readFile(json, "utf8")).tasks).toMatchObject([
        { id, title },
      ]);
      await app.restart(true);
      await call("restore_backup", { path });
      await app.restart();
      expect(await call("get_task", { id })).toMatchObject({ id, title });
    },
  );
}

test("建议文件名遵循显示日期，切换时区未确认时不使用旧日期", async ({
  app,
}) => {
  const { page } = app;
  await page.clock.setFixedTime(new Date("2026-12-31T16:30:00Z"));
  await page.reload();
  await page.evaluate(() => {
    const transport = window.listcoveTestTransport;
    window.chosen = [];
    window.listcoveTestTransport = (cmd, args) => {
      if (cmd === "plugin:dialog|save")
        window.chosen.push(args.options.defaultPath);
      return transport(cmd, args);
    };
  });
  await jump(page, "data");
  const create = button(page, "创建备份…");
  const suggested = async () => {
    await create.click();
    await expect(create).toBeEnabled();
    return page.evaluate(() => window.chosen.at(-1));
  };
  expect(await suggested()).toBe("ListCove-2027-01-01.lcb");
  const gate = app.holdNextReply("desktop_clock", (q) => q.timezone === "UTC");
  try {
    await jump(page, "settings");
    await button(page, "显示时区").click();
    await page.getByRole("textbox", { name: "搜索选项" }).fill("UTC");
    await page.getByRole("radio", { name: "UTC", exact: true }).click();
    await gate.received;
    await jump(page, "data");
    expect(await suggested()).toBe("ListCove.lcb");
  } finally {
    gate.release();
  }
  await gate.delivered;
  expect(await suggested()).toBe("ListCove-2026-12-31.lcb");
  expect(app.requests("backup")).toHaveLength(0);
});

test("核对中取消和读取后取消均返回入口，同名同目录尾部的换件可辨", async ({
  app,
}) => {
  const { page, directory, call, files } = app;
  const { id } = await call("save_task", { task: { title: "第一份" } });
  const file = async (name) => {
    const folder = join(directory, name, name === "甲" ? "归档  A" : "归档 A");
    await mkdir(folder, { recursive: true });
    const path = join(folder, "项目.lcb");
    await call("backup", { path });
    return path;
  };
  const first = await file("甲");
  await call("update_task", { id, title: "第二份" });
  const second = await file("乙");
  await app.restart(true);
  await jump(page, "data");
  await page.setViewportSize({ width: 340, height: 360 });
  const box = panel(page, "完整备份与恢复"),
    choose = button(box, "选择备份…"),
    restore = button(box, "恢复到本机");
  files.open = first;
  const before = app.holdNextReply("preview_backup");
  try {
    await choose.press("Enter");
    await before.received;
    await expect(restore).toHaveCount(0);
    await button(box, "取消").press("Enter");
    await expect(choose).toBeFocused();
  } finally {
    before.release();
  }
  await before.delivered;
  await choose.press("Enter");
  await expect(restore).toBeEnabled();
  const exact = await readFile(first);
  const hash = createHash("sha256").update(exact).digest("hex");
  const info = box.locator("details");
  await expect(box.locator(".file-choice")).toContainText("项目.lcb");
  await expect(box.locator(".file-choice")).toContainText(/KiB| B/);
  await expect(box.locator(".file-choice")).not.toContainText(directory);
  await expect(box.getByText(hash, { exact: true })).toBeHidden();
  await info.locator("summary").press("Space");
  await expect(box.getByText(hash, { exact: true })).toBeVisible();
  await expect(info).toContainText(first);
  expect(await info.locator("bdi").innerText()).toBe(first);
  await expect(info).toContainText(exact.length.toLocaleString("zh-CN") + " B");
  expect(app.requests("preview_backup")).toHaveLength(2);
  await holdEnter(page, button(box, "取消"), choose, 0);
  files.open = second;
  await choose.click();
  await expect(restore).toBeEnabled();
  await expect(box.locator(".file-choice")).toContainText(second);
  expect(await box.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await restore.click();
  await expect(box.getByRole("status")).toContainText("恢复完成");
  expect(app.requests("restore_backup").map((x) => x.path)).toEqual([second]);
  await app.restart();
  expect((await call("get_task", { id })).title).toBe("第二份");
});

test("成功导入只显示一项结果，核对失败可重读，取消再次导入不创建副本", async ({
  app,
}) => {
  const { page, directory, call, files } = app;
  await call("save_task", { task: { title: "项目" } });
  files.open = join(directory, "first.json");
  await call("file_export", {
    scope: "all",
    path: files.open,
    expected_revision: (await call("workspace_meta")).revision,
  });
  await page.reload();
  await jump(page, "data");
  const box = panel(page, "导入 JSON"),
    pick = button(box, "选择并预览…");
  await pick.click();
  await button(box, "导入为副本").click();
  await expect(box.getByRole("status")).toHaveText("已导入 1 项任务。");
  await expect(box.getByRole("status")).toHaveCount(1);
  await expect(box.getByText("导入完成", { exact: true })).toHaveCount(0);
  const recheck = button(box, "核对上次导入");
  await expect(recheck).toBeHidden();
  await box.locator("summary").press("Enter");
  await expect(
    box.getByText(app.requests("file_import")[0].digest, { exact: true }),
  ).toBeVisible();
  app.failNextRead("check_import");
  await recheck.click();
  await expect(box.getByRole("alert")).toContainText("未能读取导入结果");
  await expect(button(box, "完成")).toHaveCount(0);
  await recheck.click();
  await expect(box.getByRole("status")).toHaveText("上次已导入 1 项任务。");
  files.open = null;
  await holdEnter(page, button(box, "再导入一份副本…"), pick, 1);
  expect(app.requests("finish_import").map((x) => x.action)).toEqual([
    "acknowledge",
  ]);
  expect(app.requests("file_import")).toHaveLength(1);
  await app.restart();
  await expect(pick).toBeEnabled();
  expect((await call("snapshot")).tasks).toHaveLength(2);
  expect(await call("check_import", await app.owner(), true)).toBeNull();
});

test("备份切页后回执仍可见，损坏的成功回执不冒充保存，已有文件不覆写", async ({
  app,
}) => {
  const { page, files, directory, call } = app;
  await call("save_task", { task: { title: "有据可查" } });
  await page.reload();
  await jump(page, "data");
  const box = panel(page, "完整备份与恢复"),
    create = button(box, "创建备份…");
  const first = (files.save = join(directory, "第一份.lcb"));
  const delayed = app.holdNextReply("backup");
  try {
    await create.click();
    await delayed.received;
    await expect(create).toBeDisabled();
    await jump(page, "settings");
    await jump(page, "data");
    await expect(create).toBeEnabled();
  } finally {
    delayed.release();
  }
  await delayed.delivered;
  await expect(box.getByRole("status")).toContainText(first);
  const original = await readFile(first);
  await create.click();
  await expect(box.getByRole("alert")).toContainText("请选择新的文件名");
  expect(await readFile(first)).toEqual(original);
  await page.evaluate(() => {
    const transport = window.listcoveTestTransport;
    window.listcoveTestTransport = async (cmd, args) => {
      const reply = await transport(cmd, args);
      if (cmd === "dispatch" && args.op === "backup") reply.result.sha256 = "";
      return reply;
    };
  });
  files.save = join(directory, "第二份.lcb");
  await create.click();
  await expect(box.getByRole("alert")).toContainText("暂未收到保存结果");
  await expect(box.getByRole("status")).toHaveCount(0);
  expect(await readFile(files.save)).toEqual(original);
  expect(app.requests("backup").map((r) => r.path)).toEqual([
    first,
    first,
    files.save,
  ]);
});

for (const [label, operation] of [
  ["创建备份…", "backup"],
  ["选择备份…", "preview_backup"],
  ["选择并预览…", "file_preview"],
]) {
  test(
    "只切页后路径才返回，不误判切库且可新建备份 · " + operation,
    async ({ app }) => {
      const { page, files, directory, call } = app;
      const { id } = await call("save_task", {
        task: { title: "始终同一工作区" },
      });
      const initial = await app.owner();
      await page.reload();
      await jump(page, "data");
      files.open = files.save = join(directory, "旧选择.lcb");
      const entered = Promise.withResolvers(),
        held = Promise.withResolvers();
      const pause = () => {
        entered.resolve();
        return held.promise;
      };
      if (operation === "backup") files.beforeSave = pause;
      else await page.exposeFunction("pauseOpen", pause);
      await page.evaluate(() => {
        const transport = window.listcoveTestTransport;
        const finished = Promise.withResolvers();
        window.pickerDone = finished.promise;
        window.listcoveTestTransport = async (cmd, args) => {
          if (cmd !== "plugin:dialog|open" && cmd !== "plugin:dialog|save")
            return transport(cmd, args);
          window.listcoveTestTransport = transport;
          if (cmd === "plugin:dialog|open") await window.pauseOpen();
          const path = await transport(cmd, args);
          requestAnimationFrame(() =>
            requestAnimationFrame(() => finished.resolve()),
          );
          return path;
        };
      });
      try {
        await button(page, label).click();
        await entered.promise;
        await jump(page, "settings");
        await jump(page, "data");
        await expect(button(page, "选择并预览…")).toBeEnabled();
      } finally {
        held.resolve();
      }
      await page.evaluate(() => window.pickerDone);
      expect(await app.owner()).toEqual(initial);
      expect(app.requests(operation)).toHaveLength(0);
      await expect(readFile(files.save)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(button(page, "预览范围")).toBeEnabled();
      files.save = join(directory, "新选择.lcb");
      await button(page, "创建备份…").click();
      await expect(
        panel(page, "完整备份与恢复").getByRole("status"),
      ).toContainText(files.save);
      expect(app.requests("backup").map((x) => x.path)).toEqual([files.save]);
      await app.restart(true);
      await call("restore_backup", { path: files.save });
      expect((await call("get_task", { id })).title).toBe("始终同一工作区");
    },
  );
}

test("预览通道异常不能伪装成切库拒绝，完成时按住 Enter 不重复选择", async ({
  app,
}) => {
  const { page, call, files, directory } = app;
  await call("save_task", { task: { title: "有效文件" } });
  files.open = join(directory, "核对.json");
  await call("file_export", {
    scope: "all",
    path: files.open,
    expected_revision: (await call("workspace_meta")).revision,
  });
  await page.reload();
  await jump(page, "data");
  await page.evaluate(() => {
    const bridge = window.listcoveTestTransport;
    window.listcoveTestTransport = (cmd, args) => {
      if (cmd === "dispatch" && args.op === "file_preview") {
        window.listcoveTestTransport = bridge;
        throw Error("workspace_changed");
      }
      return bridge(cmd, args);
    };
  });
  const box = panel(page, "导入 JSON"),
    choose = button(box, "选择并预览…");
  await choose.click();
  await expect(box.getByRole("alert")).toContainText("预览失败");
  await expect(button(page, "创建备份…")).toBeEnabled();
  expect(app.requests("file_import")).toHaveLength(0);
  await choose.click();
  await button(box, "导入为副本").click();
  await holdEnter(page, button(box, "完成"), choose, 0);
  expect(app.requests("file_preview")).toHaveLength(1);
  expect(app.requests("file_import")).toHaveLength(1);
  expect(app.requests("finish_import").map((x) => x.action)).toEqual([
    "acknowledge",
  ]);
  await choose.press("Enter");
  await expect(button(box, "导入为副本")).toBeEnabled();
  expect(app.requests("file_preview")).toHaveLength(2);
  expect((await call("snapshot")).tasks).toHaveLength(2);
});
