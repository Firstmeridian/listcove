import { expect, test } from "@playwright/test";

// Isolate focus, layout and draft behavior from domain tests in forms.spec.mjs.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const empty = {
      workspace_id: "layout",
      writer_id: "layout",
      revision: "genesis",
      lists: [{ id: "inbox", name: "Inbox", deleted: false }],
      groups: [],
      tags: [],
      views: [],
    };
    window.catalogFixture = empty;
    window.queryReads = [];
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      unregisterCallback: () => {},
      invoke: async (cmd, args) => {
        if (cmd === "plugin:event|listen") return 1;
        if (cmd === "dispatch" && args.op === "desktop_clock")
          return { day: "2026-12-13", offset: "+08:00" };
        if (cmd === "dispatch" && args.op === "list_timezones")
          return ["UTC", "Asia/Hong_Kong"];
        if (cmd === "dispatch" && args.op === "window_checkpoint")
          return { markers: [] };
        if (cmd === "dispatch" && args.op === "begin_window")
          return { retired: 0, checks: [] };
        if (cmd === "dispatch" && args.op === "workspace_meta") return empty;
        if (cmd === "dispatch" && args.op === "search_tasks") {
          window.queryReads.push(args.input);
          return { tasks: [], total: 0 };
        }
        throw Error("Unexpected command " + cmd + " " + args.op);
      },
    };
  });
  await page.goto("/");
});
test("空工作区草稿控件、焦点和短窗布局", async ({ page }, testInfo) => {
  await expect(page.locator(".empty-tasks")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("wide.png") });
  const input = page.locator("#quick-title");
  await input.fill("尚未保存");
  const q = page.locator(".composer");
  await q.getByRole("button", { name: "标签", exact: true }).click();
  await expect(page.getByLabel("搜索选项")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(
    q.getByRole("button", { name: "标签", exact: true }),
  ).toBeFocused();
  await page.locator("h1").click();
  await expect(q.getByLabel("备注")).toHaveCount(0);
  await input.focus();
  await expect(input).toHaveValue("尚未保存");
  await expect(q.getByLabel("备注")).toBeHidden();
  await q.getByRole("button", { name: "更多", exact: true }).click();
  await expect(q.getByLabel("备注")).toBeVisible();
  await page.setViewportSize({ width: 360, height: 380 });
  const open = page.getByRole("button", { name: "打开导航" });
  await expect(open).toHaveAttribute("aria-haspopup", "dialog");
  await open.press("Space");
  const d = page.getByRole("dialog");
  await expect(d).toBeVisible();
  await expect(d).toHaveAccessibleName("导航");
  await expect(d.getByRole("button", { name: /^关闭/ })).toHaveCount(1);
  await expect(d).toHaveCSS("margin-left", "0px");
  await page.keyboard.press("Shift+Tab");
  expect(await d.evaluate((x) => x.contains(document.activeElement))).toBe(
    true,
  );
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(open).toBeFocused();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await input.focus();
  await page.screenshot({ path: testInfo.outputPath("narrow-draft.png") });
  await q.getByRole("button", { name: "取消", exact: true }).click();
  await expect(input).toHaveValue("");
});

test("桌面导航完整显示默认分组，收起后折叠按钮与图标列对齐", async ({
  page,
}) => {
  const trash = page.locator('[data-nav="trash"]');
  await expect(trash).toBeInViewport({ ratio: 1 });
  const toggle = page.getByLabel("展开或折叠侧栏");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const centers = await page.locator(".sidebar").evaluate(async (rail) => {
    await Promise.all(
      rail.getAnimations().map((animation) => animation.finished),
    );
    return [".brand-mark", "[data-nav=all] svg", ".rail-bottom svg"].map(
      (sel) => {
        const box = rail.querySelector(sel).getBoundingClientRect();
        return box.x + box.width / 2;
      },
    );
  });
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("展开草稿和选择器响应减少动态效果偏好且可立即输入", async ({ page }) => {
  await page.evaluate(() => {
    window.opens = [];
    document.addEventListener("animationstart", ({ target }) => {
      if (target.matches(".composer .form-body, .popover"))
        window.opens.push(target.className);
    });
  });
  for (const reducedMotion of ["no-preference", "reduce"]) {
    await page.emulateMedia({ reducedMotion });
    await page.evaluate(() => {
      window.opens = [];
    });
    await page.locator("#quick-title").fill("保留这份草稿");
    await page
      .locator(".composer")
      .getByRole("button", { name: "所属清单", exact: true })
      .click();
    const search = page.getByLabel("搜索选项");
    await expect(search).toBeFocused();
    await page.keyboard.type("Inbox");
    await expect(search).toHaveValue("Inbox");
    if (reducedMotion === "reduce") {
      expect(
        await page
          .locator(".composer .form-body, .popover")
          .evaluateAll((panels) =>
            panels.map((panel) => getComputedStyle(panel).animationName),
          ),
      ).toEqual(["none", "none"]);
      expect(await page.evaluate(() => window.opens)).toEqual([]);
    } else {
      await expect
        .poll(() => page.evaluate(() => window.opens))
        .toEqual(["form-body", "popover"]);
    }
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(page.locator(".composer .form-body")).toHaveCount(0);
    await expect(page.locator("#quick-title")).toHaveValue("保留这份草稿");
  }
});

test("同一月份复用已查询任务，变更日期维度、月份和原生版本时重查", async ({
  page,
}) => {
  await page.locator('[data-nav="calendar"]').click();
  const monthReads = () =>
    page.evaluate(() => window.queryReads.filter((q) => q.from && q.to));
  await expect.poll(async () => (await monthReads()).length).toBe(1);
  for (const button of await page.locator(".day").all()) await button.click();
  expect((await monthReads()).length).toBe(1);
  await page.getByLabel("日期维度", { exact: true }).selectOption("due");
  await expect.poll(async () => (await monthReads()).length).toBe(2);
  await page.getByLabel("下个月", { exact: true }).click();
  await expect.poll(async () => (await monthReads()).length).toBe(3);
  await page.evaluate(() => {
    window.catalogFixture.revision = "new-change";
    window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(async () => (await monthReads()).length).toBe(4);
});
test("Chromium 输入法组合阶段的 Enter 保留草稿", async ({ page, context }) => {
  const title = page.locator("#quick-title");
  await title.focus();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Input.imeSetComposition", {
    text: "中文",
    selectionStart: 2,
    selectionEnd: 2,
  });
  await expect(title).toHaveValue("中文");
  await page.keyboard.press("Enter");
  await expect(page.locator(".composer [role=alert]")).toHaveCount(0);
  await expect(title).toHaveValue("中文");
  await cdp.send("Input.insertText", { text: "中文任务" });
  await expect(title).toHaveValue("中文任务");
  await cdp.detach();
});

test("设置页重试并刷新通知权限和最近投递错误", async ({ page }) => {
  await page.evaluate(() => {
    const native = window.__TAURI_INTERNALS__.invoke;
    window.reminderReply = null;
    window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      if (cmd === "dispatch" && args.op === "reminder_set") {
        window.reminderReply = {
          platform: "macos",
          permission: "denied",
          enabled: false,
          last_error: null,
        };
        throw Error("Authorization denied");
      }
      if (cmd === "dispatch" && args.op === "reminder_state") {
        if (!window.reminderReply) throw Error("status unavailable");
        return Promise.resolve(window.reminderReply);
      }
      return native(cmd, args);
    };
  });
  await page.locator('[data-nav="settings"]').click();
  await expect(page.getByRole("alert")).toContainText("status unavailable");
  await page.evaluate(() => {
    window.reminderReply = {
      platform: "macos",
      permission: "denied",
      enabled: true,
      last_error: "Delivery refused by operating system",
    };
  });
  const refresh = page.getByRole("button", {
    name: "刷新提醒状态",
    exact: true,
  });
  await refresh.click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByText("macOS · 通知权限 · 已拒绝")).toBeVisible();
  await expect(page.getByRole("status")).toContainText(
    "最近投递错误 · Delivery refused by operating system",
  );
  await page.evaluate(() => {
    window.reminderReply = {
      platform: "macos",
      permission: "authorized",
      enabled: true,
      last_error: null,
    };
  });
  await refresh.click();
  await expect(page.getByText("macOS · 通知权限 · 已允许")).toBeVisible();
  await expect(page.getByText("最近投递错误")).toHaveCount(0);
  for (const [permission, label] of [
    ["disabled-by-application", "此应用的通知已关闭"],
    ["disabled-by-user", "用户已关闭通知"],
    ["disabled-by-policy", "组策略已禁用通知"],
    ["disabled-by-manifest", "应用清单已禁用通知"],
  ]) {
    await page.evaluate((value) => {
      window.reminderReply = {
        platform: "windows",
        permission: value,
        enabled: false,
        last_error: "Toast unavailable",
      };
      window.dispatchEvent(new Event("focus"));
    }, permission);
    await expect(page.getByText(`windows · 通知权限 · ${label}`)).toBeVisible();
    await expect(
      page.getByText("Toast unavailable", { exact: false }),
    ).toBeVisible();
  }
  const toggle = page.getByRole("checkbox", { name: "启用此设备提醒" });
  await toggle.click();
  await expect(page.getByRole("alert")).toContainText("Authorization denied");
  await expect(page.getByText("macOS · 通知权限 · 已拒绝")).toBeVisible();
  await expect(page.getByText("最近投递错误")).toHaveCount(0);
  await expect(toggle).not.toBeChecked();
});
