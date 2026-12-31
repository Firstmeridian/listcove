import path from "node:path";
import { test, expect, jump } from "./fixture.mjs";
const button = (root, name) => root.getByRole("button", { name, exact: true });

for (const inbox of ["Inbox", "收集箱"]) {
  test(
    "恢复备份后切换语言 · " + inbox + " · 纯移组不改变短号限定",
    async ({ app }) => {
      const { page, call } = app;
      const [parent, one, two] = await Promise.all(
        ["Work", "First", "Second"].map((name) =>
          call("create_group", { name }),
        ),
      );
      await call("create_list", { name: inbox, group_id: parent.id });
      const name = "Work / " + inbox;
      const literal = await call("create_list", { name, group_id: one.id });
      const task = await call("save_task", {
        task: { title: "交付", list_id: literal.id },
      });
      const read = () =>
        call("get_task", {
          id: task.id,
          include_list: true,
          include_list_revision: true,
        });
      const source = await call("workspace_meta");
      const file = path.join(app.directory, "original.lcb");
      await call("backup", { path: file });
      await app.restart(true);
      const warm = await call("workspace_meta");
      await call("restore_backup", { path: file });
      const loaded = await call("workspace_meta");
      expect(loaded).toEqual({ ...source, writer_id: warm.writer_id });
      expect(loaded.writer_id).not.toBe(source.writer_id);
      await page.reload();
      const steps = [];
      for (const [lang, remote] of [
        ["zh-CN", false],
        ["en", true],
      ]) {
        const en = lang === "en";
        await jump(page, "settings");
        await page.getByLabel(/界面语言|Language/).selectOption(lang);
        await jump(page, "all");
        const row = page.locator("#task-entry-" + task.id);
        const before = await read();
        const qualifier =
          (inbox === "Inbox") === en
            ? { label: name + " · " + literal.id.slice(0, 8) }
            : undefined;
        expect(before.active_list.qualifiers?.[lang]).toEqual(qualifier);
        await expect(row).toContainText(qualifier?.label ?? name);
        await row.click();
        const dialog = page.getByRole("dialog");
        await expect(button(dialog, en ? "List" : "所属清单")).toHaveText(
          qualifier?.label ?? name,
        );
        await dialog
          .locator("summary")
          .filter({ hasText: /任务步骤|Steps/ })
          .click();
        await dialog.getByLabel(/步骤名称|Step title/).fill(lang);
        const gate = app.holdNextRequest("add_step");
        await button(dialog, en ? "Add" : "添加").click();
        const request = await gate.received;
        let changed;
        try {
          const move = { id: literal.id, group_id: remote ? one.id : two.id };
          if (remote) {
            await call("test_prepare_peer", [
              { op: "rename_list", input: move },
            ]);
            await call("test_merge_peer");
          } else await call("rename_list", move);
          changed = await read();
        } finally {
          gate.release();
        }
        const outcome = await gate.delivered.then(
          () => "saved",
          (err) => err.message,
        );
        expect(changed.version).toBe(before.version);
        expect(changed.active_list.version).not.toBe(
          before.active_list.version,
        );
        expect(changed.active_list.qualifiers).toEqual(
          before.active_list.qualifiers,
        );
        expect(outcome).toBe("saved");
        expect(request).toMatchObject({
          expected_workspace_id: source.workspace_id,
          expected_writer_id: loaded.writer_id,
          expected_list_version: before.active_list.version,
          expected_lists: {
            lang,
            observed_at: before.active_list.observed_at,
            items: {
              [literal.id]: { name, ...(qualifier ? { qualifier } : {}) },
            },
          },
        });
        steps.push(lang);
        await app.restart();
        expect((await read()).steps.map((x) => x.title).sort()).toEqual(
          steps.slice().sort(),
        );
        expect(app.requests("add_step")).toHaveLength(steps.length);
      }
    },
  );
}
