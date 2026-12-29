import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, jump } from "./fixture.mjs";
import { listPair } from "./list-pair.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const suffix = (id) => id.slice(-8);

test("无日期的同题日历入口显示各自归属，换组后按新路径打开并保存", async ({
  app,
}) => {
  const { page, call } = app;
  const { a, b, swap } = await listPair(app);
  await call("save_task", { task: { title: "其他" } });
  await page.reload();
  await jump(page, "calendar");
  await button(page, "无计划日期").click();
  const entry = (item) =>
    page.locator('.calendar-task[id$="-' + item.id + '"]');
  await expect(page.locator(".calendar-task")).toHaveCount(3);
  expect(await entry(a).innerText()).toContain("工作 / 项目");
  expect(await entry(b).innerText()).toContain("个人 / 项目");
  await expect(button(page, "其他")).toHaveClass("calendar-task");
  await swap();
  await app.notify();
  await expect(entry(b)).toContainText("工作 / 项目");
  await button(page, "回执 · 工作 / 项目").click();
  const d = page.getByRole("dialog");
  await expect(button(d, "所属清单")).toHaveText("工作 / 项目");
  await d.getByLabel("备注").fill("按新路径核对");
  await button(d, "保存").click();
  await expect(entry(b)).toBeFocused();
  await app.restart();
  expect((await call("get_task", { id: b.id })).notes).toBe("按新路径核对");
  expect((await call("get_task", { id: a.id })).notes).toBe("");
});

test("同清单的同题行有可辨识的操作描述，重排不交换身份", async ({ app }) => {
  const { page, call } = app;
  const task = { title: "回执" };
  const a = await call("save_task", { task });
  const b = await call("save_task", { task });
  const c = await call("save_task", { task: { title: "其他" } });
  const ids = [a.id, b.id, c.id];
  await call("reorder", { list_id: "inbox", order: ids });
  await page.reload();
  await jump(page, "list/inbox");
  const rows = page.locator(".tasks[aria-busy=false] .task-content");
  await expect(rows).toHaveCount(3);
  expect(new Set(await rows.allInnerTexts()).size).toBe(3);
  await expect(rows.nth(2)).toHaveText("其他");
  const down = button(page, "下移 回执");
  await expect(down.first()).toHaveAccessibleDescription(
    new RegExp(suffix(a.id)),
  );
  await down.first().click();
  await expect(rows.first()).toContainText(suffix(b.id));
  const complete = button(page, "完成 回执");
  await expect(complete.first()).toHaveAccessibleDescription(
    new RegExp(suffix(b.id)),
  );
  const saved = app.observeReply("set_task_completed");
  await complete.first().press("Enter");
  await saved;
  await app.restart();
  expect((await call("get_task", { id: a.id })).state).toBe("open");
  expect((await call("get_task", { id: b.id })).state).toBe("completed");
});

test("同名步骤完成后仍能按原标识移除另一项", async ({ app }) => {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "回执" } });
  const add = () => call("add_step", { id, title: "核对" });
  const [a] = (await add()).steps;
  const b = (await add()).steps.find((step) => step.id !== a.id);
  await page.reload();
  await page.locator("#task-entry-" + id).click();
  const d = page.getByRole("dialog");
  await d.locator("summary").filter({ hasText: "任务步骤" }).click();
  const rows = d.locator(".line").filter({ hasText: "核对" });
  await expect(rows).toHaveCount(2);
  expect(new Set(await rows.allInnerTexts()).size).toBe(2);
  const check = d.getByRole("checkbox", { name: new RegExp(suffix(a.id)) });
  const updated = app.observeReply("set_step");
  await check.click();
  await updated;
  await expect(check).toBeChecked();
  const remove = button(rows.filter({ hasText: suffix(b.id) }), "移除步骤");
  await expect(remove).toHaveAccessibleDescription(new RegExp(suffix(b.id)));
  await remove.press("Space");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveText("核对");
  await app.restart();
  expect((await call("get_task", { id })).steps).toMatchObject([
    { id: a.id, completed: true },
  ]);
});

for (const same of [false, true]) {
  test(
    "同名同大小附件按内容或标识区分并移除指定副本 · " +
      (same ? "相同内容" : "不同内容"),
    async ({ app }) => {
      const { page, call, directory, files } = app;
      const { id } = await call("save_task", { task: { title: "收货凭证" } });
      const path = join(directory, "本周.txt");
      const values = ["工作副本", same ? "工作副本" : "个人副本"];
      const added = [];
      for (const bytes of values) {
        await writeFile(path, bytes);
        const { attachments } = await call("add_attachment", { id, path });
        added.push(
          attachments.find(
            (file) => !added.some((item) => item.id === file.id),
          ),
        );
      }
      await page.reload();
      await page.locator("#task-entry-" + id).click();
      const d = page.getByRole("dialog");
      await d.locator("summary").filter({ hasText: "附件" }).click();
      const lines = d.locator(".line").filter({ hasText: "本周.txt" });
      await expect(lines).toHaveCount(2);
      expect(new Set(await lines.allInnerTexts()).size).toBe(2);
      for (const i of [1, 0]) {
        const digest = createHash("sha256").update(values[i]).digest("hex");
        const hint = same ? suffix(added[i].id) : digest.slice(0, 8);
        const line = lines.filter({ hasText: hint });
        const save = button(line, "保存附件副本");
        await expect(save).toHaveAccessibleDescription(new RegExp(hint));
        files.save = join(directory, "副本-" + i + ".txt");
        const saved = app.observeReply("file_attachment");
        await save.click();
        await saved;
        expect(app.requests("file_attachment").at(-1).attachment_id).toBe(
          added[i].id,
        );
        expect(await readFile(files.save, "utf8")).toBe(values[i]);
        if (!i) await button(line, "移除附件").click();
      }
      await expect(lines).toHaveCount(1);
      await expect(lines.first()).toHaveText("本周.txt 12 B");
      await app.restart();
      expect((await call("get_task", { id })).attachments).toEqual([added[1]]);
    },
  );
}
