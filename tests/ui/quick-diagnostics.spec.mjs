import { randomUUID } from "node:crypto";
import { test, expect, newTask, watchQuickAdd } from "./fixture.mjs";

for (const stored of [false, true]) {
  test(
    "快速新增失败诊断仅记录本次操作 " +
      (stored ? "已保存但查询失败" : "请求未送达"),
    async ({ app }) => {
      const { page } = app;
      const title = randomUUID();
      await expect(page.locator(".tasks")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      await newTask(page, title);
      await expect(page.locator(".tasks")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      // Reuse a title so that neither a search nor a stale row alone can
      // establish whether this submission was stored.
      const diagnose = watchQuickAdd(page);
      app.failNextRead(stored ? "search_tasks" : "save_task");
      const entry = page.locator("#quick-title");
      await entry.fill(title);
      await entry.press("Enter");
      await expect(page.getByRole("alert")).toBeVisible();
      const result = await diagnose(title);
      expect(JSON.stringify(result).includes(title)).toBe(false);
      expect(result).toEqual({
        view: { fieldMatches: !stored, alert: stored ? "page" : "form" },
        saves: 1,
        submittedMatches: true,
        dispatched: Number(stored),
        stored,
        storedMatches: stored ? true : null,
        queries: Number(stored),
        queryErrors: Number(stored),
      });
      const { tasks } = await app.call("snapshot");
      expect(tasks.length).toBe(stored ? 2 : 1);
    },
  );
}
