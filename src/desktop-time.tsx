import { useContext, useEffect, useState, type ReactNode } from "react";
import {
  call,
  type Clock,
  DesktopClock,
  errorMessage,
  Preferences,
  systemTimezone,
  useClock,
  useText,
  validCivilDay,
} from "./model";

// A native picker can stay open past midnight. The window's refresh on
// focus may still be in flight, or the next minute tick may not have run.
// Only relative filters need another civil-day calculation.
export function useScopeClock() {
  const { zone, day, system, retry } = useClock();
  const fixed = useContext(Preferences).timezone;
  const changedZone = () => !fixed && systemTimezone() !== system;
  return async (relative: boolean) => {
    if (!relative && !changedZone()) return true;
    for (let attempt = 0; attempt < 2 && !changedZone(); attempt++) {
      const at = new Date().toISOString();
      const current = await call<{ day: string }>("desktop_clock", {
        timezone: zone,
        at,
      });
      if (current.day !== day || changedZone()) break;
      // A delayed response can itself straddle the boundary. Recheck once
      // if the sampled minute changed before it came back.
      if (at.slice(0, 16) === new Date().toISOString().slice(0, 16))
        return true;
    }
    retry?.();
    return false;
  };
}

// Render inside the current modal when one is open so retry is reachable.
export function ClockNotice() {
  const t = useText();
  const { switching, failure, retry } = useClock();
  if (failure && retry)
    return (
      <p className="error" role="alert">
        {switching
          ? t("无法切换时区", "Could not switch time zones")
          : t("无法更新本机日期", "Could not refresh the date")}{" "}
        · {failure}{" "}
        <button type="button" onClick={retry}>
          {t("重试", "Retry")}
        </button>
      </p>
    );
  if (!switching)
    return failure ? (
      <p className="meta" role="status">
        {t("正在重新核对本机日期…", "Checking the date again…")}
      </p>
    ) : null;
  return (
    <p className="meta" role="status">
      {t(
        "正在切换时区，请稍候再设置时间或保存任务。",
        "Switching time zones. Please wait before entering times or saving a task.",
      )}
    </p>
  );
}

// Keep one clock for the whole window. A focus event, a new preference or
// the next minute can each supersede a read already in flight.
export function DesktopTime({
  preference,
  children,
}: {
  preference?: string;
  children: ReactNode;
}) {
  const [clock, setClock] = useState<Clock>();
  const [system, setSystem] = useState(systemTimezone);
  const [failure, setFailure] = useState<{
    message: string;
    retrying: boolean;
  }>();
  const [attempt, retry] = useState(0);
  // Compare the requested zone during render, before the effect starts.
  // Keep the previous clock mounted for existing drafts, but never let a
  // new wall time inherit it while a different zone awaits confirmation.
  const switching =
    !!clock && (preference || system) !== (clock.unsupported ?? clock.zone);
  useEffect(() => {
    let generation = 0;
    async function update() {
      const request = ++generation;
      const system = systemTimezone();
      setSystem(system);
      // A retry does not make the previous day safe to use again. Keep
      // automatic task defaults unverified until the newest read succeeds.
      setFailure((prior) =>
        prior && !prior.retrying ? { ...prior, retrying: true } : prior,
      );
      const requested = preference || system;
      const at = new Date().toISOString();
      const read = (timezone: string) =>
        call<{ day: string }>("desktop_clock", { timezone, at });
      try {
        let zone = requested;
        let day: string;
        try {
          // Preferences can outlive a system or WebView downgrade.
          new Intl.DateTimeFormat("en", { timeZone: zone });
          day = (await read(zone)).day;
        } catch (e) {
          if (
            !(e instanceof RangeError) &&
            !errorMessage(e).includes("invalid timezone")
          )
            throw e;
          zone = "UTC";
          day = (await read(zone)).day;
        }
        if (request !== generation) return;
        if (!validCivilDay(day)) throw Error("invalid_clock_day");
        setFailure(undefined);
        const unsupported = zone === requested ? undefined : requested;
        setClock((prev) =>
          prev?.zone === zone &&
          prev.day === day &&
          prev.unsupported === unsupported
            ? prev
            : { zone, day, unsupported },
        );
      } catch (e) {
        if (request === generation)
          setFailure({
            message: errorMessage(e) || "unknown_error",
            retrying: false,
          });
      }
    }
    void update();
    window.addEventListener("focus", update);
    const tick = setInterval(update, 60000);
    return () => {
      ++generation;
      window.removeEventListener("focus", update);
      clearInterval(tick);
    };
  }, [preference, attempt]);
  return (
    <DesktopClock.Provider
      value={{
        ...(clock ?? { zone: "UTC", day: "" }),
        system,
        switching,
        failure: failure?.message,
        retry: failure?.retrying ? undefined : () => retry((x) => x + 1),
      }}
    >
      {clock ? children : <ClockNotice />}
    </DesktopClock.Provider>
  );
}
