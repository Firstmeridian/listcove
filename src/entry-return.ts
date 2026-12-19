import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

// Preserve an in-progress return across read retries, but never take focus
// back after the user has chosen another destination.
export function useEntryReturn({
  scope,
  busy,
  opener,
  ready,
  fallback,
  retry,
}: {
  scope: string;
  // Navigation or an open modal suspends restoration. Only a detail
  // dialog supplies a task ID to resume when it closes.
  busy: boolean;
  opener?: string;
  ready: boolean;
  fallback: () => HTMLElement | null;
  retry: RefObject<HTMLButtonElement | null>;
}) {
  const returning = useRef<{ scope: string; entry: string } | null>(null);
  // If a later notification tears down a focused row, follow the same task
  // into the new result. A disconnected row alone is not proof it moved.
  const keepFocusedEntry = useCallback(
    (button: HTMLButtonElement | null) => {
      if (!button) return;
      return () => {
        if (button === document.activeElement && !returning.current)
          returning.current = { scope, entry: button.id };
      };
    },
    [scope],
  );

  useLayoutEffect(() => {
    if (busy) {
      returning.current = opener ? { scope, entry: opener } : null;
      return;
    }
    const from = returning.current;
    if (!from) return;
    const home = fallback();
    const entry = document.getElementById(from.entry);
    const again = retry.current;
    const active = document.activeElement;
    if (
      from.scope !== scope ||
      (active &&
        active !== document.body &&
        active !== entry &&
        active !== home &&
        active !== again)
    ) {
      returning.current = null;
      return;
    }
    if (ready) {
      (entry ?? home)?.focus();
      if (!entry) {
        returning.current = null;
        return;
      }
    } else {
      (again ?? home)?.focus({ preventScroll: !again });
    }

    // Keep tracking the returned entry while it has focus. A late save can
    // still trigger a refresh after Escape, even if the DOM node is reused.
    const leave = (event: Event) => {
      if (
        event instanceof KeyboardEvent &&
        [
          "Shift",
          "Control",
          "Alt",
          "Meta",
          "CapsLock",
          "AltGraph",
          "NumLock",
          "ScrollLock",
          "Fn",
          "FnLock",
        ].includes(event.key)
      )
        return;
      if (
        event.target !== again ||
        (event instanceof KeyboardEvent &&
          event.key !== "Enter" &&
          event.key !== " ")
      ) {
        returning.current = null;
        cleanup();
      }
    };
    const events = ["focusin", "pointerdown", "keydown"] as const;
    const cleanup = () => {
      for (const event of events)
        document.removeEventListener(event, leave, true);
      window.removeEventListener("blur", leave);
    };
    for (const event of events) document.addEventListener(event, leave, true);
    window.addEventListener("blur", leave);
    return cleanup;
  });
  return keepFocusedEntry;
}
