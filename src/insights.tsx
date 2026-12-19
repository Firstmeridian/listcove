import { useActivation } from "./activation";
import {
  checked,
  pendingKey,
  remember,
  resume,
  type IssueRequest,
  type IssueReply,
  type Issuance,
} from "./issuance";
import { useCategoryLabels } from "./category-labels";
import { useQueryRead } from "./query-read";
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
import { Picker } from "./controls";
import {
  available,
  call,
  errorMessage,
  useClock,
  useLanguage,
  useDate,
  useText,
  type Query,
  type WorkspaceMeta,
} from "./model";

const readTools = ["list_lists", "list_tags", "search_tasks", "get_task"];
const workspaceTools = ["create_list", "create_tag"];
type Client = {
  id: string;
  name: string;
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
function Grant({
  client,
  tools,
  active,
  save,
  remove,
}: {
  client: Client;
  tools: string[];
  active: { lists: WorkspaceMeta["lists"]; ids: Set<string> };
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
  const labels = useCategoryLabels();
  const { guard, interruption } = useActivation();
  const selected = lists.filter((id) => active.ids.has(id));
  const grantedTools = all
    ? chosen
    : chosen.filter((tool) => !workspaceTools.includes(tool));
  return (
    <details className="client">
      <summary>
        {client.name} <small>{client.id}</small>
      </summary>
      <div className="section-body">
        <p>
          {t("基础读取工具", "Read tools")} · {readTools.join(", ")}
        </p>
        <div className="columns">
          {tools
            .filter((id) => !readTools.includes(id))
            .map((id) => (
              <label key={id} className="check">
                <input
                  type="checkbox"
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
                <code>{id}</code>
              </label>
            ))}
        </div>
        <label className="check">
          <input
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
                {t("授权范围", "Access scope")} ·{" "}
                {selected.map((id) => labels.lists.get(id)).join("、")}
              </p>
            )}
            {selected.length !== lists.length && (
              <p className="meta" role="status">
                {t(
                  "部分清单已删除，客户端已失去对它们的访问权限。保存时将移除这些选择。",
                  "Access to deleted lists has ended. Saving removes them from this selection.",
                )}
              </p>
            )}
            <p className="meta">
              {t(
                "未选择清单时，客户端无法访问任务。创建清单和标签需要允许访问所有清单。",
                "Without a selected list, the client cannot access tasks. Creating lists or tags requires access to all lists.",
              )}
            </p>
          </>
        )}
        {interruption}
        <div className="inline wrap">
          <button
            {...guard(
              () => [
                client.id,
                all,
                ...grantedTools,
                null,
                ...(all
                  ? []
                  : selected.flatMap((id) => [id, labels.lists.get(id)])),
              ],
              () => void save(client, grantedTools, all ? null : selected),
            )}
          >
            {t("保存授权", "Save permissions")}
          </button>
          <button
            className="danger"
            onClick={() =>
              confirm ? void remove(client.id) : setConfirm(true)
            }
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
  const key = pendingKey(data);
  const [issue, setIssue] = useState<Issuance | undefined>(() =>
    resume(key, data.workspace_id),
  );
  const [revoking, setRevoking] = useState<string>();
  const unverified = issue && "id" in issue && issue.id === revoking;
  const config = !unverified && issue?.kind === "config" ? issue : undefined;
  const review = !unverified && issue?.kind === "review" ? issue : undefined;
  const target = review && state?.clients.find((c) => c.id === review.id);
  const pending = issue?.kind === "pending" ? issue.input : undefined;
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
    return { lists, paths, ids: new Set(paths.keys()) };
  }, [data.lists, data.groups]);
  const request = useRef(0);
  const load = async () => {
    const id = ++request.current;
    const next = await call<Access>("ai_state", {
      expected_workspace_id: data.workspace_id,
    });
    if (id !== request.current) return;
    setState(next);
    setIssue((previous) => checked(previous, next.clients));
    setRevoking(undefined);
    return next;
  };
  useEffect(() => {
    const read = load();
    const id = request.current;
    void read.catch((e) => {
      if (id === request.current) setError(errorMessage(e));
    });
    return () => {
      ++request.current;
    };
  }, []);
  async function run(fn: () => Promise<void | ((state: Access) => void)>) {
    if (busy) return;
    ++request.current;
    setBusy(true);
    setError("");
    try {
      const verify = await fn();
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
      setBusy(false);
    }
  }
  function send(input: IssueRequest) {
    void run(async () => {
      remember(key, input);
      setIssue({ kind: "pending", input });
      try {
        const reply = await call<IssueReply>("ai_create", input);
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
            onClick={() => void run(async () => {})}
          >
            <RefreshCw size={16} />
          </button>
        </div>
        {state && (
          <p className="meta">
            {t("服务可用", "Service available")} · stdio · {state.executable}
          </p>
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
            if (issue) return;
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
            value={pending?.name ?? name}
            readOnly={!!issue && !config}
            onChange={(e) => setName(e.target.value)}
          />
          <button disabled={!!issue}>
            {t("添加只读客户端", "Add read-only client")}
          </button>
        </form>
        {pending && !busy && (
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
        {unverified && !busy && (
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
          <div key={review.id} className="section-body">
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
        {config && (
          <div className="section-body">
            <strong>
              {t("客户端配置", "Client configuration")} · {config.name}{" "}
              <small>{config.id}</small>
            </strong>
            <p>
              {t(
                "请将配置复制到客户端并妥善保管。访问凭据仅显示这一次，离开页面或隐藏后无法再次查看。添加下一个客户端前，请先完成并隐藏这份配置。",
                "Copy the configuration to your client and keep it private. You cannot view this credential again after leaving the page or hiding it. Finish and hide this configuration before adding another client.",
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
            key={c.id + JSON.stringify(c)}
            client={c}
            tools={state.tools}
            active={active}
            save={(prior, tools, list_ids) =>
              run(async () => {
                await call("ai_grant", {
                  id: prior.id,
                  tools,
                  list_ids,
                  expected_workspace_id: data.workspace_id,
                  expected_paths: list_ids?.map((id) => active.paths.get(id)),
                  expected: { tools: prior.tools, list_ids: prior.list_ids },
                });
              })
            }
            remove={(id) =>
              run(async () => {
                // Keep the only copy in memory but hide it until a matching
                // read verifies the grant, even if the first read also fails.
                if (issue && "id" in issue && issue.id === id) setRevoking(id);
                try {
                  await call("ai_revoke", {
                    id,
                    expected_workspace_id: data.workspace_id,
                  });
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
        {state?.calls.map((c, i) => (
          <div className="log-entry" key={i}>
            <b>{c.tool}</b>
            <span>{c.result}</span>
            <small>
              {format(c.at)} · {c.client}
            </small>
            {c.object_ids.length > 0 && <code>{c.object_ids.join(", ")}</code>}
          </div>
        ))}
      </section>
      {error && (
        <p role="alert" className="error">
          {error}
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
  revision,
}: {
  scope: Query | null;
  revision: number;
}) {
  const t = useText(),
    [filtered, setFiltered] = useState(false);
  const tagNames = useCategoryLabels().tags;
  const { zone, switching } = useClock();
  const lang = useLanguage();
  const query = switching ? null : filtered ? scope : { timezone: zone };
  const { value: s, failure } = useQueryRead<Stats>("stats", query, revision);
  const city = zoneLabel(s?.timezone ?? zone, lang);
  return (
    <div className="page-stack">
      <div className="inline help-anchor stats-scope">
        <select
          aria-label={t("统计范围", "Statistics scope")}
          value={String(filtered)}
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
      {!switching && !query && (
        <p role="status">
          {t("当前筛选没有匹配的任务", "No tasks match the current filter")}
        </p>
      )}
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
      {failure}
    </div>
  );
}
