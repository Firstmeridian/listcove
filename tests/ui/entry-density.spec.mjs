import { test, expect } from "./fixture.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Keep the rich row near the top. It is easy to fit nine bare titles and
// unintentionally push a full entry or the last navigation item off screen.
async function seed({ call, directory }) {
  const { id: work } = await call("create_list", { name: "工作" });
  const { id: home } = await call("create_list", { name: "生活" });
  const { id: reading } = await call("create_list", { name: "读书" });
  const { id: week } = await call("create_tag", { name: "本周" });
  const { id: expense } = await call("create_tag", { name: "报销" });
  const rows = [];
  for (const [list_id, title, fields] of [
    ["inbox", "去超市买牛奶"],
    [
      work,
      "核对上个月的差旅报销",
      {
        priority: "important",
        planned_date: "2027-01-02",
        due: { date: "2027-01-05" },
        tag_ids: [week, expense],
      },
    ],
    [home, "给牙医打电话", { planned_date: "2027-01-02" }],
    [work, "整理下周例会的议程", { planned_date: "2027-01-04" }],
    [reading, "把借来的书还到图书馆", { planned_date: "2027-01-04" }],
    [home, "和妈妈约周末吃饭"],
    [home, "报销"],
    [work, "报销"],
    [work, "确认合同到期时间"],
  ])
    rows.push(await call("save_task", { task: { list_id, title, ...fields } }));
  const { id } = rows[1];
  const {
    steps: [{ id: step_id }],
  } = await call("add_step", { id, title: "核对票据" });
  await call("add_step", { id, title: "提交报销" });
  await call("set_step", { id, step_id, completed: true });
  const path = join(directory, "差旅单.txt");
  await writeFile(path, "演示票据");
  await call("add_attachment", { id, path });
  await call("set_task_completed", { id: rows.at(-1).id, completed: true });
  return rows;
}

test("九项混合日程 · 首屏完整任务数和回收站可见性", async ({ app }, info) => {
  const { page } = app;
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1150, height: 780 });
  await page.clock.setFixedTime(new Date("2027-01-02T04:00:00Z"));
  const rows = await seed(app);
  await page.reload();
  const entries = page.locator(".tasks[aria-busy=false] .task-content");
  await expect(entries.locator("strong")).toHaveText(rows.map((t) => t.title));
  expect(await entries.evaluateAll((els) => els.map((el) => el.id))).toEqual(
    rows.map((t) => "task-entry-" + t.id),
  );
  await expect(page.locator('[data-nav^="list/"]')).toHaveCount(4);
  await expect(page.locator(".eyeline")).toHaveText("2027年1月2日");
  const directory = process.env.LISTCOVE_DENSITY_DIR;
  const measure = async (name) => {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(document.getAnimations().map((a) => a.finished));
    });
    const result = await page.evaluate(() => {
      // Check the actual painted surface at both edges, not just a CSS box
      // intersecting the viewport, so a clipped or overlaid row does not count.
      const fullyVisible = (el) => {
        const { top, bottom, left, right, width, height } =
          el.getBoundingClientRect();
        const x = (left + right) / 2;
        return (
          width > 0 &&
          height > 0 &&
          left >= 0 &&
          right <= innerWidth &&
          top >= 0 &&
          bottom <= innerHeight &&
          [top + 1, bottom - 1].every((y) =>
            el.contains(document.elementFromPoint(x, y)),
          )
        );
      };
      const rows = [...document.querySelectorAll(".task-row")];
      const trash = document.querySelector('[data-nav="trash"]');
      return {
        first: rows[0].getBoundingClientRect().top,
        full: rows.filter(fullyVisible).length,
        trash: fullyVisible(trash),
        trashBottom: trash.getBoundingClientRect().bottom,
        railBottom: document
          .querySelector(".nav-scroll")
          .getBoundingClientRect().bottom,
        scrollTop: document.querySelector("main").scrollTop,
      };
    });
    info.annotations.push({
      type: "density-" + name,
      description: JSON.stringify(result),
    });
    console.log("density-" + name, JSON.stringify(result));
    if (directory) {
      await mkdir(directory, { recursive: true });
      await page.screenshot({ path: join(directory, name + ".png") });
      await writeFile(
        join(directory, name + ".json"),
        JSON.stringify({ ...result, ids: rows.map((t) => t.id) }, null, 2),
      );
    }
    return result;
  };
  const list = await measure("list");
  await page.locator("#quick-title").fill("回家路上买面包");
  const draft = await measure("draft");
  expect.soft(list.scrollTop).toBe(0);
  expect.soft(list.trash).toBe(true);
  expect.soft(list.full).toBeGreaterThan(7);
  expect.soft(draft.full).toBeGreaterThan(0);
  expect(app.requests("save_task")).toEqual([]);
});
