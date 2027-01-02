import { test, expect, jump, loseContact } from "./fixture.mjs";
import { join } from "node:path";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";

const button = (p, name) => p.getByRole("button", { name, exact: true });
const panel = (p) =>
  p
    .locator("fieldset")
    .filter({ has: p.getByRole("heading", { name: "导入 JSON" }) });
async function setup(app, openPeer = false, snapshot) {
  const { page, call, directory, files } = app;
  const { id } = await call("save_task", {
    task: { title: "文件副本", notes: "只导入一次" },
  });
  const bytes = Buffer.from([0, 18, 99, 255, 34]);
  const source = join(directory, "内容.bin");
  await writeFile(source, bytes);
  await call("add_attachment", { id, path: source });
  await call("add_step", { id, title: "文件校对" });
  const path = join(directory, "private-source.json");
  await call("file_export", {
    scope: "all",
    include_attachments: true,
    path,
    expected_revision: (await call("workspace_meta")).revision,
  });
  const raw = await readFile(path);
  if (snapshot) await call("backup", { path: snapshot });
  await unlink(source);
  await app.restart(true);
  const peer = openPeer ? await app.openWindow() : null;
  await jump(page, "data");
  files.open = path;
  const p = panel(page);
  const choose = button(p, "选择并预览…");
  const apply = button(p, "导入为副本");
  await choose.click();
  await expect(apply).toBeEnabled();
  const digest = createHash("sha256").update(raw).digest("hex");
  async function verify(expected) {
    const actual = (await call("snapshot")).tasks;
    expect(actual.map((t) => t.id).sort()).toEqual([...expected].sort());
    for (const t of actual) {
      expect(t).toMatchObject({
        title: "文件副本",
        notes: "只导入一次",
        steps: [{ title: "文件校对" }],
      });
      expect(t.attachments).toHaveLength(1);
      const recovered = await call("read_attachment", {
        id: t.id,
        attachment_id: t.attachments[0].id,
      });
      expect(Buffer.from(recovered.bytes_base64, "base64")).toEqual(bytes);
      const events = (await call("history", { id: t.id })).events;
      expect(events.map((e) => e.op)).toEqual(["import_copy"]);
    }
  }
  return { sourceId: id, path, raw, apply, choose, p, digest, verify, peer };
}

for (const mode of ["重启", "重载", "切页", "关页后回执到达"])
  test("已提交导入续查 · " + mode + " · 原文件已删除", async ({ app }) => {
    const { page } = app;
    const x = await setup(app);
    const late = mode === "关页后回执到达";
    const hold = late && app.holdNextReply("file_import");
    const done = hold ? hold.received : app.dropNextReply("file_import");
    let result;
    try {
      await x.apply.click();
      result = await done;
      await unlink(x.path);
      if (!late) await expect(x.p).toContainText("上次已导入 1 项任务");
      if (mode === "切页" || late) await jump(page, "all");
    } finally {
      hold && hold.release();
    }
    if (hold) await hold.delivered;
    const [request] = app.requests("file_import");
    expect(request.digest).toBe(x.digest);
    const prepare = app.requests("prepare_import");
    expect(prepare).toEqual([
      {
        ...(await app.owner()),
        digest: x.digest,
        expected_empty: expect.stringMatching(/^[a-f0-9-]{36}$/),
      },
    ]);
    if (mode === "重启") await app.restart();
    if (mode === "重载") await page.reload();
    await jump(page, "data");
    await expect(x.p).toContainText("上次已导入 1 项任务");
    await expect(x.p).not.toContainText("private-source");
    await expect(x.apply).toHaveCount(0);
    await expect(x.choose).toHaveCount(0);
    await x.p.getByText("导入详情", { exact: true }).click();
    const checked = app.observeReply("check_import");
    await button(x.p, "核对上次导入").click();
    expect(await checked).toEqual({
      digest: x.digest,
      job_id: request.job_id,
      expired: false,
      result,
    });
    expect(app.requests("file_import")).toHaveLength(1);
    expect(app.requests("file_preview")).toHaveLength(1);
    await x.verify(result.ids);
    if (mode === "重启") {
      app.files.open = join(app.directory, "same-content.json");
      await writeFile(app.files.open, x.raw);
      await button(x.p, "再导入一份副本…").click();
      await expect(x.apply).toBeEnabled();
      await x.verify(result.ids);
      const second = app.observeReply("file_import");
      await x.apply.click();
      const next = await second;
      const request2 = app.requests("file_import")[1];
      expect(request2.job_id).not.toBe(request.job_id);
      expect(request2.digest).toBe(request.digest);
      expect(next.ids[0]).not.toBe(result.ids[0]);
      await button(x.p, "完成").click();
      await expect(x.choose).toBeEnabled();
      await app.restart();
      await expect(x.choose).toBeEnabled();
      await x.verify([...result.ids, ...next.ids]);
    } else {
      await app.restart();
      await x.verify(result.ids);
    }
  });

test("导入已提交、回复和首读均丢失，明确重试原请求只新增一份", async ({
  app,
}) => {
  const x = await setup(app);
  app.failNextRead("check_import");
  const lost = app.dropNextReply("file_import");
  await x.apply.click();
  const result = await lost;
  await expect(x.p).toContainText("未能读取导入结果");
  await expect(x.apply).toHaveCount(0);
  const first = app.requests("file_import")[0];
  const before = await app.call("workspace_meta");
  const repeated = app.observeReply("file_import");
  await button(x.p, "继续上次导入").click();
  expect(await repeated).toEqual(result);
  expect(app.requests("file_import")).toEqual([first, first]);
  expect(app.requests("prepare_import")).toHaveLength(1);
  expect(await app.call("workspace_meta")).toEqual(before);
  await app.restart();
  await x.verify(result.ids);
});

test("首次派发前记录失败，核对无作业后可重试，没有裸导入", async ({ app }) => {
  const x = await setup(app);
  app.failNextRead("prepare_import");
  await x.apply.click();
  await expect(x.p.getByRole("alert")).toContainText("未发出导入请求");
  await x.verify([]);
  expect(app.requests("file_import")).toHaveLength(0);
  await x.choose.click();
  const hold = app.holdNextReply("prepare_import");
  try {
    await x.apply.click();
    const pending = await hold.received;
    expect(pending).toMatchObject({ digest: x.digest, result: null });
    expect(app.requests("file_import")).toHaveLength(0);
    await expect(x.apply).toBeDisabled();
  } finally {
    hold.release();
  }
  await expect(x.p.getByRole("status")).toHaveText("已导入 1 项任务。");
  const id = (await hold.received).job_id;
  expect(id).toBeTruthy();
  expect(app.requests("file_import").map((r) => r.job_id)).toEqual([id]);
  await app.restart();
  const stored = await app.call("check_import", await app.owner(), true);
  await x.verify(stored.result.ids);
});

for (const changed of [true, false])
  test(
    "原作业重选文件 · " + (changed ? "预览后换件" : "未送达后重启"),
    async ({ app }) => {
      const x = await setup(app);
      if (changed)
        await writeFile(x.path, Buffer.concat([x.raw, Buffer.from(" ")]));
      else app.failNextRead("file_import");
      await x.apply.click();
      await expect(x.p.getByRole("alert")).toContainText(
        changed ? "预览后文件内容已变化，本次导入未执行" : "尚未查到完成记录",
      );
      const [first] = app.requests("file_import");
      await app.restart();
      await x.verify([]);
      await expect(x.p).toContainText("上次导入尚未确认");
      await expect(x.choose).toHaveCount(0);
      const choose = button(x.p, "重选原文件…");
      app.files.open = join(app.directory, "another.json");
      await writeFile(
        app.files.open,
        Buffer.concat([x.raw, Buffer.from("\n")]),
      );
      await choose.click();
      await expect(x.p.getByRole("alert")).toContainText(
        "文件内容与上次导入不同",
      );
      const resume = button(x.p, "继续上次导入");
      await expect(resume).toHaveCount(0);
      expect(app.requests("file_import")).toHaveLength(1);
      await writeFile(app.files.open, x.raw);
      await choose.click();
      const done = app.observeReply("file_import");
      await resume.click();
      const result = await done;
      expect(app.requests("file_import")).toEqual([
        first,
        { ...first, path: app.files.open },
      ]);
      await app.restart();
      await x.verify(result.ids);
    },
  );

test("另一页主动放弃后原命令才到，无副本，随后只能用新作业", async ({
  app,
}) => {
  const x = await setup(app);
  const hold = app.holdNextRequest("file_import");
  let old;
  try {
    await x.apply.click();
    old = await hold.received;
    await jump(app.page, "settings");
    await jump(app.page, "data");
    await button(x.p, "放弃本次导入").click();
    const end = app.observeReply("finish_import");
    await button(x.p, "确认放弃").click();
    await end;
    await x.choose.click();
    await expect(x.apply).toBeEnabled();
  } finally {
    hold.release();
  }
  await expect(hold.delivered).rejects.toThrow("import_job_closed");
  await x.verify([]);
  await expect(x.apply).toBeEnabled();
  const done = app.observeReply("file_import");
  await x.apply.click();
  const result = await done;
  expect(app.requests("file_import")[1].job_id).not.toBe(old.job_id);
  await app.restart();
  await x.verify(result.ids);
});

test("核对缺失后作业才提交，撤回操作不能丢掉刚出现的回执", async ({ app }) => {
  const x = await setup(app);
  const held = app.holdNextRequest("file_import");
  try {
    await x.apply.click();
    await held.received;
    await jump(app.page, "settings");
    await jump(app.page, "data");
    await button(x.p, "另建副本").click();
    await expect(button(x.p, "确认放弃并另建副本")).toBeVisible();
  } finally {
    held.release();
  }
  const result = await held.delivered;
  await button(x.p, "确认放弃并另建副本").click();
  await expect(x.p).toContainText("上次已导入 1 项任务");
  await expect(x.p.getByRole("alert")).toContainText("导入状态已更新");
  expect(app.requests("file_import")).toHaveLength(1);
  await app.restart();
  await x.verify(result.ids);
});

for (const action of ["准备", "已确认导入结果", "另建副本"]) {
  test("作业状态未知且第一次续查失败 · " + action, async ({ app }) => {
    const { page } = app;
    const prepare = action === "准备";
    const x = await setup(app, prepare);
    let ids = [];
    if (!prepare) {
      const done = app.observeReply("file_import");
      await x.apply.click();
      ids = (await done).ids;
    }
    const op = prepare ? "prepare_import" : "finish_import";
    const command = prepare
      ? x.apply
      : button(x.p, action === "已确认导入结果" ? "完成" : "再导入一份副本…");
    const dropped = app.dropNextReply(op);
    app.failNextRead("check_import");
    await command.click();
    const result = await dropped;
    const check = button(x.p, "核对上次导入");
    await expect(check).toBeEnabled();
    await expect(x.p).toContainText("导入状态未确认");
    await expect(command).toHaveCount(0);
    if (prepare) {
      const peer = x.peer;
      await jump(peer, "data");
      await button(panel(peer), "放弃本次导入").click();
      const closed = app.observeReply("finish_import", () => true, peer);
      await button(panel(peer), "确认放弃").click();
      await closed;
      await peer.close();
      await expect(
        app.call(
          "prepare_import",
          { ...(await app.owner()), digest: x.digest, job_id: result.job_id },
          true,
        ),
      ).rejects.toThrow("import_job_closed");
    }
    expect(app.requests(op)).toHaveLength(1);
    expect(app.requests("file_import")).toHaveLength(ids.length);
    await check.click();
    await expect(x.choose).toBeEnabled();
    await x.verify(ids);
    await x.choose.click();
    const done = app.observeReply("file_import");
    await x.apply.click();
    ids.push(...(await done).ids);
    expect(app.requests("file_import").at(-1).job_id).not.toBe(
      prepare ? result.job_id : app.requests(op)[0].job_id,
    );
    await app.restart();
    await x.verify(ids);
  });
}

for (const completed of [false, true])
  test(
    "过期核对 · " + (completed ? "完成记录可续查" : "明确放弃后另建"),
    async ({ app }) => {
      const x = await setup(app);
      if (!completed) app.failNextRead("file_import");
      const pending = app.observeReply("prepare_import");
      await x.apply.click();
      const { job_id } = await pending;
      const check = button(x.p, "核对上次导入");
      if (completed) await x.p.getByText("导入详情", { exact: true }).click();
      await expect(check).toBeEnabled();
      const prior = (await app.call("snapshot")).tasks.map((t) => t.id);
      expect(prior).toHaveLength(completed ? 1 : 0);
      expect(await app.call("test_age_pending_import", { job_id })).toEqual({
        aged: 1,
      });
      await app.restart();
      if (completed) await x.p.getByText("导入详情", { exact: true }).click();
      const verifiedResult = app.observeReply("check_import");
      await check.click();
      expect((await verifiedResult).job_id).toBe(job_id);
      if (completed) {
        await expect(x.p.getByRole("status")).toHaveText(
          "上次已导入 1 项任务。",
        );
        await expect(x.p).not.toContainText("过期");
      } else {
        await expect(x.p.getByRole("alert")).toContainText("上次导入已过期");
        await expect(x.p).not.toContainText("沿用");
        await expect(button(x.p, "重选原文件…")).toHaveCount(0);
      }
      expect(app.requests("file_import")).toHaveLength(1);
      await button(x.p, completed ? "再导入一份副本…" : "另建副本").click();
      if (!completed) await button(x.p, "确认放弃并另建副本").click();
      await expect(x.apply).toBeEnabled();
      const done = app.observeReply("file_import");
      await x.apply.click();
      const result = await done;
      expect(app.requests("file_import").at(-1).job_id).not.toBe(job_id);
      await app.restart();
      await x.verify([...prior, ...result.ids]);
    },
  );

for (const event of ["切页", "重载", "失联", "撤回失败后再核对"])
  test(
    "原准备尚未送达 · " + event + "后关闭新作业也不能复活旧作业",
    async ({ app }) => {
      const x = await setup(app);
      const { page } = app;
      const pending = app.holdNextRequest("prepare_import");
      const lost = event.includes("失败") || event === "失联";
      if (lost) await loseContact(page, "prepare_import");
      if (event.includes("失败")) app.failNextRead("retire_action");
      let result;
      try {
        await x.apply.press("Space");
        expect((await pending.received).digest).toBe(x.digest);
        if (event === "重载") await page.reload();
        if (event === "切页") {
          await jump(page, "all");
          await jump(page, "data");
        }
        if (event.includes("失败")) {
          await expect(x.p).toContainText("导入状态未确认");
          await expect(x.apply).toHaveCount(0);
          await button(x.p, "核对上次导入").click();
        }
        await expect(x.choose).toBeEnabled();
        expect(app.requests("file_import")).toHaveLength(0);
        expect(app.requests("prepare_import")).toHaveLength(1);
        await x.choose.click();
        const done = app.observeReply("file_import");
        await x.apply.click();
        result = await done;
        const end = app.observeReply("finish_import");
        await button(x.p, "完成").click();
        await end;
        await expect(x.choose).toBeEnabled();
      } finally {
        pending.release();
      }
      await expect(pending.delivered).rejects.toThrow("action_expired");
      expect(app.requests("file_import")).toHaveLength(1);
      await app.restart();
      expect(
        await app.call("check_import", await app.owner(), true),
      ).toBeNull();
      await expect(x.choose).toBeEnabled();
      await x.verify(result.ids);
    },
  );

for (const completed of [true, false])
  for (const event of ["切页", "失联", "重载"])
    test(
      "关闭在途的作业先退回旧决定 · " +
        event +
        " · " +
        (completed ? "确认" : "放弃"),
      async ({ app }) => {
        const x = await setup(app);
        const { page } = app;
        const done = completed ? app.observeReply("file_import") : null;
        if (!completed) app.failNextRead("file_import");
        await x.apply.click();
        const ids = done ? (await done).ids : [];
        const confirm = button(x.p, completed ? "完成" : "确认放弃");
        if (!completed) await button(x.p, "放弃本次导入").click();
        const prior = app.holdNextRequest("finish_import");
        const hold =
          event === "失联" ? app.holdNextRequest("retire_action") : null;
        if (hold) await loseContact(page, "finish_import");
        let first;
        try {
          await confirm.press("Enter");
          first = await prior.received;
          if (event === "切页") {
            await jump(page, "all");
            await jump(page, "data");
          }
          if (event === "重载") await page.reload();
          if (hold) {
            expect((await hold.received).id).toEqual(first.job_id);
            await expect(x.p).toContainText("正在核对上次导入");
            await expect(x.p).toHaveJSProperty("disabled", true);
            await expect(confirm).toHaveCount(0);
            expect(app.requests("finish_import")).toHaveLength(1);
            hold.release();
          }
          if (completed)
            await x.p.getByText("导入详情", { exact: true }).click();
          await expect(button(x.p, "核对上次导入")).toBeEnabled();
          expect(app.requests("finish_import")).toEqual([first]);
        } finally {
          hold?.release();
          prior.release();
        }
        await expect(prior.delivered).rejects.toThrow("action_expired");
        const current = await app.call("check_import", await app.owner(), true);
        expect(current.job_id).toBe(first.job_id);
        if (!completed) await button(x.p, "放弃本次导入").click();
        const renewed = app.observeReply("finish_import");
        await confirm.click();
        await renewed;
        expect(app.requests("finish_import")).toEqual([first, first]);
        await app.restart();
        expect(
          await app.call("check_import", await app.owner(), true),
        ).toBeNull();
        await x.verify(ids);
      },
    );

for (const pause of ["reserve_action", "prepare_import"])
  test(
    "另一个窗口已建立并关闭作业，空位不能被旧导入复用 · " + pause,
    async ({ app }) => {
      const x = await setup(app, true);
      const peer = x.peer;
      await jump(peer, "data");
      const p = panel(peer);
      await button(p, "选择并预览…").click();
      const pending = app.holdNextRequest(pause);
      let ids;
      try {
        await x.apply.click();
        await pending.received;
        const done = app.observeReply("file_import", undefined, peer);
        await button(p, "导入为副本").click();
        ids = (await done).ids;
        const end = app.observeReply("finish_import", undefined, peer);
        await button(p, "完成").click();
        await end;
        await expect(button(p, "选择并预览…")).toBeEnabled();
      } finally {
        pending.release();
      }
      await expect(x.p.getByRole("alert")).toContainText("上次导入已变更");
      await expect(x.choose).toBeEnabled();
      expect(app.requests("file_import")).toHaveLength(0);
      expect(
        await app.call("check_import", await app.owner(), true),
      ).toBeNull();
      await peer.close();
      await x.verify(ids);
      await x.choose.click();
      const done = app.observeReply("file_import");
      await x.apply.click();
      const additional = await done;
      expect(app.requests("prepare_import")[0].expected_empty).not.toBe(
        app.requests("prepare_import")[1].expected_empty,
      );
      await app.restart();
      await x.verify([...ids, ...additional.ids]);
    },
  );

// Preserve the case identity across changes to the visible button label.
for (const scenario of [
  "核对上次导入",
  "沿用原作业导入",
  "确认放弃",
  "导入为副本",
])
  test("已知换库后目录首读失败不开放旧入口 · " + scenario, async ({ app }) => {
    const action = scenario === "沿用原作业导入" ? "继续上次导入" : scenario;
    const { page, call, files, directory } = app;
    const backup = join(directory, "isolated.lcb");
    const x = await setup(app, true, backup);
    const owner = await app.owner();
    if (action !== "导入为副本") {
      app.failNextRead("file_import");
      await x.apply.click();
      await expect(button(x.p, "继续上次导入")).toBeEnabled();
    }
    if (action === "确认放弃") await button(x.p, "放弃本次导入").click();
    const prior = button(x.p, action);
    const b = x.peer;
    await jump(b, "data");
    files.open = backup;
    await button(b, "选择备份…").click();
    await button(b, "恢复到本机").click();
    await expect(b.getByText(/恢复完成。请重新配对/)).toBeVisible();
    expect(await app.owner()).not.toEqual(owner);
    const n = app.requests("file_import").length;
    app.failNextRead("workspace_meta");
    await prior.press("Enter");
    await expect(x.p).toContainText("工作区已切换");
    const retry = button(page, "重试");
    await expect(retry).toBeEnabled();
    await expect(x.p.getByRole("button")).toHaveCount(0);
    await expect(button(page, "选择备份…")).toBeDisabled();
    expect(app.requests("file_import")).toHaveLength(
      n + Number(action === "继续上次导入"),
    );
    expect(app.requests("finish_import")).toHaveLength(0);
    await retry.click();
    await expect(x.choose).toBeEnabled();
    await expect(button(page, "选择备份…")).toBeEnabled();
    await b.close();
    expect(await call("check_import", await app.owner(), true)).toBeNull();
    expect((await call("snapshot")).tasks.map((t) => t.id)).toEqual([
      x.sourceId,
    ]);
    files.open = x.path;
    await x.choose.click();
    const done = app.observeReply("file_import");
    await x.apply.click();
    const imported = await done;
    await app.restart();
    expect((await call("snapshot")).tasks.map((t) => t.id).sort()).toEqual(
      [x.sourceId, ...imported.ids].sort(),
    );
  });
