import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect } from "./fixture.mjs";

const step = "尚未提交的步骤";
const goodFile = "可用.txt";

async function setup(app, rule) {
  const { page, call } = app;
  const { id } = await call("save_task", { task: { title: "独立保存" } });
  await page.reload();
  await page.locator(".task-content").click();
  const dialog = page.getByRole("dialog");
  const button = (name) => dialog.getByRole("button", { name, exact: true });
  for (const part of ["任务步骤", rule ? "重复任务" : "附件"])
    await dialog.locator("summary").filter({ hasText: part }).click();
  const draft = dialog.getByLabel("步骤名称");
  await draft.fill(step);
  return {
    id,
    dialog,
    draft,
    matches: (input) => input.id === id,
    action: button(rule ? "保存重复规则" : "选择文件…"),
    check: button("已检查保存结果"),
    add: button("添加"),
    facts: async () => ({
      revision: (await call("workspace_meta")).revision,
      task: await call("get_task", { id }),
      history: await call("history", { id }),
    }),
  };
}

for (const [reason, hint] of [
  ["invalid until", "结束日期不能早于起始日期"],
  ["size_limit", "16 MiB"],
  ["invalid_attachment_name", "附件文件名"],
  ["choose a file outside the active workspace", "工作区以外"],
]) {
  test(`宿主明确拒绝 ${reason} 后保留草稿，纠正即可继续保存`, async ({
    app,
  }) => {
    const rule = reason === "invalid until";
    const op = rule ? "set_recurrence" : "add_attachment";
    const { dialog, draft, matches, action, check, add, facts } = await setup(
      app,
      rule,
    );
    const end = dialog.getByLabel("结束日期（可选）");
    if (rule) {
      await dialog.getByLabel("起始日期").fill("2027-01-25");
      await end.fill("2027-01-24");
    } else if (reason === "size_limit") {
      app.files.open = join(app.directory, "大文件");
      await writeFile(app.files.open, "");
      await truncate(app.files.open, 16 * 1024 * 1024 + 1);
    } else if (reason === "invalid_attachment_name") {
      // The host must validate the name before opening the file.
      app.files.open = join(app.directory, "错误:名称.txt");
    } else app.files.open = join(app.workspace, "内部文件");
    const before = await facts();
    const refusal = app.observeReply(op, matches);
    await action.click();
    await expect(refusal).rejects.toThrow(reason);
    await expect(dialog.getByRole("alert").last()).toBeVisible();
    expect(await facts()).toEqual(before);
    await expect(draft).toHaveValue(step);
    expect(await check.count()).toBe(0);
    await expect(dialog.getByRole("alert")).toContainText(hint);
    await expect(add).toBeEnabled();
    if (rule) {
      await expect(end).toHaveValue("2027-01-24");
      await end.fill("2027-01-26");
    } else {
      app.files.open = join(app.directory, goodFile);
      await writeFile(app.files.open, "可读");
    }
    const corrected = app.observeReply(op, matches);
    await action.click();
    expect((await corrected).version).not.toBe(before.task.version);
    expect(app.requests(op)).toHaveLength(2);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(draft).toHaveValue(step);
    await add.click();
    await expect(draft).toHaveValue("");
    await app.restart();
    const { task, history } = await facts();
    expect(task).toMatchObject({
      id: before.task.id,
      steps: [{ title: step }],
      ...(rule
        ? { recurrence: { start: "2027-01-25", until: "2027-01-26" } }
        : { attachments: [{ name: goodFile }] }),
    });
    expect(history.events).toHaveLength(before.history.events.length + 2);
  });
}

test("附件已保存但响应丢失，补读并核对后才能继续", async ({ app }) => {
  const { dialog, matches, draft, action, check, add, facts } = await setup(
    app,
    false,
  );
  app.files.open = join(app.directory, goodFile);
  await writeFile(app.files.open, "原件");
  let committedFile;
  const committed = app.dropNextReply("add_attachment", matches);
  const read = app.holdNextReply("get_task", matches);
  try {
    await action.click();
    const receipt = await committed;
    committedFile = receipt.attachments[0];
    expect((await read.received).version).toBe(receipt.version);
    await expect(check).toBeDisabled();
    await expect(action).toBeDisabled();
    await expect(dialog.getByText(goodFile)).toHaveCount(0);
  } finally {
    read.release();
  }
  await read.delivered;
  // Both the verification receipt and the live attachment list must agree.
  const alert = dialog.getByRole("alert");
  await expect(alert.getByText(goodFile, { exact: true })).toBeVisible();
  const info = alert.locator("details").filter({ hasText: "核对详情" });
  await expect(info.locator("code")).toBeHidden();
  await info.locator("summary").click();
  await expect(info.locator("code")).toBeVisible();
  await expect(info.locator("code")).toContainText(goodFile);
  await expect(info.locator("code")).toContainText(committedFile.sha256);
  await info.locator("summary").click();
  await expect(
    dialog.locator('[id^="file-label-"]').filter({ hasText: goodFile }),
  ).toBeVisible();
  await expect(add).toBeDisabled();
  await expect(action).toBeDisabled();
  await check.click();
  await expect(action).toBeEnabled();
  await expect(draft).toHaveValue(step);
  await add.click();
  await expect(draft).toHaveValue("");
  expect(app.requests("add_attachment")).toHaveLength(1);
  await app.restart();
  expect((await facts()).task).toMatchObject({
    attachments: [{ name: goodFile }],
    steps: [{ title: step }],
  });
});

test("宿主明确拒绝超过字节上限的步骤，压到边界后只新增一次", async ({
  app,
}) => {
  const { dialog, draft, matches, check, add, facts } = await setup(app, false);
  const before = await facts();
  const invalid = "步".repeat(683);
  const valid = "步".repeat(682) + "ab";
  await draft.fill(invalid);
  const refused = app.observeReply("add_step", matches);
  await add.click();
  await expect(refused).rejects.toThrow("invalid_field: title");
  await expect(dialog.getByRole("alert")).toContainText("2048 字节");
  await expect(check).toHaveCount(0);
  await expect(draft).toHaveValue(invalid);
  expect(await facts()).toEqual(before);
  await draft.fill(valid);
  await add.click();
  await expect(draft).toHaveValue("");
  await app.restart();
  const { task, history } = await facts();
  expect(task.steps).toMatchObject([{ title: valid }]);
  expect(history.events).toHaveLength(before.history.events.length + 1);
});
