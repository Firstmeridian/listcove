import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { RefreshCw, Link2, Monitor } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { call, errorMessage, useText, useClock, useLanguage } from "./model";
import { ActionCheckbox, useDraftInput } from "./controls";
import { categoryKey, rowHints } from "./category-labels";
import { useActivation } from "./activation";
import type { WorkspaceOwner } from "./filter-scope";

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
  active_invitation: string | null;
  discovery_error?: string;
  discovered: Device[];
  peers: Device[];
  pending: Device[];
};
type DeviceProps = {
  owner: WorkspaceOwner;
  refresh: () => void;
  quickDraft: boolean;
};
type PairResult = { workspace_id: string; id: string; status: string };
type Invitation = {
  workspace_id: string;
  session: string;
  invitation: string;
  expires_at: number;
};
type Observation = { request: number; status: Status };

function valid(invite: Invitation, status: Status) {
  return (
    invite.workspace_id === status.workspace_id &&
    !!invite.session &&
    invite.session === status.active_invitation &&
    Date.now() < invite.expires_at * 1000
  );
}

// WebKit needs the clipboard call in the activating event. Supply the data
// only once the host has confirmed this exact invitation is still live.
async function copyVerified(text: Promise<string>) {
  if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
    const type = "text/plain";
    const data = text.then((value) => new Blob([value], { type }));
    // Permission can be denied before the browser even reads the item.
    // Observe both promises, including a simultaneous failed verification.
    const write = async () =>
      navigator.clipboard.write([new ClipboardItem({ [type]: data })]);
    await Promise.all([data, write()]);
  } else {
    const value = await text;
    if (navigator.clipboard?.writeText)
      return navigator.clipboard.writeText(value);
    // Older WebViews can still copy a selection. Only use this path if
    // the Clipboard API is absent, never to retry a permission denial.
    const active = document.activeElement;
    const field = document.createElement("textarea");
    field.readOnly = true;
    field.value = value;
    field.style.cssText = "position:fixed;opacity:0;pointer-events:none";
    document.body.append(field);
    try {
      field.select();
      if (!document.execCommand("copy")) throw Error("copy unavailable");
    } finally {
      field.remove();
      if (active instanceof HTMLElement) active.focus({ preventScroll: true });
    }
  }
}

export function Devices(props: DeviceProps) {
  // Pairing can change the workspace before the acknowledgement arrives.
  // Keep only its receipt across the switch, never an invitation or intent.
  const [paired, setPaired] = useState<PairResult | null>(null);
  return (
    <WorkspaceDevices
      key={props.owner.expected_workspace_id}
      {...props}
      paired={paired}
      setPaired={setPaired}
    />
  );
}

function WorkspaceDevices({
  owner: target,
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
  const { expected_workspace_id: workspaceId, expected_writer_id: writerId } =
    target;
  const [status, setStatus] = useState<Status | null>(null),
    [invite, setInvite] = useState<Invitation | "withdrawn" | null>(null),
    [verifying, setVerifying] = useState(false);
  const [origin] = useState(() => crypto.randomUUID());
  const visible =
    status &&
    !verifying &&
    invite &&
    invite !== "withdrawn" &&
    valid(invite, status)
      ? invite
      : null;
  const [join, setJoin] = useState(""),
    [endpoint, setEndpoint] = useState(""),
    [operation, setOperation] = useState<"auto" | "other" | null>(null),
    [error, setError] = useState(""),
    [readError, setReadError] = useState(""),
    [syncFinished, setSyncFinished] = useState(false);
  const [removing, setRemoving] = useState<{
      id: string;
      revision: number;
    } | null>(null),
    [pendingSince, setPendingSince] = useState<number | null>(null);
  const joinInput = useDraftInput<HTMLTextAreaElement>(join);
  const endpointInput = useDraftInput(endpoint);
  const busy = operation !== null;
  const generation = useRef(0);
  const writing = useRef(0);
  const reading = useRef(false);
  const autoIntent = useRef<boolean | undefined>(undefined);
  const [receipt, setReceipt] = useState<{
    session: string;
    outcome: "all" | "part" | "failed";
  } | null>(null);
  // The component is workspace-bound. Only a currently verified invitation
  // may display its receipt, even when an unrelated status read intervened.
  const copyResult =
    receipt && receipt.session === visible?.session ? receipt.outcome : null;
  // There is only one pending copy. If another window supersedes its read,
  // settle it with the newest observation, never with a stale reply.
  const copyCheck = useRef<((result?: Observation) => void) | null>(null);
  const load = useCallback(async () => {
    const request = ++generation.current;
    reading.current = true;
    let observed: Observation | undefined;
    try {
      const result = await call<Status>("sync_status", target);
      if (request !== generation.current) return;
      if (result.workspace_id !== workspaceId) {
        setStatus(null);
        setInvite(null);
        refresh();
        return;
      }
      setStatus(result);
      setInvite((value) =>
        value && value !== "withdrawn" && !valid(value, result)
          ? "withdrawn"
          : value,
      );
      setVerifying(false);
      setReadError("");
      // A lost write receipt doesn't imply a failed write. Only a fresh
      // observation can establish that the requested setting took effect.
      if (autoIntent.current === result.auto_sync) {
        autoIntent.current = undefined;
        setError("");
      }
      observed = { request, status: result };
    } catch (e) {
      if (request !== generation.current) return;
      setStatus(null);
      const message = errorMessage(e);
      if (message === "workspace_changed") refresh();
      setReadError(message);
    } finally {
      if (request === generation.current) {
        reading.current = false;
        copyCheck.current?.(observed);
        copyCheck.current = null;
      }
    }
  }, [workspaceId, writerId, refresh]);
  useEffect(() => {
    let active = true;
    const initial = generation.current;
    const subscription = listen<string>("invitation-changed", ({ payload }) => {
      if (!active || payload === origin) return;
      setVerifying(true);
      // A pending command always finishes with a new read. If the read
      // itself is already in flight, supersede its possibly stale result.
      if (writing.current !== generation.current || !writing.current)
        void load();
    });
    void subscription
      .catch(() => {})
      .then(() => {
        if (active && initial === generation.current) void load();
      });
    const tick = () => {
      if (!writing.current && !reading.current) void load();
    };
    const timer = setInterval(tick, 5000);
    return () => {
      active = false;
      generation.current++;
      copyCheck.current?.();
      copyCheck.current = null;
      clearInterval(timer);
      void subscription.then((off) => off()).catch(() => {});
    };
  }, [load, origin]);
  useEffect(() => {
    if (!invite || invite === "withdrawn") return;
    const timer = setTimeout(
      () => {
        setInvite((value) => (value === invite ? "withdrawn" : value));
      },
      Math.max(0, invite.expires_at * 1000 - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [invite]);
  const run = async (fn: () => Promise<void>, auto?: boolean) => {
    if (writing.current || !status) return;
    const request = ++generation.current;
    writing.current = request;
    if (auto === undefined) setVerifying(true);
    autoIntent.current = auto;
    setOperation(auto === undefined ? "other" : "auto");
    setPaired(null);
    setError("");
    setSyncFinished(false);
    setReceipt(null);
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
      writing.current = 0;
      setOperation(null);
    }
  };
  const copy = (issued: Invitation, text = issued.invitation) => {
    if (!status || verifying || !valid(issued, status)) {
      setInvite("withdrawn");
      return;
    }
    void run(async () => {
      const check = new Promise<Observation | undefined>((resolve) => {
        copyCheck.current = resolve;
      });
      void load();
      const verified = check.then((latest) => {
        if (
          latest?.request !== generation.current ||
          !valid(issued, latest.status)
        )
          throw Error("invitation unavailable");
        return text;
      });
      const session = issued.session;
      try {
        await copyVerified(verified);
        setReceipt({
          session,
          outcome: text === issued.invitation ? "all" : "part",
        });
      } catch {
        // Permission denial can precede the status check. Do not retry by
        // a different API, or turn failed verification into a copy receipt.
        if (
          await verified.then(
            () => true,
            () => false,
          )
        )
          setReceipt({ session, outcome: "failed" });
      }
    });
  };
  const { onChange, ...press } = checkbox(
    () => [workspaceId, status?.auto_sync, String(status?.auto_revision)],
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
    () => busy || !!writing.current,
  );
  const sync = (id?: string) =>
    run(async () => {
      await call("sync_now", {
        ...target,
        ...(id ? { id } : {}),
        ...(endpoint.trim() ? { endpoint: endpoint.trim() } : {}),
      });
      refresh();
      setSyncFinished(true);
    });
  const states: Record<string, string> = {
    waiting: t("等待对端", "Waiting for peer"),
    syncing: t("同步中", "Syncing"),
    synced: t("双方已确认", "Acknowledged by both devices"),
    unreachable: t("无法连接", "Unreachable"),
  };
  const namesakes = rowHints(status?.peers ?? [], (d) =>
    categoryKey(d.name || d.endpoint),
  );
  const pairing =
    (invite && invite !== "withdrawn") ||
    pendingSince !== null ||
    status?.pending.length;
  return (
    <div className="page-stack device-settings">
      <section className="panel section-body">
        <h2>
          <Monitor />
          {t("此设备", "This device")}
        </h2>
        {status && (
          <>
            <b>{status.name}</b>
            {pairing ? <code>{status.device_id}</code> : null}
            {status.discovery_error && (
              <p role="status">
                {t(
                  "自动发现不可用，可在连接设置中填写手工端点。",
                  "Discovery is unavailable. Enter a manual endpoint in connection settings.",
                )}
              </p>
            )}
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
        <details className="technical">
          <summary>
            {t("连接设置", "Connection settings")}
            {endpoint.trim() && " · " + endpoint.trim()}
          </summary>
          {status && (
            <>
              {!pairing && <code>{status.device_id}</code>}
              <p className="meta">
                {t("本机端点", "Local endpoint")} · {status.endpoint}
              </p>
              {status.discovery_error && <p>{status.discovery_error}</p>}
            </>
          )}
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
          <p className="meta">
            {t(
              "通常无需填写。手工端点用于本页的配对与同步。",
              "Usually not needed. This endpoint applies to pairing and sync on this page.",
            )}
          </p>
        </details>
        {readError && (
          <div className="error line" role="alert">
            <details className="technical">
              <summary>
                {t("尚未核对同步状态。", "Sync status is unverified.")}
              </summary>
              <code>{readError}</code>
            </details>
            <button disabled={busy} onClick={() => void load()}>
              {t("重试", "Retry")}
            </button>
          </div>
        )}
        <button disabled={busy || !status} onClick={() => void sync()}>
          <RefreshCw size={15} />
          {t("立即同步", "Sync now")}
        </button>
        {syncFinished && (
          <p role="status">
            {t(
              "同步请求已处理，请查看设备状态。",
              "Sync attempt finished. Check the device status.",
            )}
          </p>
        )}
      </section>
      {status && status.peers.length > 0 && (
        <section className="panel section-body">
          <h2>{t("已配对设备", "Paired devices")}</h2>
          {status.peers.map((d) => (
            <div className="section-body device" key={d.id}>
              <b>{d.name || d.endpoint}</b>
              {paired?.workspace_id === workspaceId && paired.id === d.id && (
                <p role="status">{t("已配对", "Paired")}</p>
              )}
              <span>
                {states[d.state || ""] || t("状态待核对", "Status unverified")}
              </span>
              {d.last_sync != null && (
                <p className="meta">
                  {t("最近同步", "Last synced")} ·{" "}
                  {new Date(d.last_sync * 1000).toLocaleString(lang, {
                    timeZone: zone,
                  })}
                </p>
              )}
              {(namesakes.has(d.id) || removing?.id === d.id) && (
                <code>{d.id}</code>
              )}
              <details className="technical">
                <summary>
                  {d.last_error
                    ? t("连接问题详情", "Connection issue details")
                    : t("连接详情", "Connection details")}
                </summary>
                {!namesakes.has(d.id) && removing?.id !== d.id && (
                  <code>{d.id}</code>
                )}
                {d.name && <code>{d.endpoint}</code>}
                {d.last_error && <p>{d.last_error}</p>}
              </details>
              {removing?.id === d.id && (
                <p className="meta">
                  {t(
                    "仅移除本机与此设备的直接连接，保留已同步的任务。",
                    "Only this direct connection will be removed. Synced tasks will remain.",
                  )}
                </p>
              )}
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
                          await call(
                            "sync_remove",
                            {
                              ...target,
                              id: d.id,
                              expected_trust_revision: removing.revision,
                            },
                            origin,
                          );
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
      )}
      <section className="panel section-body">
        <h2>
          <Link2 />
          {t("配对设备", "Pair devices")}
        </h2>
        {status && !status.peers.length && (
          <p className="meta">
            {t(
              "尚无配对设备。请在已有任务的设备上创建邀请。",
              "No paired devices. Create an invitation on the device with your tasks.",
            )}
          </p>
        )}
        <button
          disabled={busy || !status}
          onClick={() =>
            void run(async () => {
              setInvite((value) => value ?? "withdrawn");
              setInvite(await call<Invitation>("sync_invite", target, origin));
            })
          }
        >
          {t("创建限时邀请", "Create temporary invitation")}
        </button>
        {status && !verifying && invite === "withdrawn" && (
          <p className="meta" role="status">
            {t(
              "此窗口没有可用的邀请。如需配对新设备，请创建新邀请。",
              "No invitation is available in this window. Create a new one to pair another device.",
            )}
          </p>
        )}
        {visible && (
          <div className="section-body">
            <QRCodeSVG
              value={visible.invitation}
              size={292}
              marginSize={4}
              className="invite-code"
            />
            <p>
              {t("有效至", "Expires at")}{" "}
              {new Date(visible.expires_at * 1000).toLocaleTimeString(lang, {
                timeZone: zone,
              })}
            </p>
            <textarea
              readOnly
              aria-label={t("邀请文本", "Invitation")}
              value={visible.invitation}
              onCopy={(event) => {
                event.preventDefault();
                const { selectionStart, selectionEnd } = event.currentTarget;
                if (selectionEnd > selectionStart)
                  copy(
                    visible,
                    visible.invitation.slice(selectionStart, selectionEnd),
                  );
              }}
            />
            <button disabled={busy} onClick={() => copy(visible)}>
              {t("复制邀请", "Copy invitation")}
            </button>
            {copyResult === "failed" ? (
              <p className="error" role="alert">
                {t("无法复制邀请。", "Could not copy the invitation.")}
              </p>
            ) : (
              copyResult && (
                <p role="status">
                  {copyResult === "all"
                    ? t("邀请已复制", "Invitation copied")
                    : t("所选文字已复制", "Selection copied")}
                </p>
              )
            )}
          </div>
        )}
        <label className="receive-invite">
          {t("在新设备粘贴邀请", "Paste invitation on the new device")}
          <textarea
            disabled={busy}
            {...joinInput}
            onChange={(e) => {
              setJoin(e.target.value);
              setPendingSince(null);
            }}
          />
        </label>
        {pendingSince !== null && (
          <p role="status">
            {t(
              "请在发起设备上确认，然后在此完成配对。",
              "Confirm on the inviting device, then finish pairing here.",
            )}
          </p>
        )}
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
              const r = await call<PairResult>(
                "sync_join",
                {
                  ...target,
                  expected_trust_revision: revision,
                  invitation: join.trim(),
                  ...(endpoint.trim() ? { endpoint: endpoint.trim() } : {}),
                },
                origin,
              );
              setPendingSince(r.status === "pending" ? revision : null);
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
                  await call(
                    "sync_confirm",
                    {
                      ...target,
                      expected_trust_revision: status.trust_revision,
                      id: d.id,
                      session: d.session,
                    },
                    origin,
                  );
                })
              }
            >
              {t("确认此设备", "Confirm this device")}
            </button>
          </div>
        ))}
      </section>
      {error && (
        <div className="error" role="alert">
          {error === "stale_pairing" ? (
            t(
              "配对信息已变化，请核对设备后重试。",
              "Pairing changed. Review the device and try again.",
            )
          ) : error === "stale_auto_sync" ? (
            t(
              "自动同步设置已变化，请核对当前开关后重试。",
              "Automatic sync changed. Review the current setting and try again.",
            )
          ) : (
            <details className="technical">
              <summary>
                {t(
                  "无法确认本次操作，请核对设备状态。",
                  "Could not confirm the operation. Check the device status.",
                )}
              </summary>
              <code>{error}</code>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
