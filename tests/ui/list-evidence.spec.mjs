import { join } from "node:path";
import { test, expect, startHost, jump, hold } from "./fixture.mjs";
import { listPair } from "./list-pair.mjs";

const complete = "set_task_completed";
const visible = (page) => page.locator(".tasks[aria-busy=false] .task-content");

for (const mode of [
  "发令后交换",
  "按住时交换",
  "发令后唯一",
  "发令后改名",
  "目录失败后交换",
  "目录失败后唯一",
  "目录失败后改名",
  "刷新后交换",
]) {
  test("同题行归属 · " + mode, async ({ app }) => {
    const { page } = app;
    const unique = mode.endsWith("唯一"),
      rename = mode.endsWith("改名");
    const pressed = mode.startsWith("按住"),
      sent = mode.startsWith("发令"),
      fresh = mode.startsWith("刷新");
    const { a, b, swap, snapshot } = await listPair(app, unique);
    await page.reload();
    const firstLabel = unique ? "项目" : "工作 / 项目";
    await expect(visible(page)).toHaveCount(2);
    await expect(a.row).toContainText(firstLabel);
    const before = await snapshot();
    const pending = sent && app.holdNextRequest(complete);
    const release = pressed && (await hold(page, a.toggle, true));
    let response;
    if (pending) {
      await a.toggle.click();
      expect((await pending.received).id).toBe(a.id);
      response = pending.delivered;
    }
    try {
      await swap(rename);
      if (!sent) {
        if (pressed || fresh) {
          const read = app.observeReply("search_tasks");
          await app.notify();
          await read;
          await expect(visible(page)).toHaveCount(2);
          await expect(a.row).toContainText("个人 / 项目");
          await expect(b.row).toContainText(firstLabel);
        } else {
          app.failNextRead("workspace_meta");
          await app.notify();
          const alert = page.getByRole("alert");
          await expect(alert).toContainText("模拟读取失败");
          await alert.getByRole("button", { name: "关闭错误" }).click();
          await expect(alert).toHaveCount(0);
        }
        if (release) {
          await release();
          await expect(page.getByText(/操作期间内容已更新/)).toBeVisible();
        } else {
          const shown = visible(page).filter({ hasText: firstLabel });
          await expect(shown).toHaveAttribute(
            "id",
            "task-entry-" + (fresh ? b : a).id,
          );
          response = app.observeReply(complete);
          await shown.locator("..").locator(".toggle-complete").click();
        }
      }
    } finally {
      if (pending) pending.release();
    }
    const allowed = unique || fresh;
    const outcome = response
      ? await response.then(
          () => "saved",
          (e) => e.message,
        )
      : "cancelled";
    expect(app.requests(complete)).toHaveLength(pressed ? 0 : 1);
    await app.restart();
    await expect(visible(page)).toHaveCount(2);
    await expect(a.row).toContainText(
      rename ? "代办" : unique ? "项目" : "个人 / 项目",
    );
    if (!allowed) {
      expect(await snapshot()).toEqual(before);
      expect(outcome).toBe(pressed ? "cancelled" : "stale_version");
      const target = rename ? a : b;
      await expect(target.row).toContainText(rename ? "代办" : firstLabel);
      const saved = app.observeReply(complete);
      await target.toggle.click();
      await saved;
      expect(app.requests(complete)).toHaveLength(pressed ? 1 : 2);
      await app.restart();
    } else expect(outcome).toBe("saved");
    const index = unique || rename ? 0 : 1;
    const after = await snapshot();
    expect(after[1 - index]).toEqual(before[1 - index]);
    expect(after[index].task.state).toBe("completed");
    expect(after[index].events).toHaveLength(before[index].events.length + 1);
  });
}

for (const name of ["未归属清单", "正常清单", "Unassigned", "Projects"]) {
  test("系统入口与真实清单 · " + name, async ({ app }) => {
    const { page, call } = app;
    const source = startHost(join(app.directory, "source"));
    const path = join(app.directory, "同题.lcb");
    const tasks = [];
    try {
      for (const label of [name, "待删除"]) {
        const list = await source.command("create_list", { name: label });
        const { id } = await source.command("save_task", {
          task: { title: "购买纸张", list_id: list.id },
        });
        tasks.push({ id, list, row: page.locator("#task-entry-" + id) });
      }
      await source.command("delete_list", { id: tasks[1].list.id });
      await source.command("backup", { path });
    } finally {
      await source.stop();
    }
    await call("restore_backup", { path });
    await page.reload();
    const [real, virtual] = tasks;
    const en = /^[A-Z]/.test(name);
    for (const english of [!en, en]) {
      await jump(page, "settings");
      await page
        .getByLabel(/界面语言|Language/)
        .selectOption(english ? "en" : "zh-CN");
      await jump(page, "all");
      await expect(visible(page)).toHaveCount(2);
      const system = english ? "Unassigned" : "未归属清单";
      const shown =
        name === system
          ? (english ? "Ungrouped" : "无分组") + " / " + name
          : name;
      await expect(virtual.row).toContainText(system);
      expect(await real.row.innerText()).not.toEqual(
        await virtual.row.innerText(),
      );
      await expect(real.row).toContainText(shown);
      await expect(
        page.locator('[data-nav="list/' + real.list.id + '"]'),
      ).toContainText(shown);
      await expect(
        page.getByRole("button", { name: system, exact: true }),
      ).toHaveCount(1);
      await real.row.click();
      const dialog = page.getByRole("dialog");
      await expect(
        dialog.getByRole("button", {
          name: english ? "List" : "所属清单",
          exact: true,
        }),
      ).toHaveText(shown);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }
    for (const item of tasks) {
      await jump(page, item === real ? "list/" + real.list.id : "unassigned");
      await expect(visible(page)).toHaveCount(1);
      const saved = app.observeReply(complete);
      await item.row.locator("..").locator(".toggle-complete").click();
      await saved;
      await app.restart();
      for (const { id, list } of tasks) {
        const task = await call("get_task", { id, include_list: true });
        expect(task.list_id).toBe(list.id);
        expect(!!task.unassigned).toBe(id === virtual.id);
        if (id === real.id)
          expect(task.active_list).toMatchObject({ id: real.list.id, name });
        else expect(task.active_list).toBeNull();
        expect(task.state).toBe(
          item === real && id === virtual.id ? "open" : "completed",
        );
      }
    }
    expect(app.requests(complete).map((r) => r.id)).toEqual(
      tasks.map((t) => t.id),
    );
  });
}
