import path from "node:path";
import { test as base, expect, jump, startHost } from "./fixture.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const create = (page) => button(page, "创建限时邀请");
const copy = (page) => button(page, "复制邀请");

// Never put the invitation in an assertion, locator, OS clipboard or attachment.
// Only the isolated hosts receive it, even on the rejection paths.
const test = base.extend({
  devices: async ({ app }, use) => {
    const b = startHost(path.join(app.directory, "B"));
    const c = startHost(path.join(app.directory, "C"));
    try {
      for (const call of [app.call, b.command, c.command])
        await call("sync_auto", { enabled: false });
      const isolateClipboard = () => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: undefined,
        });
        document.execCommand = () => false;
      };
      await app.page.context().addInitScript(isolateClipboard);
      await app.page.evaluate(isolateClipboard);
      await app.page.clock.install();
      await use({ b: b.command, c: c.command });
    } finally {
      await Promise.all([b.stop(), c.stop()]);
    }
  },
});
test.use({ screenshot: "off", video: "off", trace: "off" });

const display = (page) =>
  page.evaluate(() => ({
    qr: !!document.querySelector("svg.invite-code"),
    text: !!document.querySelector("textarea[readonly]"),
    expiry: [...document.querySelectorAll("p")].some((p) =>
      p.textContent.includes("有效至"),
    ),
    copy: [...document.querySelectorAll("button")].some(
      (b) => b.textContent === "复制邀请" && !b.disabled,
    ),
  }));
const shown = { qr: true, text: true, expiry: true, copy: true };
const hidden = { qr: false, text: false, expiry: false, copy: false };
const read = (page) =>
  page.evaluate(() => document.querySelector("textarea[readonly]")?.value);

async function issue(page) {
  if (!(await create(page).count())) await jump(page, "devices");
  await create(page).click();
  await expect.poll(() => display(page)).toEqual(shown);
  const invitation = await read(page);
  expect(Boolean(invitation)).toBe(true);
  return invitation;
}

async function join(call, invitation) {
  const { workspace_id } = await call("workspace_meta");
  return call("sync_join", { invitation, expected_workspace_id: workspace_id })
    .then((r) => r.status)
    .catch((e) =>
      e.message.includes("request not accepted") ? "refused" : "unexpected",
    );
}

async function poll(app) {
  const received = app.observeReply("sync_status");
  await app.page.clock.fastForward(5100);
  await received;
}

async function delayedPoll(app) {
  const poll = app.holdNextReply("sync_status");
  await app.page.clock.fastForward(5100);
  await poll.received;
  return poll;
}

async function clipboard(page, mode = "writeText") {
  await page.evaluate((mode) => {
    const value = document.querySelector("textarea[readonly]").value;
    window.copies = [];
    const record = (text) =>
      window.copies.push(
        text === (mode === "selection" ? value.slice(2, 12) : value),
      );
    if (mode === "legacy") {
      Object.defineProperty(navigator, "clipboard", { value: undefined });
      document.execCommand = (op) => {
        if (op !== "copy") return false;
        const field = document.activeElement;
        record(field.value.slice(field.selectionStart, field.selectionEnd));
        return true;
      };
      return;
    }
    Object.defineProperty(navigator, "clipboard", {
      value:
        mode === "item"
          ? {
              write: async ([entry]) =>
                record(await (await entry.getType("text/plain")).text()),
            }
          : { writeText: async (text) => record(text) },
    });
  }, mode);
  return () => page.evaluate(() => window.copies);
}

test("确认后撤下单次邀请，原设备可续配，第三台设备和移除后的直连被拒", async ({
  app,
  devices: { b, c },
}) => {
  const { page, call } = app;
  const invitation = await issue(page);
  expect(await join(b, invitation)).toBe("pending");
  await poll(app);
  await button(page, "确认此设备").click();
  await expect(button(page, "移除")).toBeEnabled();
  const confirmed = await display(page);
  expect(await join(b, invitation)).toBe("paired");
  await b("sync_now");
  expect(await join(c, invitation)).toBe("refused");
  expect((await c("sync_status")).peers.length).toBe(0);
  expect((await call("sync_status")).peers.length).toBe(1);
  await button(page, "移除").click();
  await button(page, "确认移除此直连设备").click();
  await expect(button(page, "移除")).toHaveCount(0);
  const removed = await display(page);
  await expect(b("sync_now")).rejects.toThrow();
  expect(await join(b, invitation)).toBe("refused");
  expect((await call("sync_status")).peers.length).toBe(0);
  for (const op of ["sync_invite", "sync_confirm", "sync_remove"])
    expect(app.requests(op).length).toBe(1);
  expect({ confirmed, removed }).toEqual({
    confirmed: hidden,
    removed: hidden,
  });
});

test("另一窗口换码时立即暂停展示，旧轮询迟到不能撤销新结果", async ({
  app,
  devices: { b, c },
}) => {
  const { page } = app;
  const second = await app.openWindow();
  try {
    const previous = await issue(page);
    await jump(second, "devices");
    const old = await delayedPoll(app);
    const check = app.holdNextReply("sync_status");
    const next = await issue(second);
    await check.received;
    try {
      await expect.poll(() => display(page)).toEqual(hidden);
    } finally {
      check.release();
    }
    await check.delivered;
    await expect(page.getByText(/请创建新邀请/)).toBeVisible();
    old.release();
    await old.delivered;
    expect(await display(page)).toEqual(hidden);
    expect(await display(second)).toEqual(shown);
    expect(await join(b, previous)).toBe("refused");
    expect(await join(c, next)).toBe("pending");
    for (const view of [page, second])
      expect(app.requests("sync_invite", view).length).toBe(1);
  } finally {
    await second.close();
  }
});

for (const committed of [true, false])
  test(
    (committed ? "换码后丢回执" : "换码请求未送达") +
      "且补读失败，重试仅重读并核对原码是否有效",
    async ({ app, devices: { b, c } }) => {
      const { page } = app;
      const previous = await issue(page);
      const old = await delayedPoll(app);
      const lost = committed
        ? app.dropNextReply("sync_invite")
        : app.failNextRead("sync_invite");
      app.failNextRead("sync_status");
      await create(page).click();
      const issued = await lost;
      await expect(page.getByText(/尚未核对同步状态/)).toBeVisible();
      old.release();
      await old.delivered;
      expect(await display(page)).toEqual(hidden);
      const check = app.holdNextReply("sync_status");
      try {
        await button(page, "重试").click();
        await check.received;
        expect(await display(page)).toEqual(hidden);
      } finally {
        check.release();
      }
      await check.delivered;
      await expect(create(page)).toBeEnabled();
      expect(await display(page)).toEqual(committed ? hidden : shown);
      if (committed) {
        await expect(page.getByText(/请创建新邀请/)).toBeVisible();
        expect(await join(b, previous)).toBe("refused");
        expect(await join(c, issued.invitation)).toBe("pending");
      } else {
        expect((await read(page)) === previous).toBe(true);
        expect(await join(b, previous)).toBe("pending");
        expect(await join(c, previous)).toBe("refused");
      }
      expect(app.requests("sync_invite").length).toBe(2);
    },
  );

test("确认回执丢失后不重复确认，重启仍仅接受原设备完成配对", async ({
  app,
  devices: { b, c },
}) => {
  const { page } = app;
  const invitation = await issue(page);
  expect(await join(b, invitation)).toBe("pending");
  await poll(app);
  const accepted = app.dropNextReply("sync_confirm");
  app.failNextRead("sync_status");
  await button(page, "确认此设备").click();
  expect((await accepted).status).toBe("accepted");
  await expect(page.getByText(/尚未核对同步状态/)).toBeVisible();
  expect(await display(page)).toEqual(hidden);
  await button(page, "重试").click();
  await expect(button(page, "移除")).toBeEnabled();
  expect(await display(page)).toEqual(hidden);
  for (const op of ["sync_invite", "sync_confirm"])
    expect(app.requests(op).length).toBe(1);
  await app.restart();
  await jump(page, "devices");
  await expect(button(page, "移除")).toBeEnabled();
  expect(await display(page)).toEqual(hidden);
  expect(await join(c, invitation)).toBe("refused");
  expect(await join(b, invitation)).toBe("paired");
  await b("sync_now");
});

test("切库后旧邀请与旧轮询失效，在新库重新签发可配对", async ({
  app,
  devices: { b, c },
}) => {
  const { page } = app;
  const second = await app.openWindow();
  try {
    const previous = await issue(page);
    const file = path.join(app.directory, "source.lcb");
    await b("backup", { path: file });
    await jump(second, "data");
    app.files.open = file;
    await button(second, "选择备份…").click();
    const old = await delayedPoll(app);
    await button(second, "恢复到本机").click();
    await expect(second.getByText(/恢复完成/)).toBeVisible();
    await app.notify();
    await expect.poll(() => display(page)).toEqual(hidden);
    old.release();
    await old.delivered;
    await expect(create(page)).toBeEnabled();
    expect(await display(page)).toEqual(hidden);
    expect(await join(c, previous)).toBe("refused");
    const next = await issue(page);
    expect(await join(c, next)).toBe("pending");
    expect(app.requests("sync_invite").length).toBe(2);
  } finally {
    await second.close();
  }
});

for (const mode of ["writeText", "item", "legacy", "selection"])
  test(
    {
      writeText: "文本框复制",
      item: "复制邀请",
      legacy: "无剪贴板 API 时的复制",
      selection: "复制所选片段",
    }[mode] + "仅写入已核对的原码，换码尚未通知时也不写入旧码",
    async ({ app, devices: { b, c } }) => {
      const { page } = app;
      const previous = await issue(page);
      const copies = await clipboard(page, mode);
      const activate = () =>
        mode !== "writeText" && mode !== "selection"
          ? copy(page).click()
          : page.evaluate((mode) => {
              const input = document.querySelector("textarea[readonly]");
              input.select();
              if (mode === "selection") input.setSelectionRange(2, 12);
              input.dispatchEvent(
                new ClipboardEvent("copy", {
                  bubbles: true,
                  cancelable: true,
                }),
              );
            }, mode);
      const reads = app.requests("sync_status").length;
      const check = app.holdNextReply("sync_status");
      try {
        await activate();
        await check.received;
        expect(await copies()).toEqual([]);
        await expect.poll(() => display(page)).toEqual(hidden);
      } finally {
        check.release();
      }
      await check.delivered;
      await expect(create(page)).toBeEnabled();
      expect(await copies()).toEqual([true]);
      await expect(
        page.getByText(mode === "selection" ? "所选文字已复制" : "邀请已复制"),
      ).toBeVisible();
      expect(app.requests("sync_status").length - reads).toBe(1);
      // A direct host command bypasses the fixture's window notifications.
      const replacement = await app.call("sync_invite");
      await activate();
      await expect(page.getByText(/请创建新邀请/)).toBeVisible();
      expect(await display(page)).toEqual(hidden);
      expect(await copies()).toEqual([true]);
      expect(await join(b, previous)).toBe("refused");
      expect(await join(c, replacement.invitation)).toBe("pending");
      expect(app.requests("sync_invite").length).toBe(1);
    },
  );

test("点击复制时刚好到期，未等下一轮刷新也不能复制", async ({
  app,
  devices,
}) => {
  const { page } = app;
  const result = app.observeReply("sync_invite");
  await issue(page);
  const copies = await clipboard(page);
  await page.evaluate(
    (expiry) => {
      document.addEventListener(
        "click",
        () => {
          Date.now = () => expiry;
        },
        { capture: true, once: true },
      );
    },
    (await result).expires_at * 1000,
  );
  await copy(page).click();
  await expect(create(page)).toBeEnabled();
  expect(await copies()).toEqual([]);
  expect(await display(page)).toEqual(hidden);
  expect(app.requests("sync_invite").length).toBe(1);
});

test("轮询尚未返回时按期撤下邀请码，迟到的有效状态不能重新显示", async ({
  app,
  devices,
}) => {
  const { page } = app;
  await issue(page);
  const old = await delayedPoll(app);
  try {
    await page.clock.fastForward(300000);
    await expect.poll(() => display(page)).toEqual(hidden);
    await expect(page.getByText(/请创建新邀请/)).toBeVisible();
  } finally {
    old.release();
  }
  await old.delivered;
  expect(await display(page)).toEqual(hidden);
  expect(app.requests("sync_invite").length).toBe(1);
});

test("剪贴板拒绝写入时不报成功，期间换码也不恢复旧码或泄漏未处理错误", async ({
  app,
  devices: { b, c },
}) => {
  const { page } = app;
  let errors = 0;
  page.on("pageerror", () => errors++);
  const previous = await issue(page);
  await page.evaluate(() => {
    window.fallbacks = 0;
    document.execCommand = () => {
      window.fallbacks++;
      return false;
    };
    Object.defineProperty(navigator, "clipboard", {
      value: {
        write: async () => {
          throw Error("denied");
        },
      },
    });
  });
  await copy(page).press("Space");
  await expect(page.getByText("无法复制邀请。")).toBeVisible();
  expect(await display(page)).toEqual(shown);
  const check = app.holdNextRequest("sync_status");
  let replacement;
  try {
    await copy(page).click();
    await check.received;
    replacement = await app.call("sync_invite");
  } finally {
    check.release();
  }
  await check.delivered;
  await expect(page.getByText(/请创建新邀请/)).toBeVisible();
  await expect(page.getByText("邀请已复制")).toHaveCount(0);
  expect(await display(page)).toEqual(hidden);
  expect(await join(b, previous)).toBe("refused");
  expect(await join(c, replacement.invitation)).toBe("pending");
  expect(await page.evaluate(() => window.fallbacks)).toBe(0);
  expect(errors).toBe(0);
});

for (const confirmFirst of [true, false]) {
  test(
    "副窗口确认在复制核对回执" +
      (confirmFirst ? "之前" : "之后") +
      "，撤码同时撤下复制提示",
    async ({ app, devices: { b, c } }) => {
      const { page } = app;
      const other = await app.openWindow();
      try {
        const ticket = await issue(page);
        const copies = await clipboard(page, "item");
        expect(await join(b, ticket)).toBe("pending");
        await jump(other, "devices");
        const confirm = async () => {
          await button(other, "确认此设备").click();
          await expect(button(other, "移除")).toBeEnabled();
        };
        await expect(button(other, "确认此设备")).toBeEnabled();
        const read = app.holdNextReply("sync_status");
        try {
          await copy(page).press("Space");
          expect((await read.received).pending).toHaveLength(1);
          if (confirmFirst) await confirm();
        } finally {
          read.release();
        }
        await read.delivered;
        await expect(create(page)).toBeEnabled();
        const copied = page.getByText("邀请已复制");
        if (!confirmFirst) {
          await expect(copied).toBeVisible();
          await confirm();
        }
        await expect(page.getByText(/请创建新邀请/)).toBeVisible();
        expect(await display(page)).toEqual(hidden);
        expect(await copies()).toEqual(confirmFirst ? [] : [true]);
        expect(app.requests("sync_confirm", other)).toHaveLength(1);
        expect(await join(c, ticket)).toBe("refused");
        expect(await join(b, ticket)).toBe("paired");
        await expect(copied).toHaveCount(0);
      } finally {
        await other.close();
      }
    },
  );
}

for (const same of [true, false]) {
  test(
    "复制核对时副窗口移除" +
      (same ? "待确认" : "无关") +
      "设备，采用最新有效会话",
    async ({ app, devices: { b, c } }) => {
      const { page } = app;
      const other = await app.openWindow();
      try {
        const previous = await issue(page);
        expect(await join(b, previous)).toBe("pending");
        await jump(other, "devices");
        await button(other, "确认此设备").click();
        await expect(button(other, "移除")).toBeEnabled();
        expect(await join(b, previous)).toBe("paired");
        await b("sync_now");
        const next = await issue(page);
        expect(await join(same ? b : c, next)).toBe("pending");
        const copies = await clipboard(page, "item");
        const reads = () => app.requests("sync_status", page).length;
        const before = reads();
        const held = app.holdNextReply("sync_status");
        const newest = app.observeReply("sync_status");
        try {
          await copy(page).click();
          expect((await held.received).pending).toHaveLength(1);
          await button(other, "移除").click();
          await button(other, "确认移除此直连设备").click();
          await expect(button(other, "移除")).toHaveCount(0);
          const current = await newest;
          expect(current.peers).toHaveLength(0);
          expect(current.pending).toHaveLength(same ? 0 : 1);
          expect(Boolean(current.active_invitation)).toBe(!same);
        } finally {
          held.release();
        }
        await held.delivered;
        await expect(create(page)).toBeEnabled();
        expect(reads() - before).toBe(2);
        expect(await display(page)).toEqual(same ? hidden : shown);
        expect(await copies()).toEqual(same ? [] : [true]);
        await expect(page.getByText("邀请已复制")).toHaveCount(same ? 0 : 1);
        expect(app.requests("sync_invite", page)).toHaveLength(2);
        await expect(b("sync_now")).rejects.toThrow();
      } finally {
        await other.close();
      }
    },
  );
}

// Accept the verified bytes, but settle the permission prompt independently.
// Keep only booleans and counters outside this page, including on failure.
async function waitForPermission(page, selection = false) {
  await page.evaluate((partial) => {
    const input = document.querySelector("textarea[readonly]");
    const expected = partial ? input.value.slice(2, 12) : input.value;
    const counts = (window.copyCounts = {
      calls: 0,
      matches: 0,
      completed: 0,
      fallback: 0,
    });
    const deliver = async (read) => {
      counts.calls++;
      if ((await read()) === expected) counts.matches++;
      if (counts.calls !== 1) return;
      return new Promise((resolve, reject) => {
        window.settleCopy = (denied) => {
          counts.completed++;
          if (denied) reject(new Error("denied"));
          else resolve();
        };
      });
    };
    const fallback = () => {
      counts.fallback++;
      return false;
    };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: partial
        ? { writeText: (text) => deliver(() => text) }
        : {
            write: ([item]) =>
              deliver(async () => (await item.getType("text/plain")).text()),
            writeText: fallback,
          },
    });
    document.execCommand = fallback;
    if (partial) {
      input.setSelectionRange(2, 12);
      input.dispatchEvent(
        new ClipboardEvent("copy", { bubbles: true, cancelable: true }),
      );
    }
  }, selection);
  if (!selection) await copy(page).click();
  await page.waitForFunction(() => typeof window.settleCopy === "function");
  await expect(create(page)).toBeDisabled();
}
const finishCopy = (page, denied) =>
  page.evaluate((deny) => window.settleCopy(deny), denied);
async function checkFeedback(page, expected) {
  const counts = await page.evaluate(() => window.copyCounts);
  expect(counts).toEqual({ calls: 1, matches: 1, completed: 1, fallback: 0 });
  const feedback = await page.evaluate(() =>
    [...document.querySelectorAll('[role="status"],[role="alert"]')]
      .map((el) => el.textContent)
      .filter((text) =>
        ["无法复制邀请。", "邀请已复制", "所选文字已复制"].includes(text),
      ),
  );
  expect(feedback).toEqual(expected ? [expected] : []);
}

for (const denied of [true, false]) {
  for (const mode of ["不变", "移除无关设备", "换码"]) {
    test(
      "复制回执 · " + (denied ? "拒绝" : "成功") + " · " + mode,
      async ({ app, devices: { b, c } }) => {
        const { page } = app;
        const other = await app.openWindow();
        try {
          const original = await issue(page);
          expect(await join(b, original)).toBe("pending");
          await jump(other, "devices");
          await button(other, "确认此设备").click();
          await expect(button(other, "移除")).toBeEnabled();
          expect(await join(b, original)).toBe("paired");
          await b("sync_now");
          const live = await issue(page);
          expect(await join(c, live)).toBe("pending");
          const before = (await app.call("sync_status")).active_invitation;
          const reads = app.requests("sync_status").length;
          await waitForPermission(page);
          const replaced = mode === "换码";
          let replacement;
          if (mode !== "不变") {
            const observed = app.observeReply("sync_status");
            if (replaced) replacement = await issue(other);
            else {
              await button(other, "移除").click();
              await button(other, "确认移除此直连设备").click();
              await expect(button(other, "移除")).toHaveCount(0);
            }
            const latest = await observed;
            expect(latest.active_invitation === before).toBe(!replaced);
            expect(latest.pending.length).toBe(replaced ? 0 : 1);
          }
          await finishCopy(page, denied);
          await expect(create(page)).toBeEnabled();
          expect(await display(page)).toEqual(replaced ? hidden : shown);
          expect(app.requests("sync_status").length - reads).toBe(
            mode === "不变" ? 1 : 2,
          );
          await checkFeedback(
            page,
            replaced ? null : denied ? "无法复制邀请。" : "邀请已复制",
          );
          if (replaced) {
            expect(await join(c, live)).toBe("refused");
            expect(await join(c, replacement)).toBe("pending");
          } else {
            // A second deliberate activation must recheck this same invitation.
            await copy(page).press("Enter");
            await expect(create(page)).toBeEnabled();
            expect(await page.evaluate(() => window.copyCounts)).toEqual({
              calls: 2,
              matches: 2,
              completed: 1,
              fallback: 0,
            });
            await expect(page.getByText("邀请已复制")).toHaveCount(1);
            await expect(page.getByText("无法复制邀请。")).toHaveCount(0);
            expect(app.requests("sync_status").length - reads).toBe(
              mode === "不变" ? 2 : 3,
            );
          }
        } finally {
          await other.close();
        }
      },
    );
  }
}

for (const change of ["消费", "过期", "切库", "核对延迟", "核对失败"]) {
  test(
    "选区复制等待回执时" + change + "，仅为核实有效的邀请反馈",
    async ({ app, devices: { b, c } }) => {
      const { page } = app;
      const other = await app.openWindow();
      const valid = change.startsWith("核对");
      const delayed = change === "核对延迟";
      const failed = change === "核对失败";
      let held;
      try {
        const live = await issue(page);
        if (change === "消费") {
          expect(await join(b, live)).toBe("pending");
          await jump(other, "devices");
          await expect(button(other, "确认此设备")).toBeEnabled();
        }
        await waitForPermission(page, true);
        if (change === "消费") {
          await button(other, "确认此设备").click();
          await expect(button(other, "移除")).toBeEnabled();
          expect(await join(b, live)).toBe("paired");
        } else if (change === "过期") {
          await page.clock.fastForward(300000);
        } else if (change === "切库") {
          const file = path.join(app.directory, "new.lcb");
          await b("backup", { path: file });
          await jump(other, "data");
          app.files.open = file;
          await button(other, "选择备份…").click();
          await button(other, "恢复到本机").click();
          await expect(other.getByText(/恢复完成/)).toBeVisible();
          await app.notify();
          await expect(create(page)).toBeEnabled();
        } else {
          if (delayed) held = app.holdNextReply("sync_status");
          else app.failNextRead("sync_status");
          await page.evaluate(() =>
            window.listcoveNotify("invitation-changed"),
          );
          if (held) await held.received;
          else await expect(page.getByText(/尚未核对同步状态/)).toBeVisible();
        }
        await expect.poll(() => display(page)).toEqual(hidden);
        await finishCopy(page, failed);
        if (failed) await expect(button(page, "重试")).toBeEnabled();
        else await expect(create(page)).toBeEnabled();
        await checkFeedback(page, null);
        if (held) {
          held.release();
          await held.delivered;
        }
        if (failed) await button(page, "重试").click();
        if (valid) {
          await expect.poll(() => display(page)).toEqual(shown);
          await checkFeedback(
            page,
            failed ? "无法复制邀请。" : "所选文字已复制",
          );
          expect(await join(c, live)).toBe("pending");
        } else {
          expect(await display(page)).toEqual(hidden);
          if (change === "过期") {
            // Only the browser clock advanced. Re-align it with the issuing
            // host, then check that a new read cannot revive the expired UI.
            await page.clock.setFixedTime(new Date());
            const latest = app.observeReply("sync_status");
            await page.evaluate(() =>
              window.listcoveNotify("invitation-changed"),
            );
            await latest;
            await expect(page.getByText(/请创建新邀请/)).toBeVisible();
            expect(await display(page)).toEqual(hidden);
          }
          const next = await issue(page);
          expect(await join(c, next)).toBe("pending");
          await checkFeedback(page, null);
        }
      } finally {
        held?.release();
        await other.close();
      }
    },
  );
}

for (const replaced of [true, false]) {
  test(
    "邀请等待回执 · " + (replaced ? "同快照换写入者" : "原写入者只改任务"),
    async ({ app, devices: { c } }) => {
      const old = await app.openWindow();
      try {
        const { id } = await app.call("save_task", {
          task: { title: "同一任务" },
        });
        const backup = { path: path.join(app.directory, "same.lcb") };
        await app.call("backup", backup);
        const meta = await app.call("workspace_meta");
        await issue(old);
        await waitForPermission(old);
        if (replaced) {
          await app.restart(true, { keepOtherWindows: true });
          await app.call("restore_backup", backup);
        } else await app.call("update_task", { id, notes: "无关编辑" });
        const refreshed = app.observeReply("workspace_meta", () => true, old);
        await app.notify(old);
        const current = await refreshed;
        expect(current.workspace_id).toBe(meta.workspace_id);
        expect(current.revision === meta.revision).toBe(replaced);
        expect(current.writer_id !== meta.writer_id).toBe(replaced);
        // Release after the directory has rendered, without sending a
        // separate invitation event. Even a stale UI must settle the copy.
        await old.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        await finishCopy(old, false);
        await expect(create(old)).toBeEnabled();
        expect(await display(old)).toEqual(replaced ? hidden : shown);
        await checkFeedback(old, replaced ? null : "邀请已复制");
        if (replaced) {
          const next = await issue(old);
          expect(await join(c, next)).toBe("pending");
          await checkFeedback(old, null);
        } else expect(await join(c, await read(old))).toBe("pending");
      } finally {
        await old.close();
      }
    },
  );
}
