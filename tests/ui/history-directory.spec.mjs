import { test, expect } from "./fixture.mjs";
import { listPair } from "./list-pair.mjs";
const button = (root, name) => root.getByRole("button", { name, exact: true });

async function preview(page, id, event) {
  await page.locator("#task-entry-" + id).click();
  const d = page.getByRole("dialog");
  await d.getByText("历史与字段恢复", { exact: true }).click();
  await d
    .getByRole("combobox", { name: "变更记录", exact: true })
    .selectOption(event);
  await d
    .getByRole("combobox", { name: "字段", exact: true })
    .selectOption("list_id");
  return { d, text: d.locator("pre"), restore: button(d, "恢复此字段") };
}

for (const mode of [
  "交换组名",
  "改清单名",
  "删除清单",
  "无关新增",
  "其他目标",
]) {
  test("详情先于目录的历史恢复 · " + mode, async ({ app }) => {
    const { page, call } = app;
    const { a, b, swap } = await listPair(app);
    const { id } = a;
    const original = (await call("history", { id })).events[0].id;
    if (mode === "其他目标")
      await call("update_task", { id, list_id: b.list.id });
    await call("update_task", { id, notes: "后续编辑" });
    await page.reload();
    await expect(a.row).toContainText(
      mode === "其他目标" ? "个人 / 项目" : "工作 / 项目",
    );
    if (mode === "删除清单") await call("delete_list", { id: a.list.id });
    else if (mode === "无关新增") await call("create_list", { name: "其他" });
    else await swap(mode === "改清单名");
    const before = await call("history", { id });
    // Even if directory catch-up is stalled, a confirmed current list is
    // known, and a stale *other* destination still needs a host check.
    const delayed = app.holdNextReply("workspace_meta");
    try {
      const { d, text, restore } = await preview(page, id, original);
      if (mode === "删除清单") {
        expect(await restore.count()).toBe(0);
        await expect(d.getByText(/原清单已不可用/)).toBeVisible();
        expect(await call("history", { id })).toEqual(before);
        await button(d, "所属清单").click();
        await d.getByRole("radio", { name: "收集箱" }).click();
        await button(d, "保存").click();
        await expect(d).toHaveCount(0);
      } else {
        if (mode === "其他目标") {
          const refused = app.observeReply("restore_field");
          await restore.click();
          await expect(refused).rejects.toThrow("stale_version");
          delayed.release();
          expect(await call("history", { id })).toEqual(before);
          await expect(text).toContainText("个人 / 项目");
        }
        const wanted =
          mode === "无关新增"
            ? "工作 / 项目"
            : mode === "改清单名"
              ? "代办"
              : "个人 / 项目";
        expect(await text.innerText()).toBe(wanted);
        const originalValue = d.locator(".history-facts");
        await originalValue.locator("summary").click();
        await expect(originalValue.locator("code").last()).toHaveText(
          JSON.stringify(a.list.id),
        );
        const saved = app.observeReply("restore_field");
        await restore.click();
        await saved;
        expect(app.requests("restore_field")).toHaveLength(
          mode === "其他目标" ? 2 : 1,
        );
      }
    } finally {
      delayed.release();
    }
    await app.restart();
    expect(await call("get_task", { id })).toMatchObject({
      list_id: mode === "删除清单" ? "inbox" : a.list.id,
      notes: "后续编辑",
    });
    expect((await call("history", { id })).events).toHaveLength(
      before.events.length + 1,
    );
  });
}

test("离线清单冲突在旧目录下按当前路径确认，确认前不丢失另一个候选", async ({
  app,
}) => {
  const { page, call } = app;
  const { a, b, swap } = await listPair(app);
  const { id } = await call("save_task", { task: { title: "收据" } });
  await call("test_prepare_peer", [
    { op: "update_task", input: { id, list_id: b.list.id } },
  ]);
  await call("update_task", { id, list_id: a.list.id });
  await call("test_merge_peer");
  const merged = await call("get_task", { id });
  const choices = [a.list.id, b.list.id].sort();
  expect(merged.conflicts.list_id.slice().sort()).toEqual(choices);
  const history = await call("history", { id });
  const event = history.events.find((e) => e.fields.list_id === merged.list_id);
  await page.reload();
  await expect(page.locator("#task-entry-" + id)).toBeVisible();
  await swap();
  const { d, text, restore } = await preview(page, id, event.id);
  const current = merged.list_id === a.list.id ? "个人 / 项目" : "工作 / 项目";
  await expect(button(d, "所属清单")).toHaveText(current);
  const displayed = await text.innerText();
  expect(displayed).toBe(current);
  const originalValue = d.locator(".history-facts");
  await originalValue.locator("summary").click();
  await expect(originalValue.locator("code").last()).toHaveText(
    JSON.stringify(merged.list_id),
  );
  const options = d.locator(".conflict li");
  const paths = new Map([
    [a.list.id, "个人 / 项目"],
    [b.list.id, "工作 / 项目"],
  ]);
  await expect(options).toHaveText(
    merged.conflicts.list_id.map((id) => paths.get(id)),
  );
  const originals = d.locator(".conflict .technical");
  await originals.locator("summary").click();
  await expect(originals.locator("code")).toHaveText(
    merged.conflicts.list_id.map(
      (id, index) => index + 1 + " · " + JSON.stringify(id),
    ),
  );
  expect(await call("history", { id })).toEqual(history);
  const sent = app.observeReply("restore_field");
  await restore.click();
  await sent;
  await app.restart();
  const after = await call("get_task", { id });
  expect(after.list_id).toBe(merged.list_id);
  expect(after.conflicts.list_id).toBeUndefined();
  expect((await call("history", { id })).events).toHaveLength(
    history.events.length + 1,
  );
});
