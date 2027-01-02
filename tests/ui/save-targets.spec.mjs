import { test, expect, hold } from "./fixture.mjs";

const button = (area, name) => area.getByRole("button", { name, exact: true });

for (const change of ["原清单改名", "新增同名清单", "无关分类与重要标记变化"]) {
  test("恢复时原清单被待移动目标遮住 · " + change, async ({ app }) => {
    const { page, call } = app;
    const group = await call("create_group", { name: "工作" });
    const source = await call("create_list", {
      name: "项目",
      group_id: group.id,
    });
    const other = await call("create_list", { name: "其他" });
    const destination = await call("create_list", { name: "目标" });
    const { id } = await call("save_task", {
      task: { title: "周报", list_id: source.id },
    });
    await page.reload();
    await page.locator("#task-entry-" + id).click();
    const dialog = page.getByRole("dialog"),
      notes = dialog.getByLabel("备注"),
      list = button(dialog, "所属清单"),
      save = button(dialog, "保存");
    await notes.fill("草稿内容");
    await list.click();
    await dialog.getByRole("radio", { name: "目标" }).click();
    const blocked = app.holdNextRequest("save_task");
    const unrelated = change === "无关分类与重要标记变化";
    try {
      await save.click();
      await blocked.received;
      await button(dialog, "关闭").click();
      await expect(dialog).toHaveCount(0);
      if (unrelated) {
        await call("rename_list", { id: other.id, name: "另一个" });
        // Cause a task version refusal independently of the list evidence.
        await call("update_task", { id, priority: "important" });
      } else if (change === "原清单改名") {
        await call("rename_list", { id: source.id, name: "原清单新名" });
      } else await call("create_list", { name: "项目" });
    } finally {
      blocked.release();
    }
    await expect(blocked.delivered).rejects.toThrow("stale_version");
    await page.getByRole("button", { name: /^保存结果 ·/ }).click();
    await button(dialog, "恢复草稿").click();
    await expect(notes).toHaveValue("草稿内容");
    await expect(list).toContainText("目标");
    const review = dialog.locator(".recovered-task");
    if (unrelated) {
      await expect(review).toHaveCount(0);
    } else {
      await expect(save).toBeDisabled();
      await expect(review).toContainText(
        change === "原清单改名" ? "原清单新名" : "工作 / 项目",
      );
      await expect(dialog.getByText("任务步骤", { exact: true })).toHaveCount(
        0,
      );
      await dialog.getByLabel("任务标题").press("Enter");
      await expect(review).toBeVisible();
      expect(app.requests("save_task")).toHaveLength(1);
      expect((await call("get_task", { id })).list_id).toBe(source.id);
      const confirm = button(review, "已核对，继续编辑");
      const release = await hold(page, confirm, true);
      try {
        if (change === "原清单改名") {
          await call("rename_list", { id: source.id, name: "二次改名" });
        } else {
          await call("rename_group", { id: group.id, name: "个人" });
        }
        await app.notify();
        await expect(review).toContainText(
          change === "原清单改名" ? "二次改名" : "个人 / 项目",
        );
      } finally {
        await release();
      }
      await expect(save).toBeDisabled();
      await expect(review).toBeVisible();
      expect(app.requests("save_task")).toHaveLength(1);
      await confirm.click();
    }
    await expect(save).toBeEnabled();
    const done = app.observeReply("save_task");
    await save.click();
    expect((await done).id).toBe(id);
    await expect(dialog).toHaveCount(0);
    const requests = app.requests("save_task");
    expect(requests).toHaveLength(2);
    expect(requests[1].idempotency_key).not.toBe(requests[0].idempotency_key);
    expect(requests[1].task).not.toHaveProperty("priority");
    await app.restart();
    expect(await call("get_task", { id })).toMatchObject({
      list_id: destination.id,
      notes: "草稿内容",
      priority: unrelated ? "important" : "normal",
    });
  });
}
