import { test, expect, jump, hold } from "./fixture.mjs";
import { useEnglish } from "./input-refresh.mjs";

const op = "set_task_completed";
const day = "2027-01-31";
const item = { title: "周报", planned_date: day };
const select = (p, d = day) => p.locator("#day-" + d);
const title = (p, id) => p.locator('.calendar-task[id$="-' + id + '"]');
const toggle = (p, id) =>
  p.locator('.calendar-entry .toggle-complete[id$="-' + id + '"]');
const button = (p, name) => p.getByRole("button", { name, exact: true });
async function start(page, dim = "planned", undated = false) {
  await page.clock.setFixedTime(new Date("2027-01-31T15:59:00Z"));
  await page.reload();
  await jump(page, "calendar");
  if (dim === "due")
    await page.getByLabel("日期维度", { exact: true }).selectOption("due");
  if (undated) await select(page, "undated").click();
  await expect(select(page, undated ? "undated" : day)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
}
const settle = (p) =>
  p.evaluate(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );

for (const dim of ["planned", "due"])
  for (const undated of [true, false])
    test(
      "日历按当前范围完成、重开并保留标题入口 · " +
        dim +
        " · " +
        (undated ? "无日期" : "当天"),
      async ({ app }) => {
        const { page, call } = app;
        const task = {
          title: "日程",
          planned_date: dim === "planned" && !undated ? day : null,
          due:
            dim === "due" && !undated
              ? { at: "2027-01-30T17:20:03Z", timezone: "UTC" }
              : null,
        };
        const { id } = await call("save_task", { task });
        await start(page, dim, undated);
        const row = title(page, id),
          action = toggle(page, id);
        const minute = task.due ? "01:20" : null;
        const display = "日程" + (minute ? " · " + minute : "");
        await expect(row).toHaveAccessibleName(display);
        await expect(action).toHaveAccessibleName("完成 " + display);
        await expect(action).not.toHaveAttribute("aria-haspopup", "dialog");
        const done = app.observeReply(op);
        await action.press("Space");
        expect(await done).toMatchObject({
          id,
          state: "completed",
          completed_at: expect.any(String),
        });
        await expect(action).toHaveAccessibleName("重新打开 " + display);
        await expect(action).toBeFocused();
        await expect(action).toHaveClass(/checked/);
        expect(app.requests(op)).toMatchObject([
          {
            id,
            completed: true,
            expected_query: {
              dimension: dim,
              timezone: "Asia/Hong_Kong",
              ...(undated ? { undated: true } : { from: day, to: day }),
            },
            expected_row: {
              calendar: "zh-CN",
              day: undated ? "undated" : day,
              hint: null,
              minute,
            },
          },
        ]);
        await page.keyboard.press("Tab");
        await expect(row).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(page.locator("#detail-title")).toHaveValue("日程");
        await page.keyboard.press("Escape");
        await expect(row).toBeFocused();
        await app.restart();
        await expect(action).toHaveAccessibleName("重新打开 " + display);
        const reopen = app.observeReply(op);
        await action.click();
        expect(await reopen).toMatchObject({
          id,
          state: "open",
          completed_at: null,
        });
        await expect(action).toHaveAccessibleName("完成 " + display);
        expect(app.requests(op).map((i) => i.completed)).toEqual([true, false]);
        await app.restart();
        expect((await call("history", { id })).events).toHaveLength(3);
        expect(await call("get_task", { id })).toMatchObject({
          ...task,
          state: "open",
          completed_at: null,
        });
      },
    );

test("日历完成时同题同清单按当前维度区分，新增重名、字面碰撞或目标改期时由宿主拒绝", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", {
    task: { ...item, due: { date: "2027-02-01" } },
  });
  await start(page);
  const row = title(page, id),
    action = toggle(page, id);
  const original = await call("get_task", { id });
  const refuse = async (change) => {
    const dispatch = app.holdNextRequest(op);
    try {
      await action.click();
      await dispatch.received;
      await change();
    } finally {
      dispatch.release();
    }
    await expect(dispatch.delivered).rejects.toThrow(
      /stale_version|task_left_query/,
    );
    expect((await call("get_task", { id })).state).toBe("open");
  };
  let twin;
  await refuse(async () => {
    twin = await call("save_task", { task: item });
  });
  await expect(row).toHaveText("周报 · 收集箱 · #" + id.slice(-8));
  await expect(action).toHaveAccessibleName("完成 " + (await row.innerText()));
  const literal = await row.innerText();
  await refuse(async () => {
    await call("save_task", { task: { ...item, title: literal } });
  });
  await expect(row).not.toHaveText(literal);
  await expect(action).toHaveAccessibleName("完成 " + (await row.innerText()));
  expect((await call("get_task", { id })).version).toBe(original.version);
  await refuse(async () => {
    await call("update_task", { id, planned_date: "2027-01-30" });
  });
  await expect(row).toHaveCount(0);
  await expect(toggle(page, twin.id)).toHaveAccessibleName("完成 周报");
  const done = app.observeReply(op);
  await toggle(page, twin.id).click();
  expect((await done).id).toBe(twin.id);
  await app.restart();
  expect((await call("get_task", { id })).state).toBe("open");
  expect((await call("get_task", { id: twin.id })).state).toBe("completed");
  expect(app.requests(op).map((q) => q.id)).toEqual([id, id, id, twin.id]);
});

test("日历字面标题与完成冲突提示分开，真实重开仅作用于冲突项", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: item });
  const warning = "完成状态有冲突",
    literal = item.title + " · " + warning;
  const peer = await call("save_task", { task: { ...item, title: literal } });
  await call("test_prepare_peer", [{ op, input: { id, completed: true } }]);
  await call(op, { id, completed: true });
  await call("test_merge_peer");
  expect((await call("get_task", { id })).conflicts.decision).toHaveLength(2);
  await start(page);
  await expect(button(page, literal)).toHaveCount(1);
  await expect(title(page, peer.id)).toHaveText(literal);
  await expect(title(page, id)).toHaveText(item.title);
  await expect(title(page, id)).toHaveAccessibleDescription(warning);
  await expect(toggle(page, id)).toHaveAccessibleDescription(warning);
  await expect(page.getByText(warning, { exact: true })).toBeVisible();
  const done = app.observeReply(op);
  await button(page, "重新打开 周报").click();
  expect((await done).id).toBe(id);
  await expect(toggle(page, id)).toHaveAccessibleName("完成 周报");
  await expect(page.getByText(warning, { exact: true })).toHaveCount(0);
  await app.restart();
  expect((await call("get_task", { id })).state).toBe("open");
  expect((await call("history", { id: peer.id })).events).toHaveLength(1);
});

test("日历完成结果未知且读取失败，普通列表不能绕过，核对后按实际状态重开", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: item });
  await start(page);
  const lost = app.dropNextReply(op),
    readLost = app.dropNextReply("get_task");
  await toggle(page, id).click();
  await lost;
  await readLost;
  await expect(button(page, "重新核对")).toBeVisible();
  await jump(page, "all");
  await page.locator(".toggle-complete").click();
  await settle(page);
  expect(app.requests(op)).toHaveLength(1);
  await button(page, "重新核对").click();
  await expect(page.getByRole("alert")).toContainText("周报 · 已完成");
  await button(page, "已核对当前状态").click();
  await jump(page, "calendar");
  const action = toggle(page, id);
  await expect(action).toHaveAccessibleName("重新打开 周报");
  const reopen = app.observeReply(op);
  await action.press("Enter");
  expect((await reopen).state).toBe("open");
  await app.restart();
  expect((await call("history", { id })).events).toHaveLength(3);
  expect(app.requests(op).map((q) => q.completed)).toEqual([true, false]);
});

test("日历完成等待中可操作其他任务，移焦后原回执不改焦点", async ({ app }) => {
  const { page, call } = app;
  const {
    tasks: [a, b],
  } = await call("create_tasks", {
    tasks: [item, { ...item, title: "第二项" }],
  });
  await start(page);
  const blocked = app.holdNextReply(op);
  try {
    const action = toggle(page, a.id);
    await action.press("Enter");
    await blocked.received;
    await action.press("Enter");
    const reply = app.observeReply(op);
    await toggle(page, b.id).press("Space");
    expect((await reply).id).toBe(b.id);
    await expect(toggle(page, b.id)).toHaveAccessibleName("重新打开 第二项");
    await expect(toggle(page, b.id)).toBeFocused();
    expect(app.requests(op).map((q) => q.id)).toEqual([a.id, b.id]);
  } finally {
    blocked.release();
  }
  await blocked.delivered;
  await expect(toggle(page, a.id)).toHaveAccessibleName("重新打开 周报");
  await expect(toggle(page, b.id)).toBeFocused();
  await app.restart();
  expect((await call("snapshot")).tasks.map((t) => t.state)).toEqual([
    "completed",
    "completed",
  ]);
});

test("日历未核实区分提示时原位重试，提交后收到相反状态只核对事实", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: item });
  await start(page);
  const action = toggle(page, id);
  await expect(action).toHaveAccessibleName("完成 周报");
  await page.evaluate(() => {
    const send = window.listcoveTestTransport;
    let firstRead = true;
    window.listcoveTestTransport = async (cmd, args) => {
      const reply = await send(cmd, args);
      if (
        cmd === "dispatch" &&
        args.op === "search_tasks" &&
        args.input.calendar_lang &&
        firstRead
      ) {
        firstRead = false;
        delete reply.result.tasks[0].calendar_hint;
      }
      if (cmd === "dispatch" && args.op === "set_task_completed") {
        window.listcoveTestTransport = send;
        reply.result.state = "open";
        reply.result.completed_at = null;
      }
      return reply;
    };
  });
  await jump(page, "all");
  await jump(page, "calendar");
  await expect(page.getByRole("alert")).toContainText("日历任务未能核实");
  await expect(action).toHaveCount(0);
  expect(app.requests(op)).toHaveLength(0);
  await button(page, "重试").click();
  await action.click();
  await expect(page.getByRole("alert")).toContainText("周报 · 已完成");
  await expect(action).toHaveAccessibleName("重新打开 周报");
  await action.click();
  await settle(page);
  expect(app.requests(op)).toHaveLength(1);
  await button(page, "已核对当前状态").click();
  const reopen = app.observeReply(op);
  await action.click();
  expect((await reopen).state).toBe("open");
  expect(app.requests(op)).toHaveLength(2);
  expect((await call("history", { id })).events).toHaveLength(3);
});

test("完成后移出未完成筛选，焦点回当天，解除条件后可重开", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: item });
  await start(page);
  await button(page, "筛选").click();
  await page.getByLabel("完成状态", { exact: true }).selectOption("open");
  const confirmed = app.observeReply(op);
  await toggle(page, id).press("Space");
  await confirmed;
  await expect(toggle(page, id)).toHaveCount(0);
  await expect(select(page)).toBeFocused();
  expect(app.requests(op)[0].expected_query).toMatchObject({
    state: "open",
    from: day,
    to: day,
  });
  await page.getByLabel("完成状态", { exact: true }).selectOption("all");
  await expect(toggle(page, id)).toHaveAccessibleName("重新打开 周报");
  const next = app.observeReply(op);
  await toggle(page, id).click();
  expect((await next).state).toBe("open");
});

test("日历当日任务按住空格期间跨月不补发，主动完成后跨日保留明确选择", async ({
  app,
}) => {
  const { page, call } = app,
    nextDay = "2027-02-01";
  const {
    tasks: [a, b],
  } = await call("create_tasks", {
    tasks: [item, { ...item, planned_date: nextDay }],
  });
  await start(page);
  const release = await hold(page, toggle(page, a.id), true);
  await page.clock.setFixedTime(new Date("2027-01-31T16:00:02Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(toggle(page, b.id)).toBeVisible();
  await release();
  await settle(page);
  expect(app.requests(op)).toHaveLength(0);
  const done = app.observeReply(op);
  await toggle(page, b.id).click();
  expect((await done).id).toBe(b.id);
  await page.clock.setFixedTime(new Date("2027-02-01T16:00:02Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(".eyeline")).toHaveText("2027年2月2日");
  await expect(select(page, nextDay)).toHaveAttribute("aria-pressed", "true");
  await expect(toggle(page, b.id)).toHaveAccessibleName("重新打开 周报");
  expect((await call("get_task", { id: a.id })).state).toBe("open");
});

for (const [action, keyboard, update] of [
  ["完成", true, "备注"],
  ["完成", false, "备注"],
  ["详情", true, "备注"],
  ["详情", false, "备注"],
  ["完成", false, "改名后还原"],
  ["详情", true, "改名后还原"],
  ["完成", true, "移焦"],
  ["详情", false, "等待中松开"],
]) {
  test(
    "按住日历" +
      action +
      "时刷新 · " +
      (keyboard ? "空格 · " : "鼠标 · ") +
      update,
    async ({ app }) => {
      const { page, call } = app;
      const { id } = await call("save_task", { task: item });
      await start(page);
      const open = action === "详情";
      const control = open ? title(page, id) : toggle(page, id);
      const release = await hold(page, control, keyboard);
      const held = app.holdNextReply("search_tasks");
      const panel = page.locator(".calendar .panel");
      const change = update === "改名后还原";
      const latest = await call("update_task", {
        id,
        notes: "远端备注",
        ...(change && { title: "变更" }),
      });
      try {
        await app.notify();
        await held.received;
        await expect(panel).toHaveAttribute("aria-busy", "true");
        await expect(control).toBeHidden();
        if (update === "移焦") await select(page).focus();
        if (update === "等待中松开") await release();
      } finally {
        held.release();
      }
      await held.delivered;
      await expect(panel).toHaveAttribute("aria-busy", "false");
      if (change) {
        await expect(title(page, id)).toHaveText("变更");
        await call("update_task", { id, title: item.title });
        await app.notify();
        await expect(title(page, id)).toHaveText(item.title);
      }
      if (update !== "等待中松开") await release();
      if (update !== "备注") {
        await settle(page);
        expect(app.requests(op)).toHaveLength(0);
        await expect(page.getByRole("dialog")).toHaveCount(0);
        if (update === "移焦") await expect(select(page)).toBeFocused();
        await control.click();
      }
      if (open) {
        await expect(page.getByRole("dialog").getByLabel("备注")).toHaveValue(
          "远端备注",
        );
        await page.keyboard.press("Escape");
        await expect(control).toBeFocused();
        expect(app.requests(op)).toHaveLength(0);
      } else {
        await expect(control).toHaveAccessibleName("重新打开 周报");
        expect(app.requests(op)).toHaveLength(1);
        if (!change)
          expect(app.requests(op)[0].expected_version).toBe(latest.version);
      }
      await app.restart();
      expect(await call("get_task", { id })).toMatchObject({
        notes: "远端备注",
        state: open ? "open" : "completed",
      });
    },
  );
}

test("日历长按回车在按下时已完成，刷新等待后恢复同一控件且不重复写", async ({
  app,
}) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: item });
  await start(page);
  const control = toggle(page, id);
  await control.focus();
  const held = app.holdNextReply("search_tasks");
  try {
    await page.keyboard.down("Enter");
    await held.received;
    await expect(select(page)).toBeFocused();
  } finally {
    held.release();
  }
  await held.delivered;
  await expect(control).toHaveAccessibleName("重新打开 周报");
  await expect(control).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await settle(page);
  expect(app.requests(op).map((q) => q.id)).toEqual([id]);
  expect((await call("get_task", { id })).state).toBe("completed");
});

test("日历短窗长标题英文，完成状态与实际目标一致，连续操作不会因重读跳位", async ({
  app,
}) => {
  const { page, call } = app;
  await useEnglish(page);
  await call("create_tasks", {
    tasks: Array.from({ length: 12 }, (_, i) => ({
      ...item,
      title: "Read " + "Q".repeat(31) + " " + i,
    })),
  });
  await start(page);
  await page.setViewportSize({ width: 340, height: 360 });
  const actions = page.locator(".calendar-entry .toggle-complete");
  await expect(actions).toHaveCount(12);
  await page.locator("main").evaluate((m) => (m.scrollTop = m.scrollHeight));
  await settle(page);
  const coords = async () =>
    actions.evaluateAll((rows) =>
      rows.slice(-2).map((el) => {
        const r = el.getBoundingClientRect();
        return {
          id: el
            .closest(".calendar-entry")
            .querySelector(".calendar-task")
            .id.split("-")
            .slice(5)
            .join("-"),
          label: el.getAttribute("aria-label"),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
        };
      }),
    );
  const [a, b] = await coords();
  const scroll = () => page.locator("main").evaluate((m) => m.scrollTop);
  const before = await scroll();
  expect(a.label).toMatch(/^Complete Read /);
  expect(b.y).toBeLessThan(360);
  const pending = app.holdNextReply("search_tasks");
  const first = app.observeReply(op);
  try {
    await page.mouse.click(a.x, a.y);
    await first;
    await pending.received;
    await expect(actions).toHaveCount(0);
    expect(await scroll()).toBe(before);
    await expect(
      page.locator("main").evaluate((m) => m.scrollWidth <= m.clientWidth),
    ).resolves.toBe(true);
  } finally {
    pending.release();
  }
  await pending.delivered;
  await expect(actions).toHaveCount(12);
  const moved = await coords();
  expect(Math.abs(moved[1].y - b.y)).toBeLessThan(1);
  const next = app.observeReply(op);
  await page.mouse.click(b.x, b.y);
  await next;
  expect(app.requests(op).map((q) => q.id)).toEqual([a.id, b.id]);
  await app.restart();
  expect(
    (await call("snapshot")).tasks
      .filter((t) => t.state === "completed")
      .map((t) => t.id)
      .sort(),
  ).toEqual([a.id, b.id].sort());
});
