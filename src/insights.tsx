import { useEffect, useMemo, useState } from "react";
import {
  ChartNoAxesCombined,
  KeyRound,
  ClipboardList,
  Activity,
  RefreshCw,
} from "lucide-react";
import { Picker } from "./controls";
import {
  available,
  call,
  errorMessage,
  timezone,
  useDate,
  useText,
  type Query,
  type WorkspaceMeta,
} from "./model";

const readTools = ["list_lists", "list_tags", "search_tasks", "get_task"];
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
  data,
  save,
  remove,
}: {
  client: Client;
  tools: string[];
  data: WorkspaceMeta;
  save: (id: string, tools: string[], lists: string[] | null) => Promise<void>;
  remove: (id: string) => Promise<void>;
}) {
  const t = useText(),
    [chosen, setChosen] = useState(client.tools),
    [all, setAll] = useState(client.list_ids === null),
    [lists, setLists] = useState(client.list_ids || []);
  const [confirm, setConfirm] = useState(false);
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
                  checked={chosen.includes(id)}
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
          <Picker
            label={t("可访问清单", "Accessible lists")}
            items={available(data.lists)}
            selected={lists}
            change={setLists}
            multiple
          />
        )}
        <div className="inline wrap">
          <button
            onClick={() => void save(client.id, chosen, all ? null : lists)}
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
export function AiAccess({ data }: { data: WorkspaceMeta }) {
  const t = useText(),
    format = useDate(),
    [state, setState] = useState<Access | null>(null),
    [error, setError] = useState(""),
    [name, setName] = useState("");
  const [config, setConfig] = useState(""),
    [busy, setBusy] = useState(false);
  const load = async () => setState(await call<Access>("ai_state"));
  useEffect(() => {
    void load().catch((e) => setError(errorMessage(e)));
  }, []);
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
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
        <form
          className="inline wrap"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const r = await call<{
                id: string;
                token: string;
                executable: string;
                workspace: string;
              }>("ai_create", { name });
              setName("");
              setConfig(
                JSON.stringify(
                  {
                    mcpServers: {
                      listcove: {
                        command: r.executable,
                        args: ["--mcp"],
                        env: {
                          LISTCOVE_WORKSPACE: r.workspace,
                          LISTCOVE_TOKEN: r.token,
                        },
                      },
                    },
                  },
                  null,
                  2,
                ),
              );
            });
          }}
        >
          <input
            required
            aria-label={t("客户端名称", "Client name")}
            placeholder={t("客户端名称", "Client name")}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button>{t("添加只读客户端", "Add read-only client")}</button>
        </form>
        {config && (
          <div className="section-body">
            <p>
              {t(
                "复制到客户端配置。此配置含访问凭据，请妥善保管。",
                "Copy into the client configuration. Keep this credential private.",
              )}
            </p>
            <textarea
              readOnly
              rows={8}
              value={config}
              aria-label={t("MCP 客户端配置", "MCP client configuration")}
            />
            <button onClick={() => setConfig("")}>
              {t("完成并隐藏", "Done and hide")}
            </button>
          </div>
        )}
        {state?.clients.map((c) => (
          <Grant
            key={c.id + JSON.stringify(c)}
            client={c}
            tools={state.tools}
            data={data}
            save={(id, tools, list_ids) =>
              run(async () => {
                await call("ai_grant", { id, tools, list_ids });
              })
            }
            remove={(id) =>
              run(async () => {
                await call("ai_revoke", { id });
                setConfig("");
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
  data,
  scope,
  revision,
}: {
  data: WorkspaceMeta;
  scope: Query | null;
  revision: number;
}) {
  const t = useText(),
    [result, setStats] = useState<{ key: string; value: Stats } | null>(null),
    [filtered, setFiltered] = useState(false),
    [error, setError] = useState("");
  const tagNames = useMemo(
    () => new Map(data.tags.map((tag) => [tag.id, tag.name])),
    [data.tags],
  );
  const query = filtered ? scope : { timezone: timezone() };
  const key = JSON.stringify([query, revision]);
  const s = result?.key === key ? result.value : null;
  useEffect(() => {
    let alive = true;
    setError("");
    if (!query) return;
    void call<Stats>("stats", query)
      .then((r) => {
        if (alive) setStats({ key, value: r });
      })
      .catch((e) => {
        if (alive) setError(errorMessage(e));
      });
    return () => {
      alive = false;
    };
  }, [key]);
  return (
    <div className="page-stack">
      <div className="inline wrap">
        <select
          aria-label={t("统计范围", "Statistics scope")}
          value={String(filtered)}
          onChange={(e) => setFiltered(e.target.value === "true")}
        >
          <option value="false">{t("整个工作区", "Entire workspace")}</option>
          <option value="true">
            {t("当前任务筛选", "Current task filter")}
          </option>
        </select>
        <span className="meta">{s?.timezone || timezone()}</span>
      </div>
      {!query && (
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
              {t("历史完成动作", "Historical completion actions")}{" "}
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
                "每项任务按稳定身份计数，同一任务可计入多个标签。",
                "Counts use unique task identities. A task may contribute to several tags.",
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
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
