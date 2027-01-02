import { spawnSync } from "node:child_process";
import { expect } from "@playwright/test";

export function readTool(profile, app, name) {
  return callTool(profile, app, name, {});
}

export function callTool(profile, app, name, input) {
  const commands = [
    { id: 1, method: "initialize", params: {} },
    {
      id: 2,
      method: "tools/call",
      params: { name, arguments: input },
    },
  ];
  const child = spawnSync(profile.command, profile.args, {
    cwd: app.directory,
    env: { ...process.env, ...profile.env },
    encoding: "utf8",
    timeout: 12000,
    input: commands
      .map((c) => JSON.stringify({ jsonrpc: "2.0", ...c }) + "\n")
      .join(""),
  });
  expect(child.status).toBe(0);
  const result = JSON.parse(child.stdout.trim().split("\n").at(-1));
  if (result.result?.isError || result.error) return null;
  return result.result.structuredContent;
}
