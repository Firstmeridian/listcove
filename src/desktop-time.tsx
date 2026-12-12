import { useEffect, useState, type ReactNode } from "react";
import {
  call,
  DesktopClock,
  errorMessage,
  systemTimezone,
  useText,
} from "./model";

type Clock = {
  zone: string;
  day: string;
  system: string;
  unsupported?: string;
};

// Keep one clock for the whole window. A focus event, a new preference or
// the next minute can each supersede a read already in flight.
export function DesktopTime({
  preference,
  children,
}: {
  preference?: string;
  children: ReactNode;
}) {
  const t = useText();
  const [clock, setClock] = useState<Clock>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let generation = 0;
    async function update() {
      const request = ++generation;
      const system = systemTimezone();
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
        const unsupported = zone === requested ? undefined : requested;
        setClock((prev) =>
          prev?.zone === zone &&
          prev.day === day &&
          prev.system === system &&
          prev.unsupported === unsupported
            ? prev
            : { zone, day, system, unsupported },
        );
        setError("");
      } catch (e) {
        if (request === generation) setError(errorMessage(e));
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
    <>
      {error && (
        <p className="error" role="alert">
          {t("无法更新本机日期", "Could not refresh the date")} · {error}{" "}
          <button onClick={() => retry((x) => x + 1)}>
            {t("重试", "Retry")}
          </button>
        </p>
      )}
      {clock && (
        <DesktopClock.Provider value={clock}>{children}</DesktopClock.Provider>
      )}
    </>
  );
}
