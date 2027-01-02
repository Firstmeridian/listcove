import { useLayoutEffect, useRef, useState } from "react";
import { useText } from "./model";
import type { WorkspaceOwner } from "./filter-scope";

type FeedbackText = string | ((t: ReturnType<typeof useText>) => string);
type Area = "export" | "import" | "backup";
export type Announce = (
  text: FeedbackText,
  kind?: "status" | "alert",
  accepted?: string | "changed",
) => void;
export function ownerKey(owner: WorkspaceOwner) {
  return JSON.stringify([
    owner.expected_workspace_id,
    owner.expected_writer_id,
  ]);
}

// A late file operation must not take the place of a newer message or
// expose a file path from a different workspace. A confirmed adoption
// can be announced on either side of its own directory refresh.
export function useFileFeedback(visible: boolean, owner?: WorkspaceOwner) {
  const key = owner ? ownerKey(owner) : "";
  // Once the host has denied this owner, even a failed directory refresh
  // cannot make its old file decisions actionable again.
  const active = useRef(key);
  const [rejected, reject] = useState<string>();
  useLayoutEffect(() => {
    active.current = key;
    reject(undefined);
    return () => {
      active.current = "";
    };
  }, [key]);
  const current = () => active.current === key;
  const latest = useRef({ backup: 0, export: 0, import: 0 });
  type Result = {
    text: FeedbackText;
    kind: "status" | "alert";
    owner: string;
    accepted?: string;
  };
  const [messages, setMessages] = useState<Partial<Record<Area, Result>>>({});
  // Retire already displayed notices on exit. An action that is still
  // running may finish while away, and its result belongs to this area.
  useLayoutEffect(() => {
    if (!visible) setMessages({});
  }, [visible]);
  const begin = (area: Area, keep = false): Announce => {
    const id = ++latest.current[area];
    if (!keep) setMessages((m) => ({ ...m, [area]: undefined }));
    return (text, kind = "status", accepted) => {
      if (accepted && accepted !== key && current()) {
        active.current = "";
        reject(key);
      }
      if (latest.current[area] === id)
        setMessages((m) => ({
          ...m,
          [area]: { text, kind, owner: key, accepted },
        }));
    };
  };
  const show = (area: Area) => {
    const message = messages[area];
    return message &&
      (message.owner === key ||
        message.accepted === key ||
        message.accepted === "changed") ? (
      <Message message={message} />
    ) : null;
  };
  return { begin, show, current, blocked: rejected === key };
}
// A late result can push another decision's active control down, even
// without scrolling. Show both where possible, otherwise keep the new
// focus target in view. Never steal focus to announce a result.
export function revealFileResult(node: HTMLElement) {
  const focus = document.activeElement;
  const main = node.closest("main");
  // A task dialog has its own scroller, even when nested in main.
  if (!main || node.closest("dialog") || focus?.closest("main") !== main) {
    node.scrollIntoView({ block: "nearest" });
    return;
  }
  const a = focus.getBoundingClientRect(),
    b = node.getBoundingClientRect(),
    v = main.getBoundingClientRect();
  const top = Math.min(a.top, b.top),
    bottom = Math.max(a.bottom, b.bottom);
  if (bottom - top <= v.height)
    main.scrollTop += Math.min(top - v.top, 0) + Math.max(bottom - v.bottom, 0);
  else if (a.top < v.top || a.bottom > v.bottom)
    focus.scrollIntoView({ block: "nearest" });
}

function Message({
  message,
}: {
  message: { text: FeedbackText; kind: "status" | "alert" };
}) {
  const p = useRef<HTMLParagraphElement>(null);
  const t = useText();
  useLayoutEffect(() => {
    if (p.current) revealFileResult(p.current);
  }, [message]);
  return (
    <p
      ref={p}
      role={message.kind}
      className={message.kind === "alert" ? "error file-result" : "file-result"}
    >
      {typeof message.text === "string" ? message.text : message.text(t)}
    </p>
  );
}
export type FilePanel = {
  owner: WorkspaceOwner;
  refresh: () => void;
  feedback: ReturnType<typeof useFileFeedback>;
};
