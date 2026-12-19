import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, Link2, Monitor } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { call, errorMessage, useText, useClock, useLanguage } from "./model";
import { ActionCheckbox, useDraftInput } from "./controls";
import { useActivation } from "./activation";

type Device = {
  id: string;
  endpoint: string;
  name?: string;
  last_sync?: number;
  last_error?: string;
  session?: string;
  state?: string;
};
type Status = {
  name: string;
  device_id: string;
  workspace_id: string;
  endpoint: string;
  port: number;
  auto_sync: boolean;
  auto_revision: number;
  trust_revision: number;
  discovery_error?: string;
  discovered: Device[];
  peers: Device[];
  pending: Device[];
};
type DeviceProps = {
  workspaceId: string;
  refresh: () => void;
  quickDraft: boolean;
};
type PairResult = { workspace_id: string; id: string; status: string };

export function Devices(props: DeviceProps) {
  // Pairing can change the workspace before the acknowledgement arrives.
  // Keep only its receipt across the switch, never an invitation or intent.
  const [paired, setPaired] = useState<PairResult | null>(null);
  return (
    <WorkspaceDevices
      key={props.workspaceId}
      {...props}
      paired={paired}
      setPaired={setPaired}
    />
  );
}

function WorkspaceDevices({
  workspaceId,
  refresh,
  quickDraft,
  paired,
  setPaired,
}: DeviceProps & {
  paired: PairResult | null;
  setPaired: (value: PairResult | null) => void;
}) {
  const t = useText();
  const { zone } = useClock();
  const lang = useLanguage();
  const { checkbox, interruption } = useActivation();
  const target = { expected_workspace_id: workspaceId };
  const [status, setStatus] = useState<Status | null>(null),
    [invite, setInvite] = useState(""),
    [until, setUntil] = useState(0);
  const [join, setJoin] = useState(""),
    [endpoint, setEndpoint] = useState(""),
    [operation, setOperation] = useState<"auto" | "other" | null>(null),
    [error, setError] = useState(""),
    [readError, setReadError] = useState(""),
    [message, setMessage] = useState("");
  const [removing, setRemoving] = useState<{
      id: string;
      revision: number;
    } | null>(null),
    [pendingSince, setPendingSince] = useState<number | null>(null);
  const joinInput = useDraftInput<HTMLTextAreaElement>(join);
  const endpointInput = useDraftInput(endpoint);
  const busy = operation !== null;
  const generation = useRef(0);
  const writing = useRef(false);
  const reading = useRef(false);
  const autoIntent = useRef<boolean | undefined>(undefined);
  const load = useCallback(async () => {
    const request = ++generation.current;
    reading.current = true;
    try {
      const result = await call<Status>("sync_status");
      if (request !== generation.current) return;
      if (result.workspace_id !== workspaceId) {
        setStatus(null);
        refresh();
        return;
      }
      setStatus(result);
      setReadError("");
      // A lost write receipt doesn't imply a failed write. Only a fresh
      // observation can establish that the requested setting took effect.
      if (autoIntent.current === result.auto_sync) {
        autoIntent.current = undefined;
        setError("");
      }
    } catch (e) {
      if (request !== generation.current) return;
      setStatus(null);
      setReadError(errorMessage(e));
    } finally {
      if (request === generation.current) reading.current = false;
    }
  }, [workspaceId, refresh]);
  useEffect(() => {
    const tick = () => {
      if (!writing.current && !reading.current) void load();
    };
    void load();
    const timer = setInterval(tick, 5000);
    return () => {
      generation.current++;
      clearInterval(timer);
    };
  }, [load]);
  const run = async (fn: () => Promise<void>, auto?: boolean) => {
    if (writing.current || !status) return;
    writing.current = true;
    const request = ++generation.current;
    autoIntent.current = auto;
    setOperation(auto === undefined ? "other" : "auto");
    setPaired(null);
    setError("");
    setMessage("");
    try {
      await fn();
    } catch (e) {
      const detail = errorMessage(e);
      if (detail === "workspace_changed") refresh();
      if (detail === "stale_pairing") {
        setRemoving(null);
        setPendingSince(null);
      }
      setError(detail);
    } finally {
      if (request === generation.current) await load();
      writing.current = false;
      setOperation(null);
    }
  };
  const { onChange, ...press } = checkbox(
    () => [workspaceId, status?.auto_sync, String(status?.auto_revision), busy],
    () => {
      const enabled = !status?.auto_sync;
      void run(async () => {
        await call("sync_auto", {
          ...target,
          enabled,
          expected_auto_revision: status?.auto_revision,
        });
      }, enabled);
    },
  );
  const sync = (id?: string) =>
    run(async () => {
      await call("sync_now", {
        ...target,
        ...(id ? { id } : {}),
        ...(endpoint.trim() ? { endpoint: endpoint.trim() } : {}),
      });
      refresh();
      setMessage(
        t(
          "同步请求已处理，请查看设备状态。",
          "Sync attempt finished. Check the device status below.",
        ),
      );
    });
  return (
    <div className="page-stack">
      <section className="panel section-body">
        <h2>
          <Monitor />
          {t("此设备", "This device")}
        </h2>
        {status && (
          <>
            <b>{status.name}</b>
            <code>{status.device_id}</code>
            {status.discovery_error && (
              <p role="status">
                {t(
                  "自动发现不可用，可填写手工端点。",
                  "Discovery is unavailable. Enter a manual endpoint.",
                )}{" "}
                {status.discovery_error}
              </p>
            )}
            <p className="meta">
              {t("本机端点", "Local endpoint")} · {status.endpoint}
            </p>
            <label className="check" {...press}>
              <ActionCheckbox
                checked={status.auto_sync}
                aria-disabled={busy}
                onChange={onChange}
              />
              {t("自动同步", "Automatic sync")}
            </label>
            <p
              className="meta"
              role={operation === "auto" ? "status" : undefined}
            >
              {operation === "auto"
                ? t("正在核对自动同步设置…", "Checking automatic sync…")
                : t(
                    "关闭后，本机不再定时发起同步，仍可接收已配对设备发起的同步。",
                    "When off, this device stops initiating automatic sync. Paired devices can still start a sync.",
                  )}
            </p>
            {interruption}
          </>
        )}
        {readError && (
          <div className="error line" role="alert">
            <span>
              {t("尚未核对同步状态。", "Sync status is unverified.")}{" "}
              {readError}
            </span>
            <button disabled={busy} onClick={() => void load()}>
              {t("重试", "Retry")}
            </button>
          </div>
        )}
        <button disabled={busy || !status} onClick={() => void sync()}>
          <RefreshCw size={15} />
          {t("立即同步", "Sync now")}
        </button>
      </section>
      <section className="panel section-body">
        <h2>
          <Link2 />
          {t("配对设备", "Pair devices")}
        </h2>
        <button
          disabled={busy || !status}
          onClick={() =>
            void run(async () => {
              const r = await call<{ invitation: string; expires_at: number }>(
                "sync_invite",
                target,
              );
              setInvite(r.invitation);
              setUntil(r.expires_at);
            })
          }
        >
          {t("创建限时邀请", "Create temporary invitation")}
        </button>
        {status && invite && Date.now() / 1000 < until && (
          <div className="section-body">
            <QRCodeSVG
              value={invite}
              size={292}
              marginSize={4}
              className="invite-code"
            />
            <p>
              {t("有效至", "Expires at")}{" "}
              {new Date(until * 1000).toLocaleTimeString(lang, {
                timeZone: zone,
              })}
            </p>
            <textarea
              readOnly
              aria-label={t("邀请文本", "Invitation")}
              value={invite}
            />
            <button
              onClick={() =>
                void run(async () => {
                  await navigator.clipboard.writeText(invite);
                  setMessage(t("邀请已复制", "Invitation copied"));
                })
              }
            >
              {t("复制邀请", "Copy invitation")}
            </button>
          </div>
        )}
        <label>
          {t("在新设备粘贴邀请", "Paste invitation on the new device")}
          <textarea
            disabled={busy}
            {...joinInput}
            onChange={(e) => {
              setJoin(e.target.value);
              if (pendingSince !== null) setMessage("");
              setPendingSince(null);
            }}
          />
        </label>
        <label>
          {t("手工端点（可选）", "Manual endpoint (optional)")}
          <input
            list="discovered"
            disabled={busy}
            {...endpointInput}
            placeholder="192.168.1.10:4567"
            onChange={(e) => setEndpoint(e.target.value)}
          />
          <datalist id="discovered">
            {status?.discovered.map((d) => (
              <option key={d.id} value={d.endpoint} />
            ))}
          </datalist>
        </label>
        {quickDraft && join.trim() && (
          <p className="meta" role="status">
            {t(
              "加入其他工作区后，快速新增草稿仅供核对和复制，关闭窗口后不保留。",
              "After joining another workspace, the quick draft is read-only until you close the window.",
            )}
          </p>
        )}
        <button
          disabled={!join.trim() || busy || !status}
          onClick={() =>
            void run(async () => {
              if (!status) return;
              const revision = pendingSince ?? status.trust_revision;
              const r = await call<PairResult>("sync_join", {
                ...target,
                expected_trust_revision: revision,
                invitation: join.trim(),
                ...(endpoint.trim() ? { endpoint: endpoint.trim() } : {}),
              });
              setPendingSince(r.status === "pending" ? revision : null);
              if (r.status === "pending")
                setMessage(
                  t(
                    "请在发起设备上确认，然后在此完成配对。",
                    "Confirm on the inviting device, then finish pairing here.",
                  ),
                );
              if (r.status === "paired") {
                setPaired(r);
                setJoin("");
                refresh();
              }
            })
          }
        >
          {pendingSince !== null
            ? t("完成配对", "Finish pairing")
            : t("请求加入", "Request to join")}
        </button>
        {status?.pending.map((d) => (
          <div key={d.session} className="section-body">
            <strong>{d.name || d.endpoint}</strong>
            <code>{d.id}</code>
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await call("sync_confirm", {
                    ...target,
                    expected_trust_revision: status.trust_revision,
                    id: d.id,
                    session: d.session,
                  });
                })
              }
            >
              {t("确认此设备", "Confirm this device")}
            </button>
          </div>
        ))}
      </section>
      <section className="panel section-body">
        <h2>{t("已配对设备", "Paired devices")}</h2>
        {status && !status.peers.length && (
          <p className="empty">{t("尚无配对设备", "No paired devices")}</p>
        )}
        {status?.peers.map((d) => (
          <div className="section-body device" key={d.id}>
            <b>{d.name || d.endpoint}</b>
            <code>{d.id}</code>
            <span>
              {
                (
                  {
                    waiting: t("等待对端", "Waiting for peer"),
                    syncing: t("同步中", "Syncing"),
                    synced: t("双方已确认", "Acknowledged by both devices"),
                    unreachable: t("无法连接", "Unreachable"),
                  } as Record<string, string>
                )[d.state || ""]
              }{" "}
              ·{" "}
              {d.last_error ||
                (d.last_sync
                  ? t("最近同步", "Last synced") +
                    " · " +
                    new Date(d.last_sync * 1000).toLocaleString(lang, {
                      timeZone: zone,
                    })
                  : t("等待对端", "Waiting for peer"))}
            </span>
            <div className="inline wrap">
              <button disabled={busy} onClick={() => void sync(d.id)}>
                {t("连接并同步", "Connect and sync")}
              </button>
              {removing?.id === d.id ? (
                <>
                  <button onClick={() => setRemoving(null)}>
                    {t("取消", "Cancel")}
                  </button>
                  <button
                    className="danger"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await call("sync_remove", {
                          ...target,
                          id: d.id,
                          expected_trust_revision: removing.revision,
                        });
                        setRemoving(null);
                      })
                    }
                  >
                    {t("确认移除此直连设备", "Remove direct connection")}
                  </button>
                </>
              ) : (
                <button
                  onClick={() =>
                    setRemoving({ id: d.id, revision: status.trust_revision })
                  }
                >
                  {t("移除", "Remove")}
                </button>
              )}
            </div>
          </div>
        ))}
      </section>
      {message && <p role="status">{message}</p>}
      {paired?.workspace_id === workspaceId &&
        status?.peers.some((p) => p.id === paired.id) && (
          <p role="status">{t("已配对", "Paired")}</p>
        )}
      {error && (
        <p className="error" role="alert">
          {error === "stale_pairing"
            ? t(
                "配对信息已变化，请核对设备后重试。",
                "Pairing changed. Review the device and try again.",
              )
            : error === "stale_auto_sync"
              ? t(
                  "自动同步设置已变化，请核对当前开关后重试。",
                  "Automatic sync changed. Review the current setting and try again.",
                )
              : error}
        </p>
      )}
    </div>
  );
}
