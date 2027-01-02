import { ScopeSummary } from "./scope-summary";
import { useActivation } from "./activation";
import { listen } from "@tauri-apps/api/event";
import {
  checked,
  pendingKey,
  remember,
  resume,
  type IssueRequest,
  type IssueReply,
  type Issuance,
} from "./issuance";
import {
  categoryCaption,
  categoryKey,
  rowHints,
  useCategoryLabels,
} from "./category-labels";
import "./management.css";
import { useQueryRead } from "./query-read";
import { scopeOwner, useScopeQuery, type FilterScope } from "./filter-scope";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChartNoAxesCombined,
  KeyRound,
  ClipboardList,
  Activity,
  RefreshCw,
} from "lucide-react";
import { zoneLabel } from "./zone-picker";
import { PageHelp } from "./page-help";
import { DraftChoice, Picker, useDraftInput, useDraftSelect } from "./controls";
import {
  available,
  call,
  errorMessage,
  useClock,
  useLanguage,
  useDate,
  useText,
  type WorkspaceMeta,
} from "./model";

const readTools = ["list_lists", "list_tags", "search_tasks", "get_task"];
const workspaceTools = ["create_list", "create_tag"];
function toolName(id: string, t: ReturnType<typeof useText>) {
  switch (id) {
    case "list_lists":
      return t("查看清单", "View lists");
    case "list_tags":
      return t("查看标签", "View tags");
    case "search_tasks":
      return t("搜索任务", "Search tasks");
    case "get_task":
      return t("查看任务", "View tasks");
    case "create_tasks":
      return t("创建任务", "Create tasks");
    case "update_task":
      return t("修改任务", "Edit tasks");
    case "set_task_completed":
      return t("完成或重开任务", "Complete or reopen tasks");
    case "create_list":
      return t("创建清单", "Create lists");
    case "create_tag":
      return t("创建标签", "Create tags");
    default:
      return id;
  }
}
type Client = {
  id: string;
  name: string;
  revision: number;
  tools: string[];
  list_ids: string[] | null;
};
type Access = {
  clients: Client[];
  tools: string[];
  calls: {
    at: string;
    client: string;
    tool: string;
    result: string;
    object_ids: string[];
  }[];
  executable: string;
};
function sameSelection(a: string[] | null, b: string[] | null) {
  if (a === null || b === null || a === b) return a === b;
  if (a.length !== b.length) return false;
  const ids = new Set(a);
  return ids.size === new Set(b).size && b.every((id) => ids.has(id));
}
function matchesGrant(client: Client, tools: string[], lists: string[] | null) {
  return (
    sameSelection(tools, client.tools) && sameSelection(lists, client.list_ids)
  );
}
function grantNames(
  ids: string[],
  names: ReadonlyMap<string, string>,
  t: ReturnType<typeof useText>,
) {
  // A single literal can itself be a quoted placeholder or the joined
  // names of several lists. Use the same escaping as the multi-picker.
  const empty = t("未选择清单", "No lists selected");
  return ids
    .map((id) => categoryCaption(names.get(id) ?? id, true, empty))
    .join(t("、", ", "));
}

// Show the last verified grant separately from the editable selection.
// A missing directory entry can also mean metadata has not arrived yet.
function EffectiveGrant({
  client,
  deleted,
  compact = false,
}: {
  client: Client;
  deleted: Set<string>;
  compact?: boolean;
}) {
  const t = useText();
  const labels = useCategoryLabels();
  const lists = client.list_ids?.filter((id) => !deleted.has(id));
  const writes = client.tools.filter((tool) => !readTools.includes(tool));
  const Box = compact ? "span" : "div";
  const Line = compact ? "span" : "p";
  return (
    <Box className="effective-grant">
      <Line>
        {t("生效范围", "Current access")} ·{" "}
        {!lists
          ? t("所有清单", "All lists")
          : !lists.length
            ? t("无可访问清单", "No accessible lists")
            : t(
                `指定清单（${lists.length}）`,
                `Selected lists (${lists.length}) `,
              ) + grantNames(lists, labels.lists, t)}
      </Line>
      <Line className="meta">
        {t("写入权限", "Write permissions")} ·{" "}
        {writes.map((id) => toolName(id, t)).join(t("、", ", ")) ||
          t("无（只读）", "None (read-only)")}
      </Line>
    </Box>
  );
}
function Grant({
  client,
  tools,
  namesake,
  active,
  verifying,
  save,
  remove,
}: {
  client: Client;
  tools: string[];
  namesake: boolean;
  active: {
    lists: WorkspaceMeta["lists"];
    ids: Set<string>;
    deleted: Set<string>;
  };
  verifying: boolean;
  save: (
    client: Client,
    tools: string[],
    lists: string[] | null,
  ) => Promise<void>;
  remove: (id: string) => Promise<void>;
}) {
  const t = useText(),
    [chosen, setChosen] = useState(client.tools),
    [all, setAll] = useState(client.list_ids === null),
    [lists, setLists] = useState(client.list_ids || []);
  const [confirm, setConfirm] = useState(false);
  const [prior, setPrior] = useState(client);
  const [held, setHeld] = useState<{
    chosen: string[];
    all: boolean;
    lists: string[];
  }>();
  const labels = useCategoryLabels();
  const { guard, interruption } = useActivation();
  const selected = lists.filter((id) => active.ids.has(id));
  const grantedTools = all
    ? chosen
    : chosen.filter((tool) => !workspaceTools.includes(tool));
  const draft = all ? null : selected;
  const changed = !matchesGrant(prior, grantedTools, all ? null : lists);
  const missing =
    !all && lists.some((id) => !active.ids.has(id) && !active.deleted.has(id));
  if (client.revision !== prior.revision) {
    setPrior(client);
    // Another editor changed this grant. Keep the old choices available
    // for review without silently rebasing them on the new permissions.
    if (changed && !matchesGrant(client, grantedTools, draft))
      setHeld({ chosen, all, lists });
    setChosen(client.tools);
    setAll(client.list_ids === null);
    setLists(client.list_ids || []);
    setConfirm(false);
  }
  return (
    <details
      key={client.revision}
      className="client"
      onToggle={(e) => {
        if (!e.currentTarget.open) setConfirm(false);
      }}
    >
      <summary>
        <span className="client-heading">
          <bdi>{client.name}</bdi>
          {namesake && <small>{client.id}</small>}
          {verifying ? (
            <small>{t("授权待核对", "Access not verified")}</small>
          ) : (
            <EffectiveGrant compact client={client} deleted={active.deleted} />
          )}
          {!verifying && held && (
            <small>{t("草稿待核对", "Review draft")}</small>
          )}
          {!verifying && changed && <small>{t("待保存", "Unsaved")}</small>}
        </span>
      </summary>
      <div className="section-body">
        {!namesake && (
          <small>
            {t("客户端 ID", "Client ID")} · {client.id}
          </small>
        )}
        {held && (
          <div className="section-body">
            <p>
              {t(
                "授权已变更。可载入先前的选择重新核对，保存后才会生效。",
                "Permissions changed. Load your earlier choices to review them. Only saving will apply them.",
              )}
            </p>
            <div className="inline wrap">
              <button
                onClick={() => {
                  setChosen(held.chosen);
                  setAll(held.all);
                  setLists(held.lists);
                  setHeld(undefined);
                }}
              >
                {t("载入旧选择", "Load previous choices")}
              </button>
              <button onClick={() => setHeld(undefined)}>
                {t("放弃旧选择", "Discard previous choices")}
              </button>
            </div>
          </div>
        )}
        <fieldset className="bare section-body" disabled={!!held || missing}>
          <p className="meta">
            {t(
              "在授权范围内可读取清单、标签与任务。可额外允许以下写入操作。",
              "Clients can read lists, tags and tasks in scope. Allow additional writes below.",
            )}
          </p>
          <div className="columns">
            {tools
              .filter((id) => !readTools.includes(id))
              .map((id) => (
                <label key={id} className="check">
                  <DraftChoice
                    type="checkbox"
                    aria-description={id}
                    checked={grantedTools.includes(id)}
                    disabled={!all && workspaceTools.includes(id)}
                    onChange={(e) =>
                      setChosen(
                        e.target.checked
                          ? [...chosen, id]
                          : chosen.filter((x) => x !== id),
                      )
                    }
                  />
                  {toolName(id, t)}
                </label>
              ))}
          </div>
          <label className="check">
            <DraftChoice
              type="checkbox"
              checked={all}
              onChange={(e) => setAll(e.target.checked)}
            />
            {t("允许访问所有清单", "Access all lists")}
          </label>
          {!all && (
            <>
              <Picker
                label={t("可访问清单", "Accessible lists")}
                empty={t("未选择清单", "No lists selected")}
                items={active.lists}
                labels={labels.lists}
                selected={selected}
                change={setLists}
                multiple
              />
              {selected.length > 0 && (
                <p className="meta">
                  {t("所选清单", "Selected lists")} ·{" "}
                  {grantNames(selected, labels.lists, t)}
                </p>
              )}
              {missing ? (
                <p role="status">
                  {t(
                    "部分清单尚未加载。请刷新状态后再保存。",
                    "Some lists are not loaded. Refresh the status before saving.",
                  )}
                </p>
              ) : (
                selected.length !== lists.length && (
                  <p className="meta" role="status">
                    {t(
                      "部分清单已删除，客户端已失去对它们的访问权限。保存时将移除这些选择。",
                      "Access to deleted lists has ended. Saving removes them from this selection.",
                    )}
                  </p>
                )
              )}
              <p className="meta">
                {t(
                  "保存空范围后，客户端将无法访问任务。创建清单和标签需要允许访问所有清单。",
                  "Saving an empty selection blocks task access. Creating lists or tags requires access to all lists.",
                )}
              </p>
            </>
          )}
          {!verifying && changed && (
            <p className="conflict">
              {t(
                "以上选择尚未保存。请核对生效范围和写入权限后再分享配置。",
                "These changes are unsaved. Check current access and write permissions before sharing the configuration.",
              )}
            </p>
          )}
          {interruption}
        </fieldset>
        <div className="inline wrap">
          <button
            disabled={verifying || !!held || missing}
            {...guard(
              () => [
                client.id,
                all,
                ...grantedTools,
                null,
                ...(all
                  ? []
                  : selected.flatMap((id) => [id, labels.targets.get(id)])),
              ],
              () => void save(client, grantedTools, draft),
            )}
          >
            {t("保存授权", "Save permissions")}
          </button>
          <button
            className="danger"
            disabled={verifying}
            {...guard(
              () => [client.id, confirm],
              () => (confirm ? void remove(client.id) : setConfirm(true)),
            )}
          >
            {confirm
              ? t("确认撤销凭据", "Confirm revoke credential")
              : t("撤销客户端", "Revoke client")}
          </button>
        </div>
      </div>
    </details>
  );
}
export function AiAccess({
  data,
  refresh,
}: {
  data: WorkspaceMeta;
  refresh: () => void;
}) {
  const t = useText(),
    format = useDate(),
    [state, setState] = useState<Access | null>(null),
    [error, setError] = useState(""),
    [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  // This identifier lives only for this mounted page, outside the request
  // content used by the host to deduplicate an issuance.
  const [origin] = useState(() => crypto.randomUUID());
  const [verifying, setVerifying] = useState(false);
  const [manualRefresh, setManualRefresh] = useState(false);
  const [readError, setReadError] = useState("");
  const labels = useCategoryLabels();
  const key = pendingKey(data);
  const [issue, setIssue] = useState<Issuance | undefined>(() =>
    resume(key, data.workspace_id),
  );
  const [revoking, setRevoking] = useState<string[]>([]);
  const unverified = issue && "id" in issue && revoking.includes(issue.id);
  const config =
    !verifying && !unverified && issue?.kind === "config" ? issue : undefined;
  const directory = useMemo(() => {
    const clients = state?.clients ?? [];
    return {
      byId: new Map(clients.map((c) => [c.id, c])),
      hints: rowHints(clients, (c) => categoryKey(c.name)),
    };
  }, [state]);
  const configured = config && directory.byId.get(config.id);
  const review =
    !verifying && !unverified && issue?.kind === "review" ? issue : undefined;
  const target = review && directory.byId.get(review.id);
  const pending = issue?.kind === "pending" ? issue.input : undefined;
  const nameInput = useDraftInput(pending?.name ?? name);
  useEffect(() => {
    if (!issue || issue.kind === "config" || issue.kind === "revoked")
      remember(key);
  }, [issue, key]);
  const active = useMemo(() => {
    const lists = available(data.lists);
    const groups = new Map(
      available(data.groups).map((g) => [g.id, g.version]),
    );
    const paths = new Map(
      lists.map((l) => [
        l.id,
        [l.version, l.group_id ? (groups.get(l.group_id) ?? null) : null],
      ]),
    );
    const deleted = new Set(
      data.lists.filter((l) => l.deleted).map((l) => l.id),
    );
    return { lists, paths, ids: new Set(paths.keys()), deleted };
  }, [data.lists, data.groups]);
  const request = useRef(0);
  const writing = useRef(false);
  const deferred = useRef(false);
  const load = async () => {
    const id = ++request.current;
    deferred.current = false;
    let next: Access;
    try {
      next = await call<Access>("ai_state", scopeOwner(data));
    } catch (e) {
      if (id === request.current) {
        const message = errorMessage(e);
        if (message.includes("workspace_changed")) refresh();
        setReadError(message);
      }
      return;
    }
    if (id !== request.current) return;
    setReadError("");
    setVerifying(false);
    setState(next);
    setIssue((previous) => checked(previous, next.clients));
    setRevoking([]);
    return next;
  };
  useEffect(() => {
    const id = request.current;
    let mounted = true;
    const subscription = listen<string>("access-changed", ({ payload }) => {
      if (!mounted || payload === origin) return;
      setVerifying(true);
      // A concurrent read cannot verify our own still-pending write. Its
      // final read can verify both changes, including after a lost reply.
      if (writing.current) deferred.current = true;
      else void load();
    });
    // Subscribe before the initial snapshot, so there is no read/listen gap.
    void subscription
      .catch(() => {
        if (mounted) setManualRefresh(true);
      })
      .then(() => {
        if (mounted && id === request.current) void load();
      });
    return () => {
      mounted = false;
      void subscription.then((off) => off()).catch(() => {});
      ++request.current;
    };
  }, [origin]);
  async function run(fn: () => Promise<void | ((state: Access) => void)>) {
    if (busy) return;
    ++request.current;
    setBusy(true);
    setError("");
    setReadError("");
    writing.current = true;
    try {
      const verify = await fn();
      writing.current = false;
      const next = await load();
      if (next) verify?.(next);
    } catch (e) {
      const message = errorMessage(e);
      if (/workspace_changed|stale_scope/.test(message)) {
        refresh();
        setError(
          t(
            "工作区或授权范围已变化。请核对后重试。",
            "Workspace or access scope changed. Review and try again.",
          ),
        );
        return;
      }
      setError(
        message.includes("stale_permissions")
          ? t(
              "授权已变更，未保存本次修改。请刷新状态后重新核对。",
              "Permissions changed. Refresh the status and review them before saving again.",
            )
          : message,
      );
    } finally {
      writing.current = false;
      if (deferred.current) void load();
      setBusy(false);
    }
  }
  function send(input: IssueRequest) {
    void run(async () => {
      remember(key, input);
      setIssue({ kind: "pending", input });
      try {
        const reply = await call<IssueReply>(
          "ai_create",
          {
            ...input,
            expected_writer_id: data.writer_id,
          },
          origin,
        );
        setName("");
        setIssue({ kind: "check", input, reply });
      } catch (e) {
        const message = errorMessage(e);
        if (
          /workspace_changed|stale_issuance|invalid client name|idempotency_key_reused|invalid issuance request/.test(
            message,
          )
        ) {
          setIssue(undefined);
          if (message.includes("invalid client name")) {
            throw new Error(
              t(
                "请填写客户端名称，最多 256 个 UTF-8 字节。",
                "Enter a client name up to 256 UTF-8 bytes.",
              ),
            );
          }
          if (message.includes("stale_issuance")) {
            setName("");
            throw new Error(
              t(
                "原客户端或授权已变化，未重新签发。请刷新状态并核对客户端。",
                "The client or permissions changed. No replacement was issued. Refresh and review the client.",
              ),
            );
          }
          throw e;
        }
        throw new Error(
          t(
            "签发结果未确认。请重试原请求，已签发的客户端不会重复创建。",
            "Issuance wasn't confirmed. Retry the original request without creating a duplicate client.",
          ),
        );
      }
    });
  }
  return (
    <fieldset disabled={busy} className="bare page-stack">
      <section className="panel section-body">
        <div className="section-heading">
          <h2>
            <KeyRound />
            {t("本机 MCP 访问", "Local MCP access")}
          </h2>
          <button
            className="icon"
            aria-label={t("刷新状态", "Refresh status")}
            onClick={() =>
              void run(async () => {
                setVerifying(true);
                refresh();
              })
            }
          >
            <RefreshCw size={16} />
          </button>
        </div>
        {state && (
          <div className="inline wrap service-info">
            <span className="meta">{t("服务可用", "Service available")}</span>
            <details className="technical">
              <summary>
                {t("服务与工具详情", "Service and tool details")}
              </summary>
              <code>stdio · {state.executable}</code>
              {state.tools.map((tool) => (
                <p key={tool}>
                  {toolName(tool, t)} · <code>{tool}</code>
                </p>
              ))}
            </details>
          </div>
        )}
        <p className="meta">
          {t(
            "新客户端默认可读取所有清单。需要限制范围时，请先修改授权，再把配置交给客户端。",
            "New clients can read all lists by default. To restrict access, change permissions before sharing the configuration.",
          )}
        </p>
        <form
          className="inline wrap"
          onSubmit={(e) => {
            e.preventDefault();
            if (issue || verifying) return;
            send({
              name,
              expected_workspace_id: data.workspace_id,
              request_id: crypto.randomUUID(),
            });
          }}
        >
          <input
            required
            aria-label={t("客户端名称", "Client name")}
            placeholder={t("客户端名称", "Client name")}
            {...nameInput}
            readOnly={!!issue && !config}
            onChange={(e) => setName(e.target.value)}
          />
          <button disabled={!!issue || verifying}>
            {t("添加只读客户端", "Add read-only client")}
          </button>
        </form>
        {manualRefresh && (
          <p role="status">
            {t(
              "无法自动接收其他窗口的授权变动。分享配置前请刷新状态。",
              "Automatic permission updates from other windows are unavailable. Refresh before sharing.",
            )}
          </p>
        )}
        {verifying && !busy && (
          <p role="status">
            {t(
              "授权结果待核对。核对成功后才能使用配置。若读取失败，请刷新状态。",
              "Verifying permissions before showing the configuration. If the check fails, refresh the status.",
            )}
          </p>
        )}
        {pending && !busy && !verifying && (
          <div className="section-body">
            <span role="status">
              {pending.replace
                ? t(
                    "待核对的替换请求将撤销原客户端",
                    "Pending replacement will revoke client",
                  ) +
                  " " +
                  pending.replace.id
                : t(
                    "上次签发仍待核对。",
                    "The previous request is still pending.",
                  )}
            </span>
            <button onClick={() => send(pending)}>
              {t("重试签发", "Retry issuance")}
            </button>
          </div>
        )}
        {revoking.length > 0 && !busy && (
          <p role="status">
            {t(
              "撤销结果待核对。请刷新状态以确认凭据是否仍有效。",
              "Revocation is unconfirmed. Refresh to check whether the credential is still valid.",
            )}
          </p>
        )}
        {issue?.kind === "check" && !busy && (
          <p role="status">
            {t(
              "已收到签发结果。请刷新状态以核对客户端。",
              "A response arrived. Refresh to verify the client.",
            )}
          </p>
        )}
        {issue?.kind === "revoked" && (
          <div className="section-body">
            <p role="status">
              {t(
                "此客户端已撤销，未重新签发。",
                "This client was revoked. No replacement was issued.",
              )}{" "}
              <small>{issue.id}</small>
            </p>
            <button onClick={() => setIssue(undefined)}>
              {t("关闭提示", "Dismiss")}
            </button>
          </div>
        )}
        {review && target && (
          <div key={review.id + "/" + target.revision} className="section-body">
            <strong>
              {t("已签发客户端", "Client already issued")} · {target.name}{" "}
              <small>{target.id}</small>
            </strong>
            <p role="status">
              {t(
                "先前已签发，一次性配置无法再次显示。请核对客户端 ID。",
                "The client was already issued. The one-time configuration cannot be shown again. Verify the client ID.",
              )}
            </p>
            {target.tools.length === 0 && target.list_ids === null ? (
              <>
                <p className="meta">
                  {t(
                    "重新签发会立即撤销该凭据，创建一个可读取所有清单的新客户端。",
                    "Reissuing immediately revokes this credential and creates a new client with read access to all lists.",
                  )}
                </p>
                <button
                  className="danger"
                  onClick={() =>
                    send({
                      name: review.input.name,
                      expected_workspace_id: data.workspace_id,
                      request_id: crypto.randomUUID(),
                      replace: {
                        id: target.id,
                        request_id: review.input.request_id,
                        revision: target.revision,
                      },
                    })
                  }
                >
                  {t("撤销并重新签发", "Revoke and reissue")}
                </button>
              </>
            ) : (
              <p>
                {t(
                  "权限已变更，无法按初始权限重新签发。请核对下方的授权。",
                  "Permissions changed. Review access below before replacing this client.",
                )}
              </p>
            )}
            <button onClick={() => setIssue(undefined)}>
              {t("保留现有客户端", "Keep existing client")}
            </button>
          </div>
        )}
        {config && configured && (
          <div className="section-body">
            <strong>
              {t("客户端配置", "Client configuration")} · {config.name}{" "}
              <small>{config.id}</small>
            </strong>
            <EffectiveGrant client={configured} deleted={active.deleted} />
            <p>
              {t(
                "分享前请核对以上生效授权。未保存的选择不会生效。访问凭据仅显示这一次，离开页面或隐藏后无法再次查看。添加下一个客户端前，请先完成并隐藏这份配置。",
                "Check the access shown above before sharing. Unsaved edits do not apply. Keep the credential private. You cannot view it again after leaving the page or hiding it. Finish and hide this configuration before adding another client.",
              )}
            </p>
            <textarea
              readOnly
              rows={8}
              value={config.text}
              aria-label={t("MCP 客户端配置", "MCP client configuration")}
            />
            <button onClick={() => setIssue(undefined)}>
              {t("完成并隐藏", "Done and hide")}
            </button>
          </div>
        )}
        {state?.clients.map((c) => (
          <Grant
            key={c.id}
            client={c}
            namesake={directory.hints.has(c.id)}
            tools={state.tools}
            active={active}
            verifying={verifying || revoking.includes(c.id)}
            save={(prior, tools, list_ids) =>
              run(async () => {
                setVerifying(true);
                try {
                  await call(
                    "ai_grant",
                    {
                      id: prior.id,
                      tools,
                      list_ids,
                      ...scopeOwner(data),
                      ...labels.forLists(list_ids ?? []),
                      expected_paths: list_ids?.map((id) =>
                        active.paths.get(id),
                      ),
                      expected: {
                        tools: prior.tools,
                        list_ids: prior.list_ids,
                        revision: prior.revision,
                      },
                    },
                    origin,
                  );
                } catch (e) {
                  const message = errorMessage(e);
                  if (message.includes("workspace_changed")) throw e;
                  if (/stale_scope|stale_permissions/.test(message)) {
                    deferred.current = true;
                    throw e;
                  }
                  // An unknown transport result can still be a committed
                  // write. Compare with the host before offering a retry.
                }
                return (next: Access) => {
                  const saved = next.clients.find((c) => c.id === prior.id);
                  if (!saved || !matchesGrant(saved, tools, list_ids))
                    throw new Error(
                      t(
                        "本次选择与生效授权不一致。请核对后重试。",
                        "Current permissions differ from your selection. Review them before retrying.",
                      ),
                    );
                };
              })
            }
            remove={(id) =>
              run(async () => {
                // Keep the only copy in memory but hide it until a matching
                // read verifies the grant, even if the first read also fails.
                setRevoking((ids) => [...ids, id]);
                try {
                  await call("ai_revoke", { id, ...scopeOwner(data) }, origin);
                } catch (e) {
                  if (errorMessage(e).includes("workspace_changed")) throw e;
                  // A lost reply must not leave a revoked credential visible.
                  // A failed send must not discard the only copy either.
                  return (next: Access) => {
                    if (next.clients.some((client) => client.id === id))
                      throw new Error(
                        t(
                          "撤销尚未确认，客户端仍在列表中。请核对后重试。",
                          "Revocation is unconfirmed. The client is still listed. Review it before retrying.",
                        ),
                      );
                  };
                }
                setIssue((current) =>
                  current && "id" in current && current.id === id
                    ? undefined
                    : current,
                );
              })
            }
          />
        ))}
      </section>
      <section className="panel section-body">
        <h2>
          <ClipboardList />
          {t("最近调用", "Recent calls")}
        </h2>
        {state?.calls.length === 0 && (
          <p className="empty">{t("尚无调用记录", "No recorded calls")}</p>
        )}
        {state?.calls.map((c, i) => {
          const client = directory.byId.get(c.client);
          return (
            <details className="technical call-log" key={c.at + c.client + i}>
              <summary>
                {toolName(c.tool, t)} ·{" "}
                {c.result === "ok"
                  ? t("成功", "Succeeded")
                  : t("未完成", "Not completed")}
                <small>
                  {format(c.at)} · {client?.name ?? c.client}{" "}
                  {directory.hints.get(c.client)}
                </small>
              </summary>
              <code>
                {c.tool} · {c.result} · {c.client}
              </code>
              {c.object_ids.length > 0 && (
                <code>{c.object_ids.join(", ")}</code>
              )}
            </details>
          );
        })}
      </section>
      {(readError || error) && (
        <p role="alert" className="error">
          {readError || error}
        </p>
      )}
    </fieldset>
  );
}
type Stats = {
  total: number;
  open: number;
  completed: number;
  important: number;
  by_tag: { id: string; count: number }[];
  timezone: string;
  completion_actions?: number;
};
export function Statistics({
  scope,
  data,
  refresh,
}: {
  scope: FilterScope | undefined;
  data: WorkspaceMeta;
  refresh: () => void;
}) {
  const t = useText(),
    [filtered, setFiltered] = useState(false);
  const scopeInput = useDraftSelect(String(filtered));
  const tagNames = useCategoryLabels().tags;
  const { zone, switching } = useClock();
  const lang = useLanguage();
  const current = useScopeQuery(scope);
  const query = switching
    ? null
    : filtered
      ? current.query
      : { timezone: zone };
  // The host may already have switched while the directory notification
  // is still in flight. Counts and tag labels must use the same snapshot.
  const request = query && {
    ...query,
    ...scopeOwner(data),
    expected_revision: data.revision,
  };
  const {
    value: s,
    failure,
    error,
  } = useQueryRead<Stats>("stats", request, data.revision, {
    beforeRead: filtered ? current.verifyClock : undefined,
  });
  const stale = error === "workspace_changed" || error === "stale_version";
  useEffect(() => {
    if (stale) refresh();
  }, [stale, refresh]);
  const city = zoneLabel(s?.timezone ?? zone, lang);
  return (
    <div className="page-stack">
      <div className="inline help-anchor stats-scope">
        <select
          aria-label={t("统计范围", "Statistics scope")}
          {...scopeInput}
          onChange={(e) => setFiltered(e.target.value === "true")}
        >
          <option value="false">
            {t("全部任务（不含回收站）", "All tasks excluding Trash")}
          </option>
          <option value="true">
            {t("当前任务筛选", "Current task filter")}
          </option>
        </select>
        <PageHelp
          label={t("这些数字如何统计？", "How are these numbers calculated?")}
        >
          {t(
            `按${city}时间统计。「当前已完成」只算现在已完成的任务。「累计完成次数」统计所选范围内标记完成的次数，重新打开后再次完成会再计一次。`,
            `Dates use ${city} time. Currently completed counts tasks that are complete now. Total completions counts each time a task in this scope was marked complete, including after reopening it.`,
          )}
        </PageHelp>
      </div>
      {filtered && <ScopeSummary current={current} />}
      {s && (
        <>
          <div className="metrics">
            {[
              [t("任务总数", "Total tasks"), s.total],
              [t("待完成", "Open"), s.open],
              [t("当前已完成", "Currently completed"), s.completed],
              [t("标记重要", "Marked important"), s.important],
            ].map(([k, n]) => (
              <div className="panel metric" key={k}>
                <span>{k}</span>
                <strong>{n}</strong>
              </div>
            ))}
          </div>
          {s.completion_actions !== undefined && (
            <div className="panel inline">
              <Activity size={18} />
              {t("累计完成次数", "Total completions")}{" "}
              <b>{s.completion_actions}</b>
            </div>
          )}
          <section className="panel section-body">
            <h2>
              <ChartNoAxesCombined />
              {t("标签分布", "Tasks by tag")}
            </h2>
            <p className="meta">
              {t(
                "每个标签分别计数，同一任务可能出现在多个标签下。",
                "Each tag is counted separately. A task can appear under multiple tags.",
              )}
            </p>
            {s.by_tag.map((row) => (
              <div className="stat-row" key={row.id}>
                <span>{tagNames.get(row.id) || row.id}</span>
                <progress value={row.count} max={Math.max(1, s.total)} />
                <b>{row.count}</b>
              </div>
            ))}
          </section>
        </>
      )}
      {stale ? (
        <p role="status">
          {t("正在重新核对统计范围…", "Checking the statistics scope…")}
        </p>
      ) : (
        failure
      )}
    </div>
  );
}
