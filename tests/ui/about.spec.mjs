import { test, expect, jump } from "./fixture.mjs";

const button = (scope, name) =>
  scope.getByRole("button", { name, exact: true });

// Only substitute the desktop shell's build metadata and the system clipboard.
// The native example exercises the real menu, package metadata and webview.
async function prepare(page, mode = "copy") {
  await page.evaluate((mode) => {
    const shell = window.__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    window.buildReads = 0;
    let retry = mode === "retry";
    shell.invoke = (command, args) => {
      if (command !== "build_info") return invoke(command, args);
      window.buildReads++;
      if (retry) {
        retry = false;
        return Promise.reject(Error("unavailable"));
      }
      return Promise.resolve({
        version: "1.2.3-beta.4",
        build: mode === "retry" ? null : "abc123de4567",
        platform: "macos",
        arch: "aarch64",
      });
    };
    window.copies = [];
    Object.defineProperty(navigator, "clipboard", {
      value:
        mode === "legacy"
          ? undefined
          : {
              writeText: async (text) => {
                if (mode === "retry") throw Error("denied");
                window.copies.push(text);
              },
            },
    });
    if (mode === "legacy")
      document.execCommand = (command) => {
        if (command !== "copy") return false;
        const el = document.activeElement;
        window.copies.push(el.value.slice(el.selectionStart, el.selectionEnd));
        return true;
      };
  }, mode);
  await jump(page, "settings");
}
test("关于显示构建元数据，复制只含版本和平台，Esc 退出并返回入口", async ({
  app,
}) => {
  const { page } = app;
  await prepare(page);
  const trigger = button(page, "关于 ListCove");
  await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
  await expect(trigger.locator("small")).toHaveText("1.2.3-beta.4");
  const box = await trigger.boundingBox();
  expect(box.width).toBe(
    (await page.locator(".settings section").first().boundingBox()).width,
  );
  expect(box.height).toBeGreaterThanOrEqual(48);
  expect(box.height).toBeLessThanOrEqual(52);
  await trigger.click({ position: { x: box.width / 2, y: box.height / 2 } });
  const dialog = page.getByRole("dialog", { name: "关于 ListCove" });
  await expect(dialog.locator("dd")).toHaveText([
    "1.2.3-beta.4",
    "abc123de4567",
    "macOS arm64",
  ]);
  await expect(dialog.locator("img")).toHaveJSProperty("naturalWidth", 128);
  await expect(page.locator(".brand-mark")).toHaveAttribute(
    "src",
    await dialog.locator("img").getAttribute("src"),
  );
  await expect(button(dialog, "关闭")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(button(dialog, "复制版本信息")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(button(dialog, "已复制")).toBeVisible();
  expect(await page.evaluate(() => window.copies)).toEqual([
    "ListCove 1.2.3-beta.4\n构建号 abc123de4567\nmacOS arm64",
  ]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(trigger).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Space");
  await expect(button(dialog, "复制版本信息")).toBeVisible();
  await button(dialog, "关闭").click();
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => window.buildReads)).toBe(1);
  await expect(dialog).toHaveCount(0);
});
test("关于读取失败可重试，无 Git 版本不伪造提交，剪贴板拒绝后可手动复制", async ({
  app,
}) => {
  const { page } = app;
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  await prepare(page, "retry");
  await page.getByLabel("界面语言").selectOption("en");
  await page.setViewportSize({ width: 340, height: 360 });
  const entry = button(page, "About ListCove");
  await expect(entry.locator("small")).toBeEmpty();
  await entry.click();
  const dialog = page.getByRole("dialog", { name: "About ListCove" });
  await button(dialog, "Retry").click();
  await expect(dialog.locator("dd")).toHaveText([
    "1.2.3-beta.4",
    "Unavailable",
    "macOS arm64",
  ]);
  expect(await dialog.evaluate((el) => el.getAnimations().length)).toBe(0);
  await expect(button(dialog, "Copy version info")).toBeInViewport({
    ratio: 1,
  });
  await button(dialog, "Copy version info").click();
  await expect(dialog.getByLabel("Version info", { exact: true })).toHaveValue(
    "ListCove 1.2.3-beta.4\nBuild Unavailable\nmacOS arm64",
  );
  expect(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBeTruthy();
  await page.keyboard.press("Escape");
  await expect(entry).toBeFocused();
  await expect(entry.locator("small")).toHaveText("1.2.3-beta.4");
  expect(await entry.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  expect(await page.evaluate(() => window.buildReads)).toBe(2);
});
test("没有 Clipboard API 的 WebView 可在弹窗内复制", async ({ app }) => {
  const { page } = app;
  await prepare(page, "legacy");
  await button(page, "关于 ListCove").click();
  await button(page, "复制版本信息").click();
  await expect(button(page, "已复制")).toBeFocused();
  expect(await page.evaluate(() => window.copies)).toEqual([
    "ListCove 1.2.3-beta.4\n构建号 abc123de4567\nmacOS arm64",
  ]);
});

test("版本读取期间打开关于只查询一次，晚到的版本同时更新弹窗与设置行", async ({
  app,
}) => {
  const { page } = app;
  await page.evaluate(() => {
    const shell = window.__TAURI_INTERNALS__;
    const invoke = shell.invoke;
    window.buildReads = 0;
    const pending = Promise.withResolvers();
    window.resumeVersion = () =>
      pending.resolve({
        version: "3.1.4",
        build: "112233445566",
        platform: "windows",
        arch: "x86_64",
      });
    shell.invoke = (command, args) => {
      if (command !== "build_info") return invoke(command, args);
      window.buildReads++;
      return pending.promise;
    };
  });
  await jump(page, "settings");
  const entry = button(page, "关于 ListCove");
  await entry.click();
  const dialog = page.getByRole("dialog", { name: "关于 ListCove" });
  await expect(dialog.getByRole("status")).toHaveText("正在读取版本信息…");
  await page.evaluate(() => window.resumeVersion());
  await expect(dialog.locator("dd")).toHaveText([
    "3.1.4",
    "112233445566",
    "Windows x86_64",
  ]);
  await page.keyboard.press("Escape");
  await expect(entry.locator("small")).toHaveText("3.1.4");
  expect(await page.evaluate(() => window.buildReads)).toBe(1);
});
