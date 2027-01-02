import {
  createContext,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type RefObject,
  type Ref,
} from "react";
import { categoryCaption, categorySearchKey } from "./category-labels";
import { useActivation } from "./activation";
import { Check, ChevronDown, Plus, Search, X } from "lucide-react";
import {
  labelOf,
  trimName,
  useLanguage,
  useText,
  type Category,
} from "./model";

// A background render can land between native input and React's onChange.
// Seed on mount and only reconcile actual draft changes (e.g. after a retry).
// Rewriting an unchanged value would also lose partial date segments or IME input.
export function useDraftInput<
  T extends HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement =
    HTMLInputElement,
>(value: string) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const input = ref.current;
    if (input && input.value !== value) input.value = value;
  }, [value]);
  return { ref, defaultValue: value };
}

export const useDraftSelect = useDraftInput<HTMLSelectElement>;

// A native date editor can display a sample instant while its value is empty.
// Leave the live input (including its picker and partially entered segments)
// intact. Only cover the browser's example while the field is truly blank.
export function DateInput({
  emptyText,
  onInput,
  onKeyUp,
  onBlur,
  ...props
}: ComponentPropsWithoutRef<"input"> & {
  emptyText: string;
  ref: RefObject<HTMLInputElement | null>;
}) {
  const [partial, setPartial] = useState(false);
  const empty = !props.defaultValue && !partial;
  return (
    <span className="date-input">
      <input
        aria-description={empty ? emptyText : undefined}
        {...props}
        onInput={(e) => {
          setPartial(e.currentTarget.validity.badInput);
          onInput?.(e);
        }}
        onKeyUp={(e) => {
          setPartial(e.currentTarget.validity.badInput);
          onKeyUp?.(e);
        }}
        onBlur={(e) => {
          setPartial(e.currentTarget.validity.badInput);
          onBlur?.(e);
        }}
      />
      {empty && <span aria-hidden="true" data-empty={emptyText} />}
    </span>
  );
}

// A directory refresh can commit after a native selection but before
// React receives change. Check the option the browser actually selected,
// including another attempt while the draft already says "select again".
export function useCategorySelect(
  value: string,
  targets: ReadonlyMap<string, string>,
  invalid: string,
  change: (id: string) => void,
) {
  const input = useDraftSelect(value);
  const previous = useRef(targets);
  useLayoutEffect(() => {
    const select = input.ref.current;
    const selected = select?.value;
    if (
      selected &&
      selected !== value &&
      targets.has(selected) &&
      previous.current.get(selected) !== targets.get(selected)
    ) {
      if (value === invalid) select.value = invalid;
      else change(invalid);
    }
    previous.current = targets;
  }, [targets, value, invalid, change, input.ref]);
  return input;
}

export function useDraftCheckbox(checked: boolean) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const input = ref.current;
    if (input && input.checked !== checked) input.checked = checked;
  }, [checked]);
  return { ref, defaultChecked: checked };
}

type ChoiceProps = Omit<
  ComponentPropsWithoutRef<"input">,
  "type" | "checked" | "defaultChecked"
> & { checked: boolean };

export function DraftChoice({
  checked,
  ...props
}: ChoiceProps & { type: "checkbox" | "radio" }) {
  return <input {...props} {...useDraftCheckbox(checked)} />;
}

// A picker can already have a new native selection while React still
// displays the previous choice. Inspect only the affected single picker.
export function pendingSelection(root: HTMLElement | null) {
  const selected = root?.querySelector<HTMLInputElement>(
    'input[type="radio"]:checked',
  );
  return !!selected && !selected.defaultChecked;
}

// The two create inputs can be mounted independently. A search string in
// the same picker is never a category draft.
export function pendingCategoryName(form: HTMLFormElement | null) {
  return (
    !!form &&
    Array.from(
      form.querySelectorAll<HTMLInputElement>("input[data-category-name]"),
    ).some((input) => input.value !== "")
  );
}

// An immediate command can be interrupted, rejected or still awaiting a
// receipt. Display the last confirmed state until its owner updates it.
export function ActionCheckbox({
  checked,
  onChange,
  ref,
  ...props
}: ChoiceProps & { ref?: Ref<HTMLInputElement> }) {
  const draft = useDraftCheckbox(checked);
  useImperativeHandle(ref, () => draft.ref.current!, []);
  return (
    <input
      {...props}
      type="checkbox"
      {...draft}
      onChange={(event) => {
        onChange?.(event);
        event.currentTarget.checked = checked;
      }}
    />
  );
}

// The mounted detail editor also owns the decision to leave via Esc or X.
// An empty, loading or failed dialog can always be dismissed directly.
const ModalDismiss = createContext<RefObject<(() => void) | null> | null>(null);
export function useModalDismiss(request: () => void) {
  const handler = useContext(ModalDismiss);
  useLayoutEffect(() => {
    if (!handler) return;
    handler.current = request;
    return () => {
      handler.current = null;
    };
  }, [handler, request]);
}

export function Modal({
  title,
  className,
  close,
  children,
  fallback,
  restoreFocus = true,
}: {
  title: string;
  className?: string;
  close: () => void;
  children: ReactNode;
  fallback?: () => HTMLElement | null;
  restoreFocus?: boolean;
}) {
  const el = useRef<HTMLDialogElement>(null),
    titleId = useId(),
    dismiss = useRef<(() => void) | null>(null),
    fallbackRef = useRef(fallback);
  const requestClose = () => (dismiss.current ?? close)();
  fallbackRef.current = fallback;
  useEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    const dialog = el.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-initial-focus]")?.focus();
    return () => {
      dialog.close();
      if (!restoreFocus) return;
      requestAnimationFrame(() => {
        const focused = document.activeElement;
        if (
          focused !== document.body &&
          focused !== trigger &&
          focused &&
          !dialog.contains(focused)
        )
          return;
        (trigger?.isConnected ? trigger : fallbackRef.current?.())?.focus();
        if (!trigger?.isConnected || !fallbackRef.current) return;
        // A committed date edit may remove the opener on the next async projection.
        const observer = new MutationObserver(() => {
          if (trigger.isConnected) return;
          observer.disconnect();
          if (document.activeElement === document.body)
            fallbackRef.current?.()?.focus();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        window.setTimeout(() => observer.disconnect(), 2500);
      });
    };
  }, []);
  const t = useText();
  return (
    <dialog
      ref={el}
      className={className}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        requestClose();
      }}
    >
      <div className="dialog-title">
        <h2 id={titleId}>{title}</h2>
        <button
          type="button"
          className="icon"
          onClick={requestClose}
          aria-label={t("关闭", "Close")}
        >
          <X />
        </button>
      </div>
      <ModalDismiss.Provider value={dismiss}>{children}</ModalDismiss.Provider>
    </dialog>
  );
}

// A menu command can open a modal over a focused field, including a field
// in another dialog. Its focus and pointer events belong to that layer.
export function outsideControl(root: HTMLElement | null, event: Event) {
  const target = event.target;
  return (
    root &&
    target instanceof Element &&
    !root.contains(target) &&
    root.closest("dialog") === target.closest("dialog")
  );
}

type PickerProps = {
  labels?: ReadonlyMap<string, string>;
  label: string;
  items: (Category & { terms?: string; exactOnly?: boolean })[];
  preview?: { limit: number; label: string };
  onOpen?: () => void;
  searchHint?: string;
  selected: string[];
  multiple?: boolean;
  change: (ids: string[]) => void;
  create?: (name: string) => void;
  createDraft?: [string, (value: string) => void];
  createLabel?: string;
  clearLabel?: string;
  children?: ReactNode;
  empty?: string;
};
export function Picker({
  labels,
  label,
  items,
  preview,
  onOpen,
  searchHint,
  selected,
  multiple,
  change,
  create,
  createDraft,
  createLabel,
  clearLabel,
  children,
  empty,
}: PickerProps) {
  const t = useText(),
    lang = useLanguage(),
    id = useId(),
    root = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false),
    [search, setSearch] = useState(""),
    [showAll, setShowAll] = useState(false),
    [adding, setAdding] = useState(false),
    localName = useState("");
  const [name, setName] = createDraft ?? localName;
  const searchInput = useDraftInput(search);
  const nameInput = useDraftInput(name);
  const close = () => {
    setOpen(false);
    setAdding(false);
    setSearch("");
    setShowAll(false);
  };
  useEffect(() => {
    if (!open) return;
    searchInput.ref.current?.focus();
    const outside = (e: Event) => {
      // Pressing a label's text inside a modal can first focus the dialog
      // itself. Keep the option mounted until its native forwarded click.
      // An outside press is still handled by pointerdown, and Tab moves
      // focus to the actual destination control.
      if (e.type === "focusin" && e.target === root.current?.closest("dialog"))
        return;
      if (outsideControl(root.current, e)) close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  useEffect(() => {
    if (adding) nameInput.ref.current?.focus();
  }, [adding]);
  const display = (item: Category) =>
    labels?.get(item.id) ?? labelOf(item, lang);
  const selectedIds = new Set(selected);
  const names = items
    .filter((x) => selectedIds.has(x.id))
    .map((x) => display(x));
  const missing = selectedIds.size - names.length;
  // A counted filter already distinguishes a single value from several.
  // The task and grant editors also need to distinguish their empty state.
  if (labels && (!clearLabel || selectedIds.size > 1))
    names.forEach((name, i) => {
      names[i] = categoryCaption(
        name,
        !!multiple,
        clearLabel ? undefined : empty,
      );
    });
  if (clearLabel && missing > 0)
    names.unshift(t(`${missing} 项已失效`, `${missing} unavailable`));
  const count =
    clearLabel && selectedIds.size
      ? (missing > 0 ? t("需核对 · ", "Review · ") : "") +
        t(`已选 ${selectedIds.size} 项 · `, `${selectedIds.size} selected · `)
      : "";
  const description = names.length
    ? count + names.join(", ")
    : (clearLabel ?? "");
  const needle = labels
    ? categorySearchKey(search)
    : search.trim().toLocaleLowerCase();
  const matches = open
    ? items.filter((x) => {
        if (x.exactOnly) return x.id.toLowerCase() === needle;
        if (x.terms) return x.terms.includes(needle);
        const name = labels
          ? categorySearchKey(display(x))
          : display(x).toLocaleLowerCase();
        return (
          name.includes(needle) || name.replaceAll("_", " ").includes(needle)
        );
      })
    : [];
  const limited =
    preview && !needle && !showAll && matches.length > preview.limit;
  const matching = limited ? matches.slice(0, preview.limit) : matches;
  const { guard, interruption } = useActivation();
  // Keep the same native radio group through a refresh: replacing even
  // another checked radio can reset the choice between input and change.
  const optionPress = (item: Category) => {
    const { onClick, ...press } = guard(() => [
      item.id,
      item.name,
      display(item),
      item.qualifiers?.[lang]?.group_id,
      selectedIds.has(item.id),
    ]);
    return { ...press, onClickCapture: onClick };
  };
  const chooseSingle = (value: string) => {
    change([value]);
    close();
    trigger.current?.focus();
  };
  const add = () => {
    const value = trimName(name);
    if (!value) return;
    create?.(value);
    setName("");
    setAdding(false);
    trigger.current?.focus();
    close();
  };
  return (
    <div
      className="picker"
      ref={root}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        if (e.key === "Escape" && open) {
          e.preventDefault();
          e.stopPropagation();
          close();
          trigger.current?.focus();
        }
      }}
    >
      <button
        type="button"
        ref={trigger}
        className="pick-trigger"
        aria-label={label}
        aria-description={description}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          if (open) return close();
          onOpen?.();
          setOpen(true);
        }}
      >
        <span title={description}>
          {names.length
            ? count +
              names.slice(0, 2).join(", ") +
              (names.length > 2 ? " +" + (names.length - 2) : "")
            : empty || label}
        </span>
        <ChevronDown size={15} />
      </button>
      {open && (
        <div className="popover" id={id} role="group" aria-label={label}>
          <div className="search-box">
            <Search size={15} />
            <input
              {...searchInput}
              aria-label={t("搜索选项", "Search options")}
              placeholder={searchHint ?? t("搜索…", "Search…")}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }}
            />
          </div>
          {clearLabel && (
            <button
              type="button"
              className="pick-option"
              onClick={() => change([])}
            >
              {clearLabel}
              {!selected.length && <Check size={14} />}
            </button>
          )}
          {interruption}
          <div className="pick-options">
            {needle && !matching.length && (
              <p className="meta" role="status">
                {t("没有匹配的选项", "No matching options")}
              </p>
            )}
            {matching.map((x) => (
              <label className="pick-option" key={x.id} {...optionPress(x)}>
                <DraftChoice
                  type={multiple ? "checkbox" : "radio"}
                  name={id}
                  checked={selectedIds.has(x.id)}
                  onClick={(event) => {
                    if (event.defaultPrevented) return;
                    // Clicking the already-checked default is an explicit
                    // choice too. Browsers emit no change event for it.
                    if (!multiple && selectedIds.has(x.id)) chooseSingle(x.id);
                  }}
                  onChange={(event) => {
                    if (event.nativeEvent.defaultPrevented) {
                      // A cancelled native click rolls back after dispatch.
                      // Keep the input's change tracker in sync for retry.
                      event.currentTarget.checked = selectedIds.has(x.id);
                      return;
                    }
                    if (!multiple) chooseSingle(x.id);
                    else
                      change(
                        selectedIds.has(x.id)
                          ? selected.filter((v) => v !== x.id)
                          : [...selected, x.id],
                      );
                  }}
                />
                {display(x)}
              </label>
            ))}
          </div>
          {limited && (
            <button
              type="button"
              className="link"
              onClick={() => {
                setShowAll(true);
                searchInput.ref.current?.focus();
              }}
            >
              {preview.label}
            </button>
          )}
          {children}
          {create &&
            (adding ? (
              <div className="inline">
                <input
                  {...nameInput}
                  data-category-name=""
                  aria-label={createLabel}
                  placeholder={createLabel}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      e.stopPropagation();
                      if (
                        !e.nativeEvent.isComposing &&
                        e.nativeEvent.keyCode !== 229
                      )
                        add();
                    }
                  }}
                />
                <button
                  type="button"
                  className="icon"
                  aria-label={t("确认名称", "Confirm name")}
                  onClick={add}
                >
                  <Check size={16} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="link"
                onClick={() => setAdding(true)}
              >
                <Plus size={15} />
                {createLabel}
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
