import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, RefreshCw, Settings2 } from "lucide-react";
import { call, errorMessage, useClock, useText, type Prefs } from "./model";
import { Picker } from "./controls";

function TimeZoneSetting({
  prefs,
  change,
}: {
  prefs: Prefs;
  change: (p: Prefs) => void;
}) {
  const { system, zone, unsupported } = useClock();
  const t = useText();
  const [zones, setZones] = useState<string[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void call<string[]>("list_timezones")
      .then((names) => {
        if (!active) return;
        // Only offer display zones supported by both the WebView and the core.
        const browser =
          typeof Intl.supportedValuesOf === "function"
            ? new Set(Intl.supportedValuesOf("timeZone"))
            : undefined;
        setZones(
          names
            .filter((name) => {
              if (name === "UTC" || browser?.has(name)) return true;
              // supportedValuesOf omits aliases such as Asia/Kathmandu on some WebViews.
              try {
                new Intl.DateTimeFormat("en", { timeZone: name });
                return true;
              } catch {
                return false;
              }
            })
            .sort(),
        );
      })
      .catch((e) => {
        if (active) setError(errorMessage(e));
      });
    return () => {
      active = false;
    };
  }, []);
  const follow = t(`跟随系统 (${system})`, `Follow system (${system})`);
  return (
    <div className="field zone-setting">
      <span>{t("显示时区", "Display time zone")}</span>
      <Picker
        label={t("显示时区", "Display time zone")}
        selected={[prefs.timezone || "system"]}
        empty={unsupported || prefs.timezone || follow}
        items={[
          { id: "system", name: follow, deleted: false },
          ...zones.map((id) => ({ id, name: id, deleted: false })),
        ]}
        change={([id]) =>
          change({ ...prefs, timezone: id === "system" ? undefined : id })
        }
      />
      <p className="meta">
        {t(
          "用于本机的「今天」、日历和任务时间。切换时区不会改变已设提醒的触发时刻。",
          "Applies to Today, the calendar and time entry on this device. Existing reminders keep their scheduled instant.",
        )}
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  );
}

interface ReminderState {
  enabled: boolean;
  permission: string;
  platform: string;
  last_error?: string | null;
}

export function Settings({
  prefs,
  change,
}: {
  prefs: Prefs;
  change: (p: Prefs) => void;
}) {
  const t = useText(),
    [reminder, setReminder] = useState<ReminderState | null>(null),
    [error, setError] = useState(""),
    [readError, setReadError] = useState(""),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const generation = useRef(0);
  const load = useCallback(async () => {
    const request = ++generation.current;
    try {
      const state = await call<ReminderState>("reminder_state");
      if (request === generation.current) {
        setReminder(state);
        setReadError("");
      }
    } catch (e) {
      if (request === generation.current) setReadError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
    window.addEventListener("focus", load);
    return () => {
      generation.current++;
      window.removeEventListener("focus", load);
    };
  }, [load]);
  const run = async (
    op?: "reminder_set" | "reminder_test",
    input: Record<string, unknown> = {},
  ) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (op) await call(op, input);
      if (op === "reminder_test")
        setNotice(t("已请求系统投递", "System delivery requested"));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      await load();
      setBusy(false);
    }
  };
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
    <div className="page-stack">
      <section className="panel section-body">
        <h2>
          <Settings2 />
          {t("显示偏好", "Display preferences")}
        </h2>
        <div className="pref-grid">
          <label>
            {t("界面语言", "Language")}
            <select
              value={prefs.lang}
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
              value={prefs.appearance}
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
              value={prefs.dates}
              onChange={(e) => change({ ...prefs, dates: e.target.value })}
            >
              <option value="localized">{t("本地化", "Localized")}</option>
              <option value="iso">YYYY-MM-DD</option>
            </select>
          </label>
          <label>
            {t("每周第一天", "Week starts on")}
            <select
              value={prefs.week}
              onChange={(e) =>
                change({ ...prefs, week: Number(e.target.value) })
              }
            >
              <option value={1}>{t("星期一", "Monday")}</option>
              <option value={0}>{t("星期日", "Sunday")}</option>
            </select>
          </label>
        </div>
        <TimeZoneSetting prefs={prefs} change={change} />
      </section>
      <fieldset className="panel section-body" disabled={busy}>
        <div className="section-heading">
          <h2>
            <Bell />
            {t("本机运行期提醒", "On-device reminders")}
          </h2>
          <button type="button" onClick={() => void run()}>
            <RefreshCw size={16} />
            {t("刷新提醒状态", "Refresh reminder status")}
          </button>
        </div>
        {reminder && (
          <>
            <p className="meta">
              {reminder.platform} · {t("通知权限", "Notification permission")} ·{" "}
              {permissions[reminder.permission] || reminder.permission}
            </p>
            {reminder.last_error && (
              <p className="error" role="status">
                <b>{t("最近投递错误", "Last delivery error")}</b> ·{" "}
                {reminder.last_error}
              </p>
            )}
            <label className="check">
              <input
                type="checkbox"
                checked={reminder.enabled}
                onChange={(e) =>
                  void run("reminder_set", { enabled: e.target.checked })
                }
              />
              {t("启用此设备提醒", "Enable reminders on this device")}
            </label>
          </>
        )}
        <p>
          {t(
            "应用运行时投递。启动或从睡眠恢复后汇总仍有效的错过提醒。",
            "Delivered while ListCove runs. On launch or wake, still-relevant missed reminders are summarized.",
          )}
        </p>
        <button
          disabled={!reminder?.enabled}
          onClick={() => void run("reminder_test", {})}
        >
          {t("测试通知", "Test notification")}
        </button>
      </fieldset>
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {readError && (
        <p className="error" role="alert">
          {readError}
        </p>
      )}
    </div>
  );
}
