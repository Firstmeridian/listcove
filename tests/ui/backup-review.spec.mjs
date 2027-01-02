import { test, loseContact, expect, jump } from "./fixture.mjs";
import { writeFile, readFile, stat, utimes, unlink } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const btn = (p, name) => p.getByRole("button", { name, exact: true });
const panel = (p) =>
  p
    .locator("fieldset")
    .filter({ has: p.getByRole("heading", { name: "完整备份与恢复" }) });

async function files(app) {
  const { page, directory, call } = app;
  const path = join(directory, "chosen.lcb"),
    alt = join(directory, "alt.lcb");
  const list = await call("create_list", { name: "原清单" });
  const tag = await call("create_tag", { name: "初始" });
  const { id } = await call("save_task", {
    task: { title: "原件", list_id: list.id, tag_ids: [tag.id] },
  });
  const bytes = Buffer.from([0, 255, 1, 3, 5, 0]);
  const local = join(directory, "原件.bin");
  await writeFile(local, bytes);
  await call("add_step", { id, title: "原步骤" });
  await call("add_attachment", { id, path: local });
  const a = await call("snapshot");
  const history = await call("history", { id });
  await call("backup", { path });
  const raw = await readFile(path);
  await call("update_task", { id, title: "换件" });
  await call("backup", { path: alt });
  const b = await readFile(alt);
  // v1 allows trailing whitespace. Hold every ordinary file attribute
  // and the declared workspace constant while changing the native content.
  const size = Math.max(raw.length, b.length);
  const pad = (buf) =>
    Buffer.concat([buf, Buffer.alloc(size - buf.length, 32)]);
  const original = pad(raw),
    other = pad(b);
  expect(JSON.parse(original).workspace_id).toBe(
    JSON.parse(other).workspace_id,
  );
  expect(sha(original)).not.toBe(sha(other));
  const replace = async (content, time = 1700000000) => {
    await writeFile(path, content);
    await utimes(path, time, time);
    const { size, mtimeMs, ino } = await stat(path);
    return { size, mtimeMs, ino };
  };
  const initial = await replace(original);
  await unlink(local);
  await app.restart(true);
  const unused = await call("workspace_meta");
  await jump(page, "data");
  app.files.open = path;
  const root = panel(page),
    choose = btn(root, "选择备份…"),
    restore = btn(root, "恢复到本机");
  async function select(content = original) {
    await choose.click();
    await expect(restore).toBeEnabled();
    await expect(root).toContainText(sha(content));
    await expect(root).toContainText(
      content.length.toLocaleString("zh-CN") + " B",
    );
  }
  async function verify() {
    await app.restart();
    const snapshot = await call("snapshot");
    expect(snapshot.writer_id).toBe(unused.writer_id);
    expect(snapshot.writer_id).not.toBe(a.writer_id);
    expect(snapshot.workspace_id).toBe(a.workspace_id);
    expect(snapshot.tasks).toEqual(a.tasks);
    expect(snapshot.lists).toEqual(a.lists);
    expect(snapshot.tags).toEqual(a.tags);
    expect(await call("history", { id })).toEqual(history);
    const file = await call("read_attachment", {
      id,
      attachment_id: snapshot.tasks[0].attachments[0].id,
    });
    expect(Buffer.from(file.bytes_base64, "base64")).toEqual(bytes);
    const reexport = join(directory, "recovered.lcb");
    await call("backup", { path: reexport });
    expect(sha(await readFile(reexport))).toBe(sha(raw));
  }
  return {
    path,
    alt,
    root,
    unused,
    original,
    other,
    initial,
    select,
    choose,
    restore,
    replace,
    verify,
    id,
  };
}

test("备份确认绑定实际内容，同路径同长度同时间换件拒绝，重选与等字节重写可恢复", async ({
  app,
}) => {
  const x = await files(app);
  await x.select();
  await expect(x.root).toContainText("文件声明的工作区");
  expect(await x.replace(x.other)).toEqual(x.initial);
  await x.restore.click();
  await expect(x.root.getByRole("alert")).toContainText(
    "备份内容已变化，请重新选择并核对",
  );
  await expect(x.restore).toHaveCount(0);
  expect(app.requests("restore_backup")[0]).toMatchObject({
    path: x.path,
    expected_backup_sha256: sha(x.original),
  });
  expect(await app.call("workspace_meta")).toEqual(x.unused);
  expect((await app.call("snapshot")).tasks).toEqual([]);
  await x.replace(x.original);
  await x.select();
  await x.replace(x.original, 1700001000);
  await x.restore.click();
  await expect(x.root.getByRole("status")).toContainText("恢复完成");
  expect(app.requests("restore_backup")).toHaveLength(2);
  await x.verify();
});

test("取消预检再选，同路径旧预检回执迟到不能更新确认对象", async ({ app }) => {
  const x = await files(app);
  await x.replace(x.other);
  const old = app.holdNextReply("preview_backup");
  try {
    await x.choose.click();
    expect((await old.received).sha256).toBe(sha(x.other));
    await expect(x.root.getByRole("status")).toContainText("正在读取备份");
    await expect(x.restore).toHaveCount(0);
    const cancelled = app.observeReply("cancel_backup_preview");
    await btn(x.root, "取消").click();
    await cancelled;
    await x.replace(x.original);
    await x.select();
  } finally {
    old.release();
  }
  await old.delivered;
  expect(app.requests("cancel_backup_preview")[0].check_id).toBe(
    app.requests("preview_backup")[0].check_id,
  );
  expect(app.requests("preview_backup")[1].check_id).not.toBe(
    app.requests("preview_backup")[0].check_id,
  );
  await expect(x.root).toContainText(sha(x.original));
  await expect(x.root).not.toContainText(sha(x.other));
  await x.restore.click();
  await expect(x.root.getByRole("status")).toContainText("恢复完成");
  expect(app.requests("restore_backup")).toHaveLength(1);
  await x.verify();
});

test("文件损坏、重选后有新写入，初始化机会只由真实写入消耗", async ({
  app,
}) => {
  const x = await files(app);
  const invalid = Buffer.from('{"format":"listcove-native"');
  await x.replace(invalid);
  await x.select(invalid);
  await x.restore.click();
  await expect(x.root.getByRole("alert")).toBeVisible();
  expect(await app.call("workspace_meta")).toEqual(x.unused);
  await x.replace(x.original);
  await x.select();
  const gate = app.holdNextRequest("restore_backup");
  try {
    await x.restore.click();
    await gate.received;
    await app.call("save_task", { task: { title: "本机新输入" } });
  } finally {
    gate.release();
  }
  await expect(gate.delivered).rejects.toThrow(
    "restore_requires_fresh_workspace",
  );
  await expect(x.root.getByRole("alert")).toContainText("已使用过");
  await x.choose.click();
  await expect(x.root.getByRole("alert")).toContainText("已使用过");
  await expect(x.restore).toHaveCount(0);
  expect(app.requests("restore_backup")).toHaveLength(2);
  await app.restart();
  expect((await app.call("snapshot")).tasks.map((t) => t.title)).toEqual([
    "本机新输入",
  ]);
});

test("预检回执抵达前另一窗口恢复，不能用旧确认接管新库", async ({ app }) => {
  const x = await files(app);
  const held = app.holdNextReply("preview_backup");
  try {
    await x.choose.click();
    await held.received;
    await app.call("restore_backup", { path: x.alt });
    const current = app.observeReply("workspace_meta");
    await app.notify();
    expect((await current).workspace_id).not.toBe(x.unused.workspace_id);
  } finally {
    held.release();
  }
  await held.delivered;
  await expect(x.restore).toHaveCount(0);
  expect(app.requests("restore_backup")).toHaveLength(0);
  await app.restart();
  expect((await app.call("get_task", { id: x.id })).title).toBe("换件");
});

for (const signal of ["仅丢回执", "两路缺失", "核对失败"])
  test("恢复结果核对 · " + signal, async ({ app }) => {
    const x = await files(app);
    await x.select();
    const lost = app.dropNextReply("restore_backup");
    if (signal === "核对失败") app.failNextRead("retire_action");
    const wait = app.holdNextReply("retire_action");
    try {
      await x.restore.click();
      const receipt = await lost;
      await unlink(x.path);
      if (signal === "仅丢回执") {
        const metadata = app.observeReply("workspace_meta");
        await app.notify();
        expect((await metadata).workspace_id).toBe(receipt.workspace_id);
      }
      if (signal === "核对失败") {
        await expect(x.choose).toBeDisabled();
        await btn(x.root, "重新核对").click();
      }
      expect(await wait.received).toEqual({ ...receipt, fresh: false });
      await expect(x.restore).toHaveCount(0);
      await expect(x.choose).toBeDisabled();
      expect(app.requests("restore_backup")).toHaveLength(1);
    } finally {
      wait.release();
    }
    await expect(x.root.getByRole("alert")).toContainText(
      "核对时本机工作区已使用",
    );
    await expect(x.root).not.toContainText("恢复完成");
    await x.verify();
  });

for (const flow of [
  "切页等待许可",
  "切页核对失败",
  "并行取消导入",
  "核对后新写入",
]) {
  test("恢复后续处理 · " + flow, async ({ app }) => {
    const { page, call } = app;
    const x = await files(app);
    await x.select();
    const waiting = flow === "切页等待许可";
    const jsonPicker = flow === "并行取消导入";
    const modified = flow === "核对后新写入";
    const gate = waiting
      ? app.holdNextReply("reserve_action")
      : app.holdNextRequest("restore_backup");
    const reading = modified && app.holdNextReply("retire_action");
    const uncertain = flow === "切页核对失败";
    if (uncertain || modified) await loseContact(page, "restore_backup");
    if (uncertain) app.failNextRead("retire_action");
    try {
      await x.restore.click();
      await gate.received;
      if (jsonPicker) {
        await x.replace(x.other);
        app.files.open = null;
        await btn(page, "选择并预览…").click();
        await expect(btn(page, "选择并预览…")).toBeEnabled();
      } else if (modified) {
        expect((await reading.received).fresh).toBe(true);
        await call("save_task", { task: { title: "核对后写入" } });
        const meta = app.observeReply("workspace_meta");
        await app.notify();
        await meta;
        reading.release();
        await expect(x.root.getByRole("alert")).toContainText(
          "核对时本机工作区尚未使用",
        );
      } else {
        if (uncertain) await expect(btn(x.root, "重新核对")).toBeEnabled();
        await jump(page, "settings");
        await jump(page, "data");
        await expect(x.choose).toBeDisabled();
        expect(app.requests("reserve_action")).toHaveLength(1);
        if (uncertain) {
          await btn(x.root, "重新核对").click();
          await btn(x.root, "已核对当前工作区").click();
          await x.select();
          const next = app.holdNextRequest("restore_backup");
          try {
            await x.restore.click();
            await next.received;
            // Deliver A while the same workspace is still fresh. Testing
            // after B adopted would exercise only the workspace guard.
            gate.release();
            await expect(gate.delivered).rejects.toThrow("action_expired");
            expect((await call("snapshot")).tasks).toEqual([]);
          } finally {
            next.release();
          }
          await next.delivered;
        }
      }
    } finally {
      if (reading) reading.release();
      gate.release();
    }
    if (waiting)
      await expect(x.root.getByRole("status")).toContainText("恢复完成");
    else
      await expect(gate.delivered).rejects.toThrow(
        jsonPicker ? "backup_changed" : "action_expired",
      );
    if (modified) {
      await app.restart();
      expect((await call("snapshot")).tasks.map((t) => t.title)).toEqual([
        "核对后写入",
      ]);
      return;
    }
    if (jsonPicker) {
      await expect(x.root.getByRole("alert")).toContainText(
        "备份内容已变化，请重新选择并核对",
      );
      expect((await call("snapshot")).tasks).toEqual([]);
      await x.replace(x.original);
      app.files.open = x.path;
      await x.select();
      await x.restore.click();
      await expect(x.root.getByRole("status")).toContainText("恢复完成");
    }
    expect(app.requests("restore_backup")).toHaveLength(waiting ? 1 : 2);
    await x.verify();
  });
}
