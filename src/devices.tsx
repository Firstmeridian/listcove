import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Link2, Monitor } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { call, errorMessage, useText, useClock, useLanguage } from "./model";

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
  discovery_error?: string;
  discovered: Device[];
  peers: Device[];
  pending: Device[];
};
export function Devices({
  refresh,
  quickDraft,
}: {
  refresh: () => void;
  quickDraft: boolean;
}) {
  const t = useText();
  const { zone } = useClock();
  const lang = useLanguage();
  const [status, setStatus] = useState<Status | null>(null),
    [invite, setInvite] = useState(""),
    [until, setUntil] = useState(0);
  const [join, setJoin] = useState(""),
    [endpoint, setEndpoint] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const [removing, setRemoving] = useState(""),
    [waiting, setWaiting] = useState(false);
  const load = useCallback(
    () => call<Status>("sync_status").then(setStatus),
    [],
  );
  useEffect(() => {
    let active = true;
    const tick = () => {
      if (active)
        void load().catch((e) => {
          if (active) setError(errorMessage(e));
        });
    };
    tick();
    const timer = setInterval(tick, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [load]);
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const sync = (id?: string) =>
    run(async () => {
      await call("sync_now", {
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
            <label className="check">
              <input
                type="checkbox"
                checked={status.auto_sync}
                disabled={busy}
                onChange={(e) =>
                  void run(async () => {
                    await call("sync_auto", { enabled: e.target.checked });
                  })
                }
              />
              {t("自动同步", "Automatic sync")}
            </label>
          </>
        )}
        <button disabled={busy} onClick={() => void sync()}>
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
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const r = await call<{ invitation: string; expires_at: number }>(
                "sync_invite",
              );
              setInvite(r.invitation);
              setUntil(r.expires_at);
            })
          }
        >
          {t("创建限时邀请", "Create temporary invitation")}
        </button>
        {invite && Date.now() / 1000 < until && (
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
            value={join}
            onChange={(e) => {
              setJoin(e.target.value);
              setWaiting(false);
            }}
          />
        </label>
        <label>
          {t("手工端点（可选）", "Manual endpoint (optional)")}
          <input
            list="discovered"
            value={endpoint}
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
          disabled={!join.trim() || busy}
          onClick={() =>
            void run(async () => {
              const r = await call<{ status: string }>("sync_join", {
                invitation: join.trim(),
                ...(endpoint.trim() ? { endpoint: endpoint.trim() } : {}),
              });
              setWaiting(r.status === "pending");
              setMessage(
                r.status === "pending"
                  ? t(
                      "请在发起设备上确认，然后在此完成配对。",
                      "Confirm on the inviting device, then finish pairing here.",
                    )
                  : t("已配对", "Paired"),
              );
              if (r.status === "paired") {
                setJoin("");
                refresh();
              }
            })
          }
        >
          {waiting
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
                  await call("sync_confirm", { id: d.id, session: d.session });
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
              {removing === d.id ? (
                <>
                  <button onClick={() => setRemoving("")}>
                    {t("取消", "Cancel")}
                  </button>
                  <button
                    className="danger"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await call("sync_remove", { id: d.id });
                        setRemoving("");
                      })
                    }
                  >
                    {t("确认移除此直连设备", "Remove direct connection")}
                  </button>
                </>
              ) : (
                <button onClick={() => setRemoving(d.id)}>
                  {t("移除", "Remove")}
                </button>
              )}
            </div>
          </div>
        ))}
      </section>
      {message && <p role="status">{message}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
