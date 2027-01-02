// The same ID can describe a different visible task after a refresh. Use
// real input and committed data to decide whether a press survived.
import { test, expect, jump, hold } from "./fixture.mjs";
const rows = (page) => page.locator(".tasks[aria-busy=false] .task-row");
const row = (page, id) => page.locator("#task-entry-" + id).locator("..");
const paint = (page) =>
  page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
const interrupted = (page) =>
  page.getByRole("status").filter({ hasText: "操作期间内容已更新" });
const date = (field, n) =>
  field === "计划"
    ? { planned_date: "2027-01-1" + n }
    : field === "截止"
      ? { due: { date: "2027-01-1" + n } }
      : { due: { at: "2027-01-11T00:0" + n + ":00Z", timezone: "UTC" } };

async function setup(app, tasks) {
  const { page, call } = app;
  const ids = [];
  for (const task of tasks) ids.push((await call("save_task", { task })).id);
  const list_id = "inbox";
  const order = async () =>
    (await call("workspace_meta")).views.find((v) => v.id === list_id)?.order;
  if (ids.length > 1) await call("reorder", { list_id, order: ids });
  await page.reload();
  await jump(page, "list/" + list_id);
  await expect(rows(page)).toHaveCount(ids.length);
  await paint(page);
  return {
    ids,
    order,
    refresh: async () => {
      const read = app.observeReply("search_tasks");
      await app.notify();
      await read;
      await expect(rows(page)).toHaveCount(ids.length);
      await paint(page);
    },
    get: (id) => call("get_task", { id }),
  };
}

for (const [action, field, change, key] of [
  ["完成", "计划", "互换", true],
  ["重要", "截止", "互换", false],
  ["完成", "时刻", "互换", false],
  ["重要", "时刻", "先换回", true],
  ["完成", "计划", "备注", false],
  ["重要", "截止", "不同题", true],
  ["完成", "计划", "单行", true],
  ["重要", "截止", "旁项日期", false],
  ["完成", "时刻", "在途", true],
  ["重要", "计划", "在途", false],
]) {
  test("同题所见 · " + [action, field, change].join(" · "), async ({ app }) => {
    const { page, call } = app;
    const tasks = [{ title: "核对", ...date(field, 1) }];
    if (change !== "单行")
      tasks.push({
        title: change === "不同题" ? "其他" : "核对",
        ...date(field, 2),
      });
    const { ids, refresh, get } = await setup(app, tasks);
    const [a, b] = ids;
    const complete = action === "完成";
    const op = complete ? "set_task_completed" : "update_task";
    const control = (id) =>
      row(page, id).locator(complete ? ".toggle-complete" : ".star");
    const selected = (task) =>
      complete ? task.state === "completed" : task.priority === "important";
    const captions = () => rows(page).locator(".task-content").allInnerTexts();
    const old = await captions();
    if (b) expect(old[0]).not.toBe(old[1]);
    const changed = change === "互换" || change === "先换回";
    const pending = change === "在途" && app.holdNextRequest(op);
    const edits = ids.flatMap((id, i) => {
      if (change === "旁项日期" && !i) return [];
      return [
        {
          op: "update_task",
          input: {
            id,
            ...(change === "备注"
              ? { notes: "补充记录" }
              : date(field, change === "旁项日期" ? 3 : 2 - i)),
          },
        },
      ];
    });
    await call("test_prepare_peer", edits);
    const release = await hold(page, control(a), key);
    if (pending) {
      await release();
      expect((await pending.received).id).toBe(a);
    }
    let before;
    try {
      await call("test_merge_peer");
      if (!pending) {
        await refresh();
        if (changed) expect(await captions()).toEqual([old[1], old[0]]);
      }
      if (change === "先换回") {
        for (const [i, id] of ids.entries())
          await call("update_task", { id, ...date(field, i + 1) });
        await refresh();
        expect(await captions()).toEqual(old);
      }
      before = await call("workspace_meta");
    } finally {
      if (pending) pending.release();
    }
    if (pending) {
      await expect(pending.delivered).rejects.toThrow("stale_version");
      await expect(page.getByRole("alert")).toContainText("已更新");
    } else {
      const saved = !changed && app.observeReply(op);
      await release();
      if (saved) await saved;
      await paint(page);
    }
    expect(app.requests(op).map((c) => c.id)).toEqual(changed ? [] : [a]);
    if (changed) await expect(interrupted(page)).toBeVisible();
    const blocked = changed || !!pending;
    const chosen = blocked && change !== "先换回" ? b : a;
    if (blocked) {
      expect(await call("workspace_meta")).toEqual(before);
      for (const id of ids) expect(selected(await get(id))).toBe(false);
      // An observed cancellation doesn't schedule another read. The in-flight
      // rejection refreshes on its own. Verify the actual captions in both.
      await expect
        .poll(captions)
        .toEqual(change === "先换回" ? old : [old[1], old[0]]);
      await expect(control(chosen)).toHaveAccessibleDescription(
        await row(page, chosen)
          .locator(".task-meta")
          .innerText()
          .then((s) => s.replace(/\s+/gu, " ")),
      );
      const saved = app.observeReply(op);
      await control(chosen).click();
      await saved;
      expect(app.requests(op).map((c) => c.id)).toEqual(
        pending ? [a, chosen] : [chosen],
      );
    }
    await app.restart();
    for (const id of ids) expect(selected(await get(id))).toBe(id === chosen);
    if (change === "备注") expect((await get(a)).notes).toBe("补充记录");
  });
}

for (const [kind, field, change] of [
  ["下移", "计划", "互换"],
  ["上移", "截止", "先换回"],
  ["起拖前", "时刻", "互换"],
  ["起拖后", "计划", "互换"],
  ["落点上", "截止", "先换回"],
  ["落点上", "计划", "落点单独变化"],
  ["下移在途", "计划", "互换"],
  ["拖动在途", "截止", "互换"],
  ["拖动在途", "时刻", "落点单独变化"],
  ["下移在途", "时刻", "先换回"],
  ["起拖后", "计划", "不同题"],
  ["下移在途", "计划", "不同题"],
  ["上移", "截止", "同号不变"],
  ["下移在途", "时刻", "同号不变"],
  ["拖动在途", "时刻", "秒数"],
  ["落点上", "计划", "备注"],
]) {
  test("重排两端 · " + [kind, field, change].join(" · "), async ({ app }) => {
    const { page, call } = app;
    const pending = kind.endsWith("在途");
    const drag = !kind.startsWith("上") && !kind.startsWith("下");
    const targetOnly = change === "落点单独变化";
    const coded = change === "同号不变";
    const tasks = [
      {
        title: targetOnly || change === "不同题" ? "甲" : "核对",
        ...date(field, 1),
      },
      { title: "核对", ...date(field, coded ? 1 : 2) },
    ];
    if (targetOnly) tasks.push({ title: "核对", ...date(field, 1) });
    const { ids, order, refresh, get } = await setup(app, tasks);
    const [a, b, c] = ids;
    const next = [b, a, ...ids.slice(2)];
    const allow =
      ["不同题", "备注", "同号不变", "秒数"].includes(change) ||
      (pending && change === "先换回");
    const first = row(page, a),
      second = row(page, b);
    const down = first.getByRole("button", { name: /^下移 / });
    const captions = () => rows(page).locator(".task-content").allInnerTexts();
    const old = await captions();
    expect(old[0]).not.toBe(old[1]);
    const holdRequest = pending && app.holdNextRequest("reorder");
    let release;
    if (drag) {
      const grip = first.locator("[draggable=true]");
      await grip.hover();
      const start = await grip.boundingBox(),
        end = await second.boundingBox();
      await page.mouse.down();
      const begin = () =>
        page.mouse.move(start.x - 10, start.y + start.height / 2, { steps: 6 });
      const enter = async () => {
        await page.mouse.move(end.x + 50, end.y + end.height / 2, {
          steps: 10,
        });
        await page.mouse.move(end.x + 51, end.y + end.height / 2);
      };
      if (kind !== "起拖前") await begin();
      if (kind === "落点上") await enter();
      release = async () => {
        if (kind === "起拖前") await begin();
        if (kind !== "落点上") await enter();
        await page.mouse.up();
      };
    } else
      release = await hold(
        page,
        kind === "上移" ? second.getByRole("button", { name: /^上移 / }) : down,
        kind !== "上移",
      );
    if (pending) {
      await release();
      expect((await holdRequest.received).order).toEqual(next);
    }
    let before;
    try {
      for (const [i, id] of (targetOnly ? [c, b] : [a, b]).entries()) {
        const edit =
          change === "备注"
            ? { notes: "原定" }
            : date(field, coded ? 2 : change === "秒数" ? i + 1 : 2 - i);
        if (change === "秒数")
          edit.due.at = edit.due.at.replace(":00Z", ":30Z");
        await call("update_task", { id, ...edit });
      }
      if (!pending) {
        await refresh();
        if (["互换", "先换回"].includes(change))
          expect(await captions()).toEqual([old[1], old[0]]);
      }
      if (change === "先换回") {
        for (const [i, id] of ids.entries())
          await call("update_task", { id, ...date(field, i + 1) });
        if (!pending) {
          await refresh();
          expect(await captions()).toEqual(old);
        }
      }
      before = await call("workspace_meta");
    } finally {
      if (pending) holdRequest.release();
    }
    if (pending) {
      const status = await holdRequest.delivered.then(
        () => "saved",
        (e) => e.message,
      );
      expect(status).toBe(allow ? "saved" : "stale_version");
      if (!allow) await expect(page.getByRole("alert")).toContainText("已更新");
    } else {
      const saved = allow && app.observeReply("reorder");
      await release();
      if (saved) await saved;
      await paint(page);
    }
    expect(app.requests("reorder").map((r) => r.order)).toEqual(
      pending || allow ? [next] : [],
    );
    if (!allow) {
      if (!pending) await expect(interrupted(page)).toBeVisible();
      expect(await call("workspace_meta")).toEqual(before);
      await app.restart();
      expect(await order()).toEqual(ids);
      await jump(page, "list/inbox");
      await expect(rows(page)).toHaveCount(ids.length);
      const saved = app.observeReply("reorder");
      await down.click();
      await saved;
      expect(app.requests("reorder")).toHaveLength(pending ? 2 : 1);
    }
    await app.restart();
    expect(await order()).toEqual(next);
    for (const [i, id] of ids.entries()) {
      const task = await get(id);
      if (change === "备注") expect(task.notes).toBe("原定");
      else if (change === "秒数") expect(task.due.at).toContain(":30");
      else
        expect(task).toMatchObject(
          date(
            field,
            coded
              ? 2
              : change === "先换回"
                ? i + 1
                : targetOnly
                  ? [1, 1, 2][i]
                  : 2 - i,
          ),
        );
    }
  });
}

for (const [left, right] of [
  ["核对", "\uFEFF核对"],
  ["核对\uFEFF", "核对"],
  ["核对", "核对"],
  ["核对", "复核"],
]) {
  test(
    "按字段识别标题 · " +
      [left, right].map((v) => v.replace("\uFEFF", "[BOM]")).join(" / "),
    async ({ app }) => {
      const { call, page } = app;
      const { ids, refresh, get } = await setup(app, [
        { title: left },
        { title: right },
      ]);
      const [a, b] = ids;
      const distinct = right === "复核";
      for (const swap of [false, true]) {
        if (swap) {
          await call("update_task", { id: a, title: right });
          await call("update_task", { id: b, title: left });
          await refresh();
        }
        for (const id of ids) {
          const target = row(page, id),
            label = target.locator(".task-meta");
          const hint = distinct ? "" : "#" + id.slice(-8);
          expect(await label.innerText()).toBe(hint);
          if (!distinct) await expect(label).toBeVisible();
          await expect(target.locator(".star")).toHaveAccessibleDescription(
            hint,
          );
        }
      }
      const saved = app.observeReply("update_task");
      await row(page, b).locator(".star").press("Space");
      await saved;
      expect(app.requests("update_task").map((v) => v.id)).toEqual([b]);
      await app.restart();
      expect(await get(a)).toMatchObject({ title: right, priority: "normal" });
      expect(await get(b)).toMatchObject({
        title: left,
        priority: "important",
      });
    },
  );
}

// The changed task is the neighbour, not the target. Even the target's
// version and visible dates stay the same while its distinguishing mark changes.
for (const [action, op, conflict] of [
  ["完成", "set_task_completed", true],
  ["标星", "update_task", true],
  ["选择", "check_task_selection", true],
  ["恢复", "restore_task", true],
  ["标星", "update_task", false],
  ["选择", "check_task_selection", false],
])
  test(
    "同题旁项在途 · " + action + (conflict ? " · 同日" : " · 仍可区分"),
    async ({ app }) => {
      const { page, call } = app;
      const {
        ids: [a, b],
        get,
      } = await setup(app, [
        { title: "Café", ...date("计划", 1) },
        { title: "\uFEFFCafe\u0301", ...date("计划", 2) },
      ]);
      const restore = action === "恢复";
      const selection = action === "选择";
      if (restore) {
        await call("delete_task", { id: a });
        await jump(page, "trash");
        await expect(rows(page)).toHaveCount(1);
      }
      if (selection)
        await page.getByRole("button", { name: "选择", exact: true }).click();
      const target = row(page, a);
      const control = restore
        ? target.getByRole("button", { name: "恢复任务" })
        : selection
          ? target.getByRole("checkbox")
          : target.locator(action === "完成" ? ".toggle-complete" : ".star");
      const before = await get(a);
      const held = app.holdNextRequest(op);
      await control.click();
      const request = await held.received;
      let snapshot;
      try {
        await call("update_task", { id: b, ...date("计划", conflict ? 1 : 3) });
        if (restore) await call("delete_task", { id: b });
        snapshot = await call("workspace_meta");
        expect(await get(a)).toEqual(before);
      } finally {
        held.release();
      }
      if (conflict) {
        await expect(held.delivered).rejects.toThrow("stale_version");
        await expect(page.getByRole("alert")).toContainText("已更新");
        expect(await call("workspace_meta")).toEqual(snapshot);
        expect(await get(a)).toEqual(before);
        expect(app.requests(op)).toHaveLength(1);
        expect(request.expected_row).toEqual(
          restore
            ? null
            : { planned_date: "2027-01-11", due_day: null, due_minute: null },
        );
        await expect(target.locator(".task-meta")).toContainText(
          "#" + a.slice(-8),
        );
        const next = app.observeReply(op);
        await control.click();
        await next;
        expect(app.requests(op)[1].expected_row).toEqual({
          code: "#" + a.slice(-8),
        });
      } else await held.delivered;
      expect(app.requests(op).map((x) => x.id)).toEqual(
        conflict ? [a, a] : [a],
      );
      if (selection) {
        await expect(control).toBeChecked();
        expect(await call("workspace_meta")).toEqual(snapshot);
      }
      await app.restart();
      expect(await get(a)).toMatchObject(
        selection
          ? before
          : action === "完成"
            ? { state: "completed" }
            : restore
              ? { deleted: false }
              : { priority: "important" },
      );
      expect(await get(b)).toMatchObject({
        ...date("计划", conflict ? 1 : 3),
        deleted: restore,
        state: "open",
        priority: "normal",
      });
    },
  );
