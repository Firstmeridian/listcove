import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, jump } from "./fixture.mjs";

const button = (p, name) => p.getByRole("button", { name, exact: true });
const boxes = (p) => p.locator(".task-row input");
const members = (p) => p.locator(".selection-strip [data-member]");
const hit = (p, { x, y }) => p.mouse.click(x, y);
const points = (p, control = "input") =>
  p.locator(".task-row").evaluateAll(
    (rows, selector) =>
      rows.map((row) => {
        const rect = row.querySelector(selector).getBoundingClientRect();
        return {
          id: row.querySelector(".task-content").id.slice("task-entry-".length),
          x: rect.x + rect.width / 2,
          y: rect.y + rect.height / 2,
        };
      }),
    control,
  );
async function setup(app, count = 0, same = false) {
  const { page: p, call } = app;
  await p.setViewportSize({ width: 1040, height: 1020 });
  await call("create_tasks", {
    tasks: Array.from({ length: 15 }, (_, i) => ({
      title: same ? "同题" : "勾选 " + i,
    })),
  });
  await p.reload();
  await button(p, "选择").click();
  await expect(boxes(p)).toHaveCount(15);
  for (let i = 0; i < count; i++) {
    const done = app.observeReply("check_task_selection");
    await boxes(p).nth(i).click();
    await done;
  }
  if (count) {
    await p.locator(".selection-strip summary").click();
    await expect(members(p)).toHaveCount(count);
  }
}
async function exportSelection(app, expected) {
  const { page: p, files } = app;
  await button(p, "导出已选…").click();
  await button(p, "预览范围").click();
  files.save = join(app.directory, "selected.json");
  const saved = app.observeReply("file_export");
  await button(p, "保存 JSON…").click();
  await saved;
  const tasks = JSON.parse(await readFile(files.save, "utf8")).tasks;
  expect(tasks.map((t) => t.id).sort()).toEqual([...expected].sort());
  expect(app.requests("file_export")).toHaveLength(1);
}
for (const during of [false, true])
  test(
    "展开查看选择后原坐标连续勾选并导出 · " + (during ? "核对中" : "已读回"),
    async ({ app }) => {
      const { page: p } = app,
        n = during ? 2 : 1;
      await setup(app, n);
      const rows = await points(p);
      const [, , a, b] = rows;
      // Pick a point inside the original box, away from its middle. At the
      // middle the old layout could simply miss, masking an incorrect export.
      const y = b.y - (during ? 6 : 8);
      expect(
        await p.evaluate(
          ({ x, y }) =>
            document
              .elementFromPoint(x, y)
              ?.closest(".task-row")
              ?.querySelector(".task-content").id,
          { x: b.x, y },
        ),
      ).toBe("task-entry-" + b.id);
      const held = during ? app.holdNextReply("check_task_selection") : null;
      let moved;
      try {
        await hit(p, a);
        if (held) {
          await held.received;
          await expect(button(p, "导出已选…")).toBeDisabled();
        } else await expect(members(p)).toHaveCount(n + 1);
        moved = (await points(p))[3];
        await p.mouse.click(b.x, y);
      } finally {
        held?.release();
      }
      await expect(button(p, "导出已选…")).toBeEnabled();
      const expected = [...rows.slice(0, n), a, b].map((v) => v.id);
      const sent = app.requests("check_task_selection").map((r) => r.id);
      await exportSelection(app, expected);
      expect(sent).toEqual(expected);
      expect(moved).toEqual(b);
    },
  );

for (const star of [true, false])
  test(
    "查看选择重读不移动下一次" + (star ? "星标" : "完成") + "的目标",
    async ({ app }) => {
      const { page: p } = app;
      await setup(app, 2);
      await button(p, "完成选择").click();
      const selector = star ? ".star" : ".toggle-complete";
      const op = star ? "update_task" : "set_task_completed";
      const [, , a, b] = await points(p, selector);
      const held = app.holdNextReply("preview_export");
      const first = app.observeReply(op);
      let moved;
      try {
        await hit(p, a);
        await first;
        await held.received;
        await expect(p.locator(".tasks")).toHaveAttribute("aria-busy", "false");
        moved = (await points(p, selector))[3];
        await hit(p, b);
      } finally {
        held.release();
      }
      await expect.poll(() => app.requests(op).length).toBe(2);
      await expect(members(p)).toHaveCount(2);
      const sent = app.requests(op).map((r) => r.id);
      await app.restart();
      const { tasks } = await app.call("snapshot");
      const saved = tasks.filter((t) =>
        star ? t.priority === "important" : t.state === "completed",
      );
      expect(saved.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
      expect(sent).toEqual([a.id, b.id]);
      expect(moved).toEqual(b);
    },
  );

test("列表取消最后一项、再选被拒和重新读取保持下项位置", async ({ app }) => {
  const { page: p, call } = app;
  await setup(app, 1);
  const [a, b] = await points(p);
  await hit(p, a);
  await expect(boxes(p).first()).not.toBeChecked();
  expect((await points(p))[1]).toEqual(b);
  expect(app.requests("preview_export")).toHaveLength(1);
  await call("update_task", { id: a.id, notes: "外部编辑" });
  const refreshed = app.observeReply("search_tasks");
  await hit(p, a);
  await refreshed;
  await expect(p.getByRole("alert")).toContainText("未选中该任务");
  await expect(p.locator(".tasks")).toHaveAttribute("aria-busy", "false");
  expect((await points(p))[1]).toEqual(b);
  app.failNextRead("preview_export");
  await hit(p, b);
  const review = p.locator(".selection-strip");
  await expect(review.getByRole("alert")).toBeVisible();
  expect((await points(p))[1]).toEqual(b);
  await button(review, "重试").click();
  await expect(members(p)).toHaveAttribute("data-member", b.id);
  expect((await points(p))[1]).toEqual(b);
  expect(app.requests("preview_export")).toHaveLength(3);
  await exportSelection(app, [b.id]);
});

for (const reverse of [false, true])
  test(
    "同题勾选分别拒绝，重选一项和关闭提示互不干扰 · " +
      (reverse ? "逆序" : "顺序"),
    async ({ app }) => {
      const { page: p, call } = app;
      await setup(app, 0, true);
      const [a, b, c] = await points(p);
      const pending = [a, b, c].map(() =>
        app.holdNextRequest("check_task_selection"),
      );
      const rows = [a, b, c];
      const refreshed = app.observeReply("search_tasks");
      try {
        for (const [i, h] of pending.entries()) {
          await hit(p, rows[i]);
          expect((await h.received).id).toBe(rows[i].id);
          await call("update_task", { id: rows[i].id, notes: "窗口 B" });
        }
        for (const h of reverse ? [...pending].reverse() : pending) {
          h.release();
          await expect(h.delivered).rejects.toThrow("stale_version");
        }
      } finally {
        pending.forEach((h) => h.release());
      }
      await refreshed;
      const alert = p.getByRole("alert");
      await expect(alert).toContainText("3 项未选中");
      await expect(p.locator(".tasks")).toHaveAttribute("aria-busy", "false");
      const retry = reverse ? a : c;
      const other = reverse ? c : a;
      const accepted = app.observeReply("check_task_selection");
      await hit(p, retry);
      expect(await accepted).toBeNull();
      await expect(alert).toContainText("2 项未选中");
      const view = alert.locator('[aria-haspopup="dialog"]');
      await view.press("Enter");
      const d = p.getByRole("dialog");
      for (const { id } of [b, other])
        await expect(d).toContainText("#" + id.slice(-8));
      await expect(d).not.toContainText("#" + retry.id.slice(-8));
      await d.getByRole("button", { name: new RegExp(b.id.slice(-8)) }).click();
      await expect(d).not.toContainText("#" + b.id.slice(-8));
      await expect(d).toContainText("#" + other.id.slice(-8));
      await p.keyboard.press("Escape");
      await expect(view).toBeFocused();
      await button(p, "关闭错误").click();
      await expect(alert).toHaveCount(0);
      expect(app.requests("check_task_selection").map((r) => r.id)).toEqual([
        a.id,
        b.id,
        c.id,
        retry.id,
      ]);
      await exportSelection(app, [retry.id]);
    },
  );

for (const lost of [false, true])
  test(
    "首行标星" + (lost ? "结果未知" : "被拒绝") + "仍能按原位置操作其他行",
    async ({ app }) => {
      const { page: p, call } = app;
      await setup(app);
      await button(p, "完成选择").click();
      const [a, , c] = await points(p, ".star");
      if (!lost) await call("update_task", { id: a.id, notes: "来自另一窗口" });
      const first = lost
        ? app.dropNextReply("update_task")
        : app.observeReply("update_task");
      const refreshed = app.observeReply("search_tasks");
      await hit(p, a);
      if (lost) await first;
      else await expect(first).rejects.toThrow("stale_version");
      await refreshed;
      await expect(p.locator(".tasks")).toHaveAttribute("aria-busy", "false");
      const moved = (await points(p, ".star"))[2];
      const alert = p.getByRole("alert");
      await expect(alert).toContainText(lost ? "核对时" : "内容已更新");
      const next = app.observeReply("update_task");
      await hit(p, c);
      await next;
      const sent = app.requests("update_task").map((r) => r.id);
      const kept = await alert.allInnerTexts();
      if (lost) await button(p, "已核对当前状态").click();
      await app.restart();
      const { tasks } = await call("snapshot");
      expect(
        tasks
          .filter((t) => t.priority === "important")
          .map((t) => t.id)
          .sort(),
      ).toEqual((lost ? [a.id, c.id] : [c.id]).sort());
      expect(sent).toEqual([a.id, c.id]);
      expect(moved).toEqual(c);
      expect(kept).toHaveLength(1);
      expect(kept[0]).toContain(a.id.slice(-8));
    },
  );

test("旧详情的范围提示消失也不移动下一行的星标", async ({ app }) => {
  const { page: p, call } = app;
  await p.setViewportSize({ width: 1040, height: 1020 });
  await call("create_tasks", {
    tasks: Array.from({ length: 13 }, (_, i) => ({
      title: "行 " + i,
      planned_date: "2027-01-03",
    })),
  });
  await p.reload();
  await jump(p, "planned");
  await expect(p.locator(".star")).toHaveCount(13);
  const [{ id }] = await points(p, ".star");
  await call("update_task", { id, planned_date: null });
  await p.locator("#task-entry-" + id).click();
  await expect(p.getByRole("alert")).toContainText("任务已移出当前范围");
  await expect(p.locator(".star")).toHaveCount(12);
  const [a, , c] = await points(p, ".star");
  for (const point of [a, c]) {
    const sent = app.observeReply("update_task"),
      refreshed = app.observeReply("search_tasks");
    await hit(p, point);
    await sent;
    await refreshed;
    await expect(p.locator(".tasks")).toHaveAttribute("aria-busy", "false");
  }
  const ids = app.requests("update_task").map((q) => q.id);
  await app.restart();
  expect(
    (await call("snapshot")).tasks
      .filter((t) => t.priority === "important")
      .map((t) => t.id)
      .sort(),
  ).toEqual([a.id, c.id].sort());
  expect(ids).toEqual([a.id, c.id]);
});
