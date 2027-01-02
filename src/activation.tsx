import {
  useRef,
  useEffect,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { useText, type Task } from "./model";

// A transient message above a list moves the next click target both
// when it appears and when it expires. Dialogs keep their own live region.
export function boardFeedback(message: ReactNode) {
  const area = message && document.getElementById("board-results");
  return area ? createPortal(message, area) : message;
}

type Part = string | boolean | null | undefined;
type ControlEvent = SyntheticEvent<HTMLElement>;
type Press = {
  initial: Part[];
  changed: boolean;
  blocked: boolean;
  action?: () => void;
  cancelled?: boolean;
};

// The task version doesn't cover list renames. A new note or an unrelated
// step, on the other hand, needn't cancel an action on the same target.
export function taskTarget(task: Task, listName?: string) {
  return [
    task.id,
    task.title,
    task.list_id,
    listName,
    !!task.unassigned,
    task.deleted,
  ];
}

// A label forwards activation to its checkbox after pointer release.
function control(node: HTMLElement) {
  return node instanceof HTMLLabelElement ? (node.control ?? node) : node;
}

function changed(press: Press, intent: () => Part[]) {
  if (press.changed) return true;
  const { initial } = press;
  const now = intent();
  return initial.length !== now.length || initial.some((x, i) => x !== now[i]);
}

// An inert result list blurs even an unchanged row. Remember only focus
// lost to that read, never a user moving focus or leaving the window.
function suspendedSpace(
  element: HTMLElement,
  region: HTMLElement,
  signal: AbortSignal,
) {
  let suspended = false;
  const cancel = () => {
    suspended = false;
  };
  element.addEventListener(
    "blur",
    () => {
      suspended = region.inert;
    },
    { signal, once: true },
  );
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener("focusin", cancel, { signal });
  window.addEventListener("pointerdown", cancel, { signal, capture: true });
  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.repeat || e.key !== " ") cancel();
      else if (suspended) e.preventDefault();
    },
    { signal, capture: true },
  );
  return () => suspended;
}

// Compare the facts defining the decision across committed renders and again
// at activation. The host still checks the version at dispatch. Assistive
// technology can activate a control without a preceding press.
export function useActivation(
  onInterrupted?: () => void,
  region?: RefObject<HTMLElement | null>,
) {
  const t = useText();
  const [interrupted, setInterrupted] = useState(false);
  const held = useRef(new WeakMap<HTMLElement, Press>());
  const release = useRef<AbortController | null>(null);
  const waiting = useRef<AbortSignal | null>(null);
  useEffect(() => () => release.current?.abort(), []);
  function interrupt() {
    onInterrupted?.();
    setInterrupted(true);
  }
  useEffect(() => {
    if (!interrupted) return;
    const timeout = window.setTimeout(() => setInterrupted(false), 5000);
    return () => window.clearTimeout(timeout);
  }, [interrupted]);
  function guard(
    intent: () => Part[],
    activate?: () => void,
    unavailable?: () => boolean,
    captureAction?: "press",
  ) {
    const start = (
      event: KeyboardEvent<HTMLElement> | PointerEvent<HTMLElement>,
    ) => {
      const node = event.currentTarget;
      const element = control(node);
      // A temporary read can finish between press and release. Check
      // availability at the endpoints, but track changes to the underlying
      // decision throughout the gesture, including a change back.
      const press: Press = {
        initial: intent(),
        changed: false,
        blocked: !!unavailable?.(),
      };
      held.current.set(element, press);
      // Removing a choice prevents the browser from firing a click. Report
      // the cancellation at release even if focus has fallen back to body.
      release.current?.abort();
      const monitor = new AbortController();
      release.current = monitor;
      const key = "key" in event ? event.key : undefined;
      // Enter has already activated by the time a refresh starts. Only
      // pointer and Space gestures still depend on the original row.
      if (key !== "Enter" && region?.current?.contains(element))
        waiting.current = monitor.signal;
      // The calendar can follow today while an add button is held. Keep the
      // original form defaults only until a native activation. Other actions
      // (especially writes) must still use the latest validated version.
      if (captureAction === "press") {
        press.action = activate;
        const cancel = () => {
          press.cancelled = true;
        };
        const options = { signal: monitor.signal };
        window.addEventListener("blur", cancel, options);
        element.addEventListener("blur", cancel, options);
        window.addEventListener(
          "keydown",
          (e) => {
            if (e.key === "Escape") cancel();
          },
          options,
        );
      }
      const suspended =
        key === " " && event.isTrusted && region?.current?.contains(element)
          ? suspendedSpace(element, region.current, monitor.signal)
          : undefined;
      window.addEventListener(
        key ? "keyup" : "pointerup",
        (up) => {
          if (key && (!("key" in up) || key !== up.key)) return;
          monitor.abort();
          if (held.current.get(element) !== press) return;
          if (press.cancelled) {
            up.preventDefault();
            held.current.delete(element);
            return;
          }
          if (
            !element.isConnected ||
            element.matches(":disabled") ||
            element.closest("[inert]")
          ) {
            held.current.delete(element);
            interrupt();
          } else if (
            suspended?.() &&
            up.isTrusted &&
            !up.defaultPrevented &&
            document.hasFocus() &&
            document.activeElement === document.body
          ) {
            // The native Space click was cancelled by blur. Complete it on
            // the original control only, through the same intent check.
            up.preventDefault();
            element.focus({ preventScroll: true });
            if (document.activeElement === element) element.click();
            else held.current.delete(element);
          } else if (!up.composedPath().includes(node)) {
            held.current.delete(element);
            // An inserted row can move a held button away from a stationary
            // pointer. Report the invalidated decision even without a click.
            if (press.changed) interrupt();
          }
        },
        { capture: true, signal: monitor.signal },
      );
    };
    return {
      // Callback refs observe the current action only after React commits.
      // Recompute the intent for the held control, never for every list row.
      ref: (node: HTMLElement | null) => {
        if (!node) return;
        const press = held.current.get(control(node));
        if (press && changed(press, intent)) press.changed = true;
      },
      onPointerDown: start,
      onPointerCancel: (event: ControlEvent) => {
        release.current?.abort();
        held.current.delete(control(event.currentTarget));
      },
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== " " && event.key !== "Enter") return;
        // Enter can synthesize another click on each auto-repeat.
        if (event.repeat) event.preventDefault();
        else start(event);
      },
      onClick: (event: ControlEvent) => {
        const element = control(event.currentTarget);
        const press = held.current.get(element);
        held.current.delete(element);
        // Ignore a trailing pointer click after cancellation. Keyboard and
        // assistive activations can have a zero click count and no press.
        if (
          press?.cancelled ||
          (captureAction &&
            !press &&
            event.nativeEvent instanceof MouseEvent &&
            event.nativeEvent.detail > 0)
        ) {
          event.preventDefault();
          return;
        }
        const blocked = !!unavailable?.();
        if (press && (press.blocked !== blocked || changed(press, intent))) {
          // A native submit button would otherwise submit the new target.
          event.preventDefault();
          interrupt();
          return;
        }
        if (blocked) return;
        setInterrupted(false);
        (press?.action ?? activate)?.();
      },
    };
  }
  const interruption = interrupted && (
    <p role="status" className="meta">
      {t(
        "操作期间内容已更新，本次操作未执行。请核对后重试。",
        "The data changed during this action. Nothing was applied. Review and try again.",
      )}
    </p>
  );
  function checkbox(...args: Parameters<typeof guard>) {
    const { onClick, ...press } = guard(...args);
    return { ...press, onChange: onClick };
  }
  return {
    guard,
    checkbox,
    pressing: () => waiting.current?.aborted === false,
    interruption,
    interrupt,
    clearInterruption: () => setInterrupted(false),
  };
}
