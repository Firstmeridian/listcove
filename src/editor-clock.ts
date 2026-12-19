import { useEffect, useMemo, useState } from "react";
import {
  call,
  displayInstant,
  errorMessage,
  useText,
  type CivilTime,
  type Task,
  type TimeIntent,
} from "./model";

type Resolved = { intent: TimeIntent; clock: CivilTime };

// Keep the wall time, zone, and original instant together. Replaying an
// earlier save may refresh the other field in a different zone.
type TimeField = {
  local: string;
  zone?: string;
  initial?: CivilTime & { zone: string };
  original?: TimeIntent;
};

export function timeField(
  task: Task | undefined,
  field: "due" | "reminder",
): TimeField {
  const initial = task?.editor_times?.[field];
  const original = task?.[field];
  return initial && original && "at" in original
    ? { local: initial.local, zone: initial.zone, initial, original }
    : { local: "" };
}

export function enterTime(
  field: TimeField,
  local: string,
  zone: string,
): TimeField {
  return { ...field, local, zone: local ? zone : undefined };
}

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
  field: TimeField,
  timezone: string,
  enabled = true,
) {
  const t = useText();
  const local = enabled ? field.local : "";
  // Re-entering an identical minute preserves the exact instant only in
  // its original zone. Clearing both controls releases the draft's zone.
  const initial = field.initial?.zone === timezone ? field.initial : undefined;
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
  const intent = request
    ? result?.choice?.intent
    : local
      ? field.original
      : null;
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
  return {
    intent,
    clock: clock && { ...clock, zone: timezone },
    pending,
    error,
    retry,
    hint,
  };
}
