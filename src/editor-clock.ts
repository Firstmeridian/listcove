import { useEffect, useMemo, useState } from "react";
import {
  call,
  displayInstant,
  errorMessage,
  useText,
  type CivilTime,
  type TimeIntent,
} from "./model";

type Resolved = { intent: TimeIntent; clock: CivilTime };

// The WebView and Rust core can ship different time-zone data. Only compare
// them for a local hint. Selection, filtering and saving all use Rust.
function systemMinute(instant: string, zone: string) {
  const date = displayInstant(instant);
  if (!date) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

export function useEditorTime(
  local: string,
  timezone: string,
  initial?: CivilTime,
  original?: TimeIntent | null,
) {
  const t = useText();
  // Each field retries its own read. Neither a save nor a change to the
  // other field can restart it or reuse a reply for an older wall time.
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(
    () =>
      local && local !== initial?.local
        ? { local, timezone, offset: initial?.offset }
        : null,
    [local, timezone, initial],
  );
  const [reply, setReply] = useState<{
    request: typeof request;
    choice?: Resolved;
    failure?: "gap" | "read";
  }>();
  useEffect(() => {
    if (!request) return;
    let active = true;
    void call<Resolved>("resolve_editor_time", request).then(
      (choice) => {
        if (active) setReply({ request, choice });
      },
      (error) => {
        if (active)
          setReply({
            request,
            failure: errorMessage(error)?.includes("invalid_local_time")
              ? "gap"
              : "read",
          });
      },
    );
    return () => {
      active = false;
    };
  }, [request, attempt]);
  const result = request && reply?.request === request ? reply : undefined;
  const pending = !!request && !result;
  const intent = request ? result?.choice?.intent : local ? original : null;
  const clock = request ? result?.choice?.clock : initial;
  const system = useMemo(
    () => intent && systemMinute(intent.at, timezone),
    [intent, timezone],
  );
  let hint = "";
  if (clock && system && system !== clock.local)
    hint = t(
      `按 UTC${clock.offset} 保存，系统换算为 ${system.replace("T", " ")}`,
      `Will use UTC${clock.offset}. System time is ${system.replace("T", " ")}`,
    );
  else if (local && clock?.ambiguous)
    hint = t(
      `重复时段，采用 UTC${clock.offset}`,
      `Repeated hour at UTC${clock.offset}`,
    );
  const retry =
    result?.failure === "read"
      ? () => {
          setReply(undefined);
          setAttempt((n) => n + 1);
        }
      : undefined;
  const error =
    result?.failure === "gap"
      ? t(
          "此本地时间不存在，请另选时刻",
          "This local time does not exist. Choose a different time.",
        )
      : retry
        ? t("暂时无法换算此时间", "Could not resolve this time")
        : undefined;
  return { intent, clock, pending, error, retry, hint };
}
