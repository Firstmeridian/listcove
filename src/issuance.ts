import type { WorkspaceMeta } from "./model";

export type IssueRequest = {
  expected_workspace_id: string;
  request_id: string;
  name: string;
  replace?: { id: string; request_id: string; revision: number };
};
export type IssueReply =
  | { id: string; processed: true }
  | { id: string; token: string; executable: string; workspace: string };

export type Issuance =
  | { kind: "pending"; input: IssueRequest }
  | { kind: "check"; input: IssueRequest; reply: IssueReply }
  | { kind: "review"; input: IssueRequest; id: string }
  | { kind: "config"; id: string; name: string; text: string }
  | { kind: "revoked"; id: string };

// An in-flight request can outlive a page. Only keep the original input in
// this window's session. A credential or a reply must never go into storage.
export function pendingKey(data: WorkspaceMeta) {
  return (
    "listcove.issue." + JSON.stringify([data.workspace_id, data.writer_id])
  );
}
export function resume(key: string, workspace: string): Issuance | undefined {
  try {
    const input = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (
      input?.expected_workspace_id === workspace &&
      typeof input.request_id === "string" &&
      typeof input.name === "string" &&
      (!input.replace ||
        (typeof input.replace.id === "string" &&
          typeof input.replace.request_id === "string" &&
          (input.replace.revision === undefined ||
            Number.isSafeInteger(input.replace.revision))))
    )
      return { kind: "pending", input };
  } catch {
    // A window without session storage can still retry in place.
  }
}
export function remember(key: string, input?: IssueRequest) {
  try {
    if (input) sessionStorage.setItem(key, JSON.stringify(input));
    else sessionStorage.removeItem(key);
  } catch {
    // The host owns durable deduplication, independent of WebView storage.
  }
}

// A delayed first response may arrive after revocation. Only show the
// original one-time configuration after reading back the matching client.
export function checked(
  issue: Issuance | undefined,
  clients: { id: string; name: string }[],
): Issuance | undefined {
  if (!issue || issue.kind === "pending" || issue.kind === "revoked")
    return issue;
  const id = issue.kind === "check" ? issue.reply.id : issue.id;
  const current = clients.find((c) => c.id === id);
  if (!current)
    return issue.kind === "config" ? undefined : { kind: "revoked", id };
  if (issue.kind !== "check") return issue;
  const { input, reply } = issue;
  if ("processed" in reply) return { kind: "review", id, input };
  return {
    kind: "config",
    id,
    name: current.name,
    text: JSON.stringify(
      {
        mcpServers: {
          listcove: {
            command: reply.executable,
            args: ["--mcp"],
            env: {
              LISTCOVE_WORKSPACE: reply.workspace,
              LISTCOVE_TOKEN: reply.token,
            },
          },
        },
      },
      null,
      2,
    ),
  };
}
