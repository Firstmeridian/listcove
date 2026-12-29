import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Bell, RefreshCw, Settings2 } from "lucide-react";
import { call, errorMessage, useText, type Prefs } from "./model";
import { AboutLink } from "./about";
import { ActionCheckbox, useDraftSelect } from "./controls";
import { useActivation } from "./activation";
import type { WorkspaceOwner } from "./filter-scope";
import { ZonePicker } from "./zone-picker";

interface ReminderState {
  revision: number;
  enabled: boolean;
  permission: string;
  platform: string;
  last_error?: string | null;
}

function ReminderSettings({
  owner,
  refresh,
}: {
  owner: WorkspaceOwner;
  refresh: () => void;
}) {
  const t = useText(),
    [reminder, setReminder] = useState<ReminderState | null>(null),
    [error, setError] = useState(""),
    [readError, setReadError] = useState(""),
    [settled, setSettled] = useState<number | null>(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const { expected_workspace_id: workspaceId, expected_writer_id: writerId } =
    owner;
  const generation = useRef(0);
  const [origin] = useState(() => crypto.randomUUID());
  const workspaceChanged = useCallback(() => {
    ++generation.current;
    setReminder(null);
    setSettled(generation.current);
    setReadError("workspace_changed");
    refresh();
  }, [refresh]);
  const load = useCallback(async () => {
    const request = ++generation.current;
    setSettled(null);
    try {
      const state = await call<ReminderState>("reminder_state", owner);
      if (request === generation.current) {
        setReminder(state);
        setReadError("");
      }
    } catch (e) {
      if (request !== generation.current) return;
      const message = errorMessage(e);
      if (message === "workspace_changed") workspaceChanged();
      else {
        // A write may already have committed, even without a receipt.
        // Only a fresh read may re-enable the toggle and test button.
        setReminder(null);
        setReadError(message);
      }
    } finally {
      if (request === generation.current) setSettled(request);
    }
  }, [workspaceId, writerId, workspaceChanged]);
  useEffect(() => {
    let active = true;
    const start = generation.current;
    const subscription = listen<string>("reminders-changed", ({ payload }) => {
      if (active && payload !== origin) void load();
    });
    void subscription
      .catch(() => {})
      .then(() => {
        if (active && start === generation.current) void load();
      });
    window.addEventListener("focus", load);
    return () => {
      active = false;
      generation.current++;
      window.removeEventListener("focus", load);
      void subscription.then((off) => off()).catch(() => {});
    };
  }, [load, origin]);
  // Disabling the fieldset on window focus drops keyboard focus. Keep the
  // controls mounted and block actions even before the pending render.
  const waiting = busy || settled === null;
  const { guard, checkbox, interruption } = useActivation();
  const blocked = () => busy || settled !== generation.current;
  const intent = () => [
    workspaceId,
    writerId,
    reminder?.enabled,
    reminder?.revision?.toString(),
  ];
  const run = async (
    op?: "reminder_set" | "reminder_test",
    input: Record<string, unknown> = {},
  ) => {
    if (blocked() || (op && !reminder)) return;
    ++generation.current;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (op)
        await call(
          op,
          {
            ...input,
            ...owner,
            expected_revision: reminder?.revision,
          },
          origin,
        );
      if (op === "reminder_test")
        setNotice(t("已请求系统投递", "System delivery requested"));
    } catch (e) {
      const message = errorMessage(e);
      if (message === "workspace_changed") {
        workspaceChanged();
        setBusy(false);
        return;
      }
      setError(
        message === "reminder_changed"
          ? t(
              "提醒设置已更改，本次操作未执行。请核对后重试。",
              "Reminder settings changed. Nothing was applied. Review and try again.",
            )
          : message,
      );
    }
    await load();
    setBusy(false);
  };
  const { onChange, ...press } = checkbox(
    intent,
    () => void run("reminder_set", { enabled: !reminder?.enabled }),
    blocked,
  );
  const permissions: Record<string, string> = {
    "not-determined": t("尚未询问", "Not requested"),
    denied: t("已拒绝", "Denied"),
    authorized: t("已允许", "Authorized"),
    provisional: t("临时允许", "Provisional"),
    "app-bundle-required": t("需从已安装应用启动", "Launch the installed app"),
    unavailable: t("不可用", "Unavailable"),
    "service-available": t("通知服务可用", "Notification service available"),
    "service-unavailable": t(
      "通知服务不可用",
      "Notification service unavailable",
    ),
    "system-managed": t("系统管理", "Managed by the system"),
    "not-registered": t(
      "启用提醒后向 Windows 登记",
      "Registers with Windows when reminders are enabled",
    ),
    "disabled-by-application": t("此应用的通知已关闭", "Disabled for this app"),
    "disabled-by-user": t("用户已关闭通知", "Disabled by the user"),
    "disabled-by-policy": t("组策略已禁用通知", "Disabled by group policy"),
    "disabled-by-manifest": t(
      "应用清单已禁用通知",
      "Disabled by the app manifest",
    ),
  };
  return (
    <>
      <fieldset className="panel section-body" aria-busy={waiting}>
        <div className="section-heading">
          <h2>
            <Bell />
            {t("本机提醒", "On-device reminders")}
          </h2>
          <button
            type="button"
            aria-disabled={waiting}
            onClick={() => void run()}
          >
            <RefreshCw size={16} />
            {t("刷新提醒状态", "Refresh reminder status")}
          </button>
        </div>
        {reminder && (
          <>
            <p className="meta">
              {reminder.platform === "macos"
                ? "macOS"
                : reminder.platform === "windows"
                  ? "Windows"
                  : reminder.platform === "linux"
                    ? "Linux"
                    : reminder.platform}{" "}
              · {t("通知权限", "Notification permission")} ·{" "}
              {permissions[reminder.permission] || reminder.permission}
            </p>
            {reminder.last_error && (
              <p className="error" role="status">
                <b>{t("最近投递错误", "Last delivery error")}</b> ·{" "}
                {reminder.last_error}
              </p>
            )}
            <label className="check" {...press}>
              <ActionCheckbox
                checked={reminder.enabled}
                aria-disabled={waiting}
                onChange={onChange}
              />
              {t("启用此设备提醒", "Enable reminders on this device")}
            </label>
          </>
        )}
        <p>
          {t(
            "应用运行时发送提醒。启动或唤醒后，会汇总错过且仍有效的提醒。",
            "Delivered while ListCove runs. On launch or wake, still-relevant missed reminders are summarized.",
          )}
        </p>
        <button
          disabled={!reminder?.enabled}
          aria-disabled={waiting || !reminder?.enabled}
          {...guard(intent, () => void run("reminder_test"), blocked)}
        >
          {t("测试通知", "Test notification")}
        </button>
        {interruption}
      </fieldset>
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {readError && (
        <p className="error" role="alert">
          {readError === "workspace_changed"
            ? t(
                "工作区已切换，请核对当前工作区的提醒设置。",
                "Workspace changed. Review reminders in the current workspace.",
              )
            : t(
                "无法核对当前提醒设置，请刷新提醒状态。",
                "Could not verify the current settings. Refresh reminder status.",
              ) +
              " " +
              readError}
        </p>
      )}
    </>
  );
}

export function Settings({
  prefs,
  change,
  owner,
  refresh,
  showAbout,
}: {
  prefs: Prefs;
  change: (p: Prefs) => void;
  owner: WorkspaceOwner;
  refresh: () => void;
  showAbout: () => void;
}) {
  const t = useText();
  const languageInput = useDraftSelect(prefs.lang);
  const appearanceInput = useDraftSelect(prefs.appearance);
  const datesInput = useDraftSelect(prefs.dates);
  const weekInput = useDraftSelect(String(prefs.week));
  return (
    <div className="page-stack settings">
      <section className="panel section-body">
        <h2>
          <Settings2 />
          {t("显示偏好", "Display preferences")}
        </h2>
        <div className="pref-grid">
          <label>
            {t("界面语言", "Language")}
            <select
              {...languageInput}
              onChange={(e) =>
                change({ ...prefs, lang: e.target.value as Prefs["lang"] })
              }
            >
              <option value="zh-CN">简体中文</option>
              <option value="en">English</option>
            </select>
          </label>
          <label>
            {t("外观", "Appearance")}
            <select
              {...appearanceInput}
              onChange={(e) => change({ ...prefs, appearance: e.target.value })}
            >
              <option value="system">{t("跟随系统", "System")}</option>
              <option value="light">{t("浅色", "Light")}</option>
              <option value="dark">{t("深色", "Dark")}</option>
            </select>
          </label>
          <label>
            {t("日期显示", "Date format")}
            <select
              {...datesInput}
              onChange={(e) => change({ ...prefs, dates: e.target.value })}
            >
              <option value="localized">{t("本地化", "Localized")}</option>
              <option value="iso">YYYY-MM-DD</option>
            </select>
          </label>
          <label>
            {t("每周第一天", "Week starts on")}
            <select
              {...weekInput}
              onChange={(e) =>
                change({ ...prefs, week: Number(e.target.value) })
              }
            >
              <option value={1}>{t("星期一", "Monday")}</option>
              <option value={0}>{t("星期日", "Sunday")}</option>
            </select>
          </label>
        </div>
        <ZonePicker
          followSystem
          label={t("显示时区", "Display time zone")}
          value={prefs.timezone}
          change={(timezone) => change({ ...prefs, timezone })}
        />
        <p className="meta">
          {t(
            "用于本机的「今天」、日历和任务时间。切换时区不会改变已设提醒的触发时刻。",
            "Applies to Today, the calendar and time entry on this device. Existing reminders keep their scheduled instant.",
          )}
        </p>
      </section>
      <ReminderSettings
        key={JSON.stringify(owner)}
        owner={owner}
        refresh={refresh}
      />
      <AboutLink open={showAbout} />
    </div>
  );
}
