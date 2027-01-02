import { test, expect } from "./fixture.mjs";

const button = (p, name) => p.getByRole("button", { name, exact: true });
async function setup(app) {
  const { page, call } = app;
  const a = await call("create_tag", { name: "甲" }),
    b = await call("create_tag", { name: "乙" });
  const { id } = await call("save_task", {
    task: { title: "历史初值", tag_ids: [a.id, b.id] },
  });
  const [event] = (await call("history", { id })).events;
  await call("update_task", {
    id,
    title: "当前标题",
    notes: "保持",
    remove_tags: [a.id],
  });
  await call("set_recurrence", {
    id,
    frequency: "daily",
    start: "2027-01-01",
    timezone: "UTC",
  });
  await page.reload();
  await page.locator("#task-entry-" + id).click();
  return { id, event, d: page.getByRole("dialog") };
}

// Alter only the response after a real local commit, once. Keep its ID and
// revision to exercise the relationship to the requested field or operation.
async function inject(page, op, fault) {
  await page.evaluate(
    ({ op, fault }) => {
      const send = window.listcoveTestTransport;
      window.listcoveTestTransport = async (cmd, args) => {
        const reply = await send(cmd, args);
        if (cmd === "dispatch" && args.op === op) {
          window.listcoveTestTransport = send;
          const row = reply.result;
          if (fault === "旧标题") row.title = "当前标题";
          else if (fault === "缺标签") row.tag_ids.pop();
          else if (fault === "标签乱序") row.tag_ids.reverse();
          else if (fault === "原频率") row.recurrence.frequency = "daily";
          else if (fault === "日期延后") row.recurrence.start = "2027-01-02";
          else if (fault === "返回模板") row.ids = [args.input.id];
          else row.ids = [row.ids[0], row.ids[0]];
        }
        return reply;
      };
    },
    { op, fault },
  );
}

for (const fault of ["旧标题", "缺标签", "标签乱序"])
  test("字段恢复回执须与所选历史值一致 · " + fault, async ({ app }) => {
    const { page, call } = app;
    const { id, event, d } = await setup(app);
    const field = fault === "旧标题" ? "title" : "tag_ids";
    await d.getByText("历史与字段恢复", { exact: true }).click();
    await d
      .getByRole("combobox", { name: "变更记录", exact: true })
      .selectOption(event.id);
    await d
      .getByRole("combobox", { name: "字段", exact: true })
      .selectOption(field);
    await inject(page, "restore_field", fault);
    const sent = app.observeReply("restore_field");
    await button(d, "恢复此字段").click();
    expect((await sent).id).toBe(id);
    if (fault === "标签乱序") await expect(d).toHaveCount(0);
    else {
      const checked = button(d, "已检查保存结果");
      await expect(checked).toBeEnabled();
      const alert = d.getByRole("alert").filter({ hasText: "已检查保存结果" });
      await expect(alert).toContainText(field === "title" ? "历史初值" : "甲");
      if (field === "tag_ids") await expect(alert).toContainText("乙");
      await checked.click();
    }
    expect(app.requests("restore_field")).toHaveLength(1);
    await app.restart();
    const after = await call("get_task", { id });
    expect(after.notes).toBe("保持");
    if (field === "title") expect(after.title).toBe("历史初值");
    else expect(after.tag_ids.sort()).toEqual([...event.fields.tag_ids].sort());
  });

for (const fault of ["原频率", "日期延后", "返回模板", "重复实例"])
  test("规则与实例的矛盾回执只核对，不重发 · " + fault, async ({ app }) => {
    const { page, call } = app;
    const { id, d } = await setup(app);
    const rule = fault === "原频率" || fault === "日期延后";
    const op = rule ? "set_recurrence" : "generate_occurrences";
    await d.getByText("重复任务", { exact: true }).click();
    if (rule) await d.getByLabel("频率").selectOption("weekly");
    else await d.getByLabel("生成实例至").fill("2027-01-02");
    await inject(page, op, fault);
    const sent = app.observeReply(op);
    await button(d, rule ? "保存重复规则" : "生成实例").click();
    await sent;
    const checked = button(d, "已检查保存结果");
    await expect(checked).toBeEnabled();
    await expect(
      d.getByRole("alert").filter({ hasText: "已检查保存结果" }),
    ).toContainText(rule ? "每周" : "2027-01-02");
    expect(app.requests(op)).toHaveLength(1);
    await checked.click();
    if (rule) {
      await expect(button(d, "生成实例")).toBeDisabled();
      await button(d, "放弃草稿并载入最新规则").click();
      await d.getByLabel("生成实例至").fill("2027-01-02");
    }
    const generated = app.observeReply("generate_occurrences");
    await button(d, "生成实例").click();
    expect((await generated).ids).toHaveLength(rule ? 1 : 0);
    await expect(button(d, "已检查保存结果")).toHaveCount(0);
    await app.restart();
    const tasks = (await call("snapshot")).tasks;
    expect(tasks.find((row) => row.id === id).recurrence).toMatchObject({
      start: "2027-01-01",
      frequency: rule ? "weekly" : "daily",
    });
    expect(
      tasks
        .filter((row) => row.series_id === id)
        .map((row) => row.planned_date)
        .sort(),
    ).toEqual(rule ? ["2027-01-01"] : ["2027-01-01", "2027-01-02"]);
  });
