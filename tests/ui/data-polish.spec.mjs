import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { test, expect, jump } from "./fixture.mjs";

const button = (p, name) => p.getByRole("button", { name, exact: true });
const panel = (p, name) =>
  p
    .locator("fieldset")
    .filter({ has: p.getByRole("heading", { name, exact: true }) });

async function fit(page, area) {
  const frame = await area.evaluate(async (root) => {
    await document.fonts.ready;
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
    const main = root.closest("main");
    const { left, right } = main.getBoundingClientRect();
    const outside = [
      ...root.querySelectorAll("button,select,input,summary,code"),
    ]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width && (r.left < left - 1 || r.right > right + 1);
      })
      .map((el) => el.tagName + " " + el.textContent.slice(0, 18));
    return { overflow: main.scrollWidth - main.clientWidth, outside };
  });
  expect(frame).toEqual({ overflow: 0, outside: [] });
}

for (const en of [false, true])
  test(
    "勾选、明细及恢复在长文本、缩放和短窗口可辨认 · " + (en ? "en" : "zh"),
    async ({ app }, info) => {
      const { page, call, directory, files } = app;
      const text = (a, b) => (en ? b : a);
      await page.emulateMedia({
        reducedMotion: "reduce",
        colorScheme: en ? "dark" : "light",
      });
      const {
        tasks: [row],
      } = await call("create_tasks", {
        tasks: [
          { title: "交付报告" },
          { title: "交付计划" },
          { title: "未勾选" },
        ],
      });
      const path = join(directory, "项目计划-" + "Q".repeat(68) + ".txt");
      await writeFile(path, "记录".repeat(4000));
      await call("add_attachment", { id: row.id, path });
      await page.reload();
      if (en) {
        await jump(page, "settings");
        await page.getByLabel("界面语言").selectOption("en");
        await jump(page, "all");
      }
      const shot = async (name) =>
        page.screenshot({
          path: info.outputPath((en ? "en-" : "zh-") + name + ".png"),
          animations: "disabled",
        });
      const resize = async (width, zoom = 1) => {
        await page.setViewportSize({ width, height: width > 720 ? 760 : 360 });
        await page.evaluate(
          (scale) => (document.documentElement.style.zoom = String(scale)),
          zoom,
        );
      };
      await button(page, text("选择", "Select")).click();
      const checked = app.observeReply("check_task_selection");
      await page.getByRole("checkbox", { name: /交付报告/ }).check();
      await checked;
      await button(page, text("完成选择", "Done selecting")).click();
      await shot("selection");
      await resize(340);
      await fit(page, page.locator(".chosen-tasks"));
      await resize(1040);
      await jump(page, "data");
      const box = panel(page, text("导出 JSON", "Export JSON"));
      await page
        .getByLabel(text("包含附件", "Include attachments"), { exact: true })
        .check();
      await button(box, text("预览范围", "Preview scope")).click();
      await expect(button(box, text("保存 JSON…", "Save JSON…"))).toBeEnabled();
      await shot("preview");
      for (const width of [1040, 721, 720, 491, 490, 390, 340]) {
        await resize(width);
        await fit(page, box);
      }
      await resize(720, 1.25);
      await fit(page, box);
      await resize(1040);
      const json = (files.save = join(directory, "项目交付.json"));
      const written = app.observeReply("file_export");
      await button(box, text("保存 JSON…", "Save JSON…")).click();
      await written;
      files.open = json;
      const imported = panel(page, text("导入 JSON", "Import JSON"));
      await button(
        imported,
        text("选择并预览…", "Choose and preview…"),
      ).click();
      await button(imported, text("导入为副本", "Import as copies")).click();
      await expect(imported.getByRole("status")).toBeVisible();
      await expect(imported.locator("button:enabled")).not.toHaveCount(0);
      await imported.scrollIntoViewIfNeeded();
      await shot("import");
      const backup = join(directory, "ListCove-2027-01-01.lcb");
      await call("backup", { path: backup });
      await app.restart(true);
      await jump(page, "data");
      files.open = backup;
      const restore = panel(
        page,
        text("完整备份与恢复", "Full backup and restore"),
      );
      await button(restore, text("选择备份…", "Choose backup…")).click();
      const accept = button(
        restore,
        text("恢复到本机", "Restore on this device"),
      );
      await expect(accept).toBeEnabled();
      await restore.scrollIntoViewIfNeeded();
      await shot("backup");
      await resize(340);
      await accept.scrollIntoViewIfNeeded();
      await fit(page, restore);
      await shot("compact");
      await resize(720, 1.25);
      await fit(page, restore);
      expect(app.requests("restore_backup")).toHaveLength(0);
    },
  );

// Measure the real preview, including transport, Rust and React. Counts
// protect the query boundary. The times are diagnostic, never a CI limit.
test("重复预览只发一次请求，分页不重新读取目录、成员或附件", async ({
  app,
}) => {
  const { page, call, directory } = app;
  const client = await page.context().newCDPSession(page);
  await client.send("Performance.enable");
  async function measure() {
    const { metrics } = await client.send("Performance.getMetrics");
    const value = (name) => metrics.find((m) => m.name === name).value;
    return [value("JSHeapUsedSize"), value("TaskDuration")];
  }
  let n = 0;
  for (const size of [5, 50, 500]) {
    while (n < size) {
      const tasks = Array.from({ length: Math.min(size - n, 50) }, () => ({
        title: "核对报告 " + ++n,
        planned_date: "2028-02-29",
        due: { at: "2028-02-29T16:01:00+08:00", timezone: "Asia/Hong_Kong" },
      }));
      const { tasks: rows } = await call("create_tasks", { tasks });
      if (n === 5) {
        const path = join(directory, "附件.dat");
        await writeFile(path, Buffer.alloc(1024 * 1024, 1));
        await call("add_attachment", { id: rows[0].id, path });
        await call("add_attachment", { id: rows[1].id, path });
      }
    }
    await page.reload();
    await jump(page, "data");
    await page.getByLabel("包含附件", { exact: true }).check();
    const scope = button(page, "预览范围");
    const counts = () =>
      [
        "preview_export",
        "workspace_meta",
        "get_task",
        "file_attachment",
        "file_export",
      ].map((op) => app.requests(op).length);
    const before = counts();
    const preview = () =>
      scope.evaluate(
        (el) =>
          new Promise((resolve) => {
            const start = performance.now();
            const prior = document.querySelector(".export-count");
            const observer = new MutationObserver(() => {
              const next = document.querySelector(".export-count");
              if (!next || next === prior || el.matches(":disabled")) return;
              observer.disconnect();
              next.getBoundingClientRect();
              resolve(performance.now() - start);
            });
            observer.observe(el.closest("fieldset"), {
              childList: true,
              subtree: true,
              attributes: true,
            });
            el.click();
          }),
      );
    await preview();
    await client.send("HeapProfiler.collectGarbage");
    const [heap, cpu] = await measure();
    const wall = [];
    for (let i = 0; i < 5; i++)
      wall.push(Math.round((await preview()) * 10) / 10);
    const [end, task] = await measure();
    await expect(page.locator(".export-count")).toContainText(
      "将导出 " + size + " 项任务",
    );
    await expect(page.locator(".export-count")).toContainText(
      "1 个附件文件 (2 处引用)",
    );
    await expect(page.locator("[data-member]")).toHaveCount(Math.min(size, 12));
    if (size > 12) {
      await page.locator(".member-review > summary").click();
      await button(page.locator(".member-review"), "下一页").click();
      await expect(page.locator(".review-pages")).toContainText("13–24");
      await button(page.locator(".member-review"), "上一页").click();
    }
    const delta = counts().map((v, i) => v - before[i]);
    console.log(
      "preview-metrics",
      JSON.stringify({
        size,
        wall,
        heap,
        end,
        rendererTaskMs: Math.round((task - cpu) * 1000),
        delta,
      }),
    );
    expect(delta).toEqual([6, 0, 0, 0, 0]);
  }
});
