import { scopeOwner } from "./filter-scope";
import "./editor.css";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { ChevronDown, Plus, Star } from "lucide-react";
import {
  editorTagLabels,
  listEvidence,
  editorListLabels,
  useCategoryLabels,
} from "./category-labels";
import { useTagDecisions } from "./tag-decisions";
import { displayValue, historyLabels, scheduleLabel } from "./task-history";
import {
  recoverDraft,
  refusalText,
  sameCreation,
  saveFailure,
  type ClosedDraft,
  type RecoveredSave,
  type SaveInbox,
} from "./save-feedback";
import { useActivation } from "./activation";
import { zoneLabel } from "./zone-picker";
import {
  DateInput,
  outsideControl,
  pendingCategoryName,
  pendingSelection,
  Picker,
  useModalDismiss,
  useDraftInput,
  useDraftCheckbox,
  useDraftSelect,
} from "./controls";
import {
  available,
  trimName,
  useClock,
  useLanguage,
  useDate,
  useText,
  type Category,
  type Due,
  type EditorTimes,
  type Task,
} from "./model";
import { enterTime, timeField, useEditorTime } from "./editor-clock";
import { TaskExtras, useExtraDrafts } from "./extras";
import {
  saveTask,
  type SaveInput,
  type SaveBody,
  type Detail,
  type Fields,
} from "./task-command";
import {
  changedInputs,
  confirm,
  effectiveTags,
  finishSave,
  initialReview,
  observe,
  ordinaryVersion,
  propose,
  receiptSource,
  retryOverlaps,
  sameQualifiers,
  type EditorSnapshot,
  type Intent,
  type Refresh,
} from "./detail-session";

type ExtraInputs = Pick<
  ReturnType<typeof useExtraDrafts>,
  "step" | "draft" | "through"
>;
type Attempt = {
  input: SaveInput;
  times: EditorTimes;
  intent: Intent;
  extras: ExtraInputs;
};

// Independent edits need explicit replay too. Compare the actual pending
// values, excluding drafts already saved or discarded by their own action.
function changedStepOrRule(before: ExtraInputs, now: ExtraInputs) {
  if (now.step !== before.step && trimName(now.step)) return true;
  if (!now.draft || now.draft === before.draft) return false;
  const { basis, rule } = now.draft;
  const previous = before.draft;
  return (
    basis !== previous?.basis ||
    rule.frequency !== previous.rule.frequency ||
    rule.interval !== previous.rule.interval ||
    rule.start !== previous.rule.start ||
    rule.until !== previous.rule.until ||
    rule.timezone !== previous.rule.timezone
  );
}

function partialDates(form: HTMLFormElement | null) {
  // A clock change disables time inputs. They stop matching :invalid,
  // but their native editors still hold unfinished date segments.
  return Array.from(
    form?.querySelectorAll<HTMLInputElement>("input[data-time-field]") ?? [],
  ).filter((input) => input.validity.badInput);
}

type Props = {
  inbox?: SaveInbox;
  recovery?: RecoveredSave;
  snapshot: EditorSnapshot;
  task?: Detail;
  readFailed?: boolean;
  missingAttachments?: string[];
  checkOnly?: boolean;
  quick?: boolean;
  quickView?: string;
  checkQuick?: RefObject<(() => void) | null>;
  detached?: boolean;
  onDraft?: (active: boolean) => void;
  defaultList?: string;
  planned?: string;
  due?: string;
  close: (recheck?: boolean) => void;
  saved: (
    version: string,
    ordinary?: boolean,
    created?: Pick<Task, "id" | "list_id" | "title">,
    resumeQuick?: () => boolean,
  ) => void;
  refresh: Refresh;
};
export function Editor({
  inbox,
  recovery,
  snapshot,
  task,
  readFailed = false,
  missingAttachments,
  quick,
  quickView,
  checkQuick,
  checkOnly,
  detached = false,
  onDraft,
  defaultList,
  planned,
  due,
  close: dismiss,
  saved,
  refresh,
}: Props) {
  const t = useText(),
    lang = useLanguage(),
    formatDate = useDate();
  const [original, setOriginal] = useState(task);
  const [restored] = useState(() =>
    recovery
      ? recoverDraft(recovery.draft, task, snapshot.catalog.deleted)
      : undefined,
  );
  const initial = restored?.intent;
  const [reviewDraft, setReviewDraft] = useState(!!restored?.review);
  // A loading or failed read must leave the recovery action available.
  // Only this mounted editor takes over the failed attempt's draft.
  useLayoutEffect(() => {
    if (recovery) inbox?.dismiss(recovery);
  }, [inbox, recovery]);
  const drafts = useExtraDrafts(snapshot.workspace_id, original?.id);
  const { pending: pendingExtra, setPending: setPendingExtra } = drafts;
  const [savedInPlace, setSavedInPlace] = useState(false),
    [confirmClose, setConfirmClose] = useState(false);
  const hasStep = !!trimName(drafts.step);
  const unsavedRuleOrStep = drafts.draft
    ? hasStep
      ? t("重复规则和步骤尚未保存", "The recurrence rule and step are unsaved")
      : t("重复规则尚未保存", "The recurrence rule is unsaved")
    : hasStep
      ? t("步骤尚未保存", "The step is unsaved")
      : "";
  const [title, setTitle] = useState(initial?.title ?? original?.title ?? ""),
    [notes, setNotes] = useState(initial?.notes ?? original?.notes ?? "");
  const pageList = defaultList ?? "inbox";
  const { day, zone, system, switching, failure } = useClock();
  const defaults = useMemo(
    () => ({
      list: pageList,
      view: quickView,
      important: quickView === "important",
      plan: quickView === "today" && !switching && !failure ? day : "",
    }),
    [pageList, quickView, day, switching, failure],
  );
  const [chosenList, setChosenList] = useState(
      initial?.list_id ?? original?.list_id,
    ),
    [quickDefaults, setQuickDefaults] = useState(defaults),
    [chosenTags, setTags] = useState(
      initial?.tag_ids ?? original?.tag_ids ?? [],
    );
  const [newLists, setNewLists] = useState<Category[]>(
      restored?.newLists ?? [],
    ),
    [newTags, setNewTags] = useState<Category[]>(restored?.newTags ?? []);
  // Candidate names live with this editor, even when quick add unmounts
  // its pickers. Only confirmed choices can pin the list or enter a save.
  const listName = useState(initial?.categoryNames[0] ?? ""),
    tagName = useState(initial?.categoryNames[1] ?? "");
  const pendingNames = !!(listName[0] || tagName[0]);
  // A normal task save does not consume any of these independent inputs.
  // Empty string means a partially filled native date. Null is an explicit
  // clear. Undefined is the untouched default or an already used date.
  const hasLimit = typeof drafts.through === "string";
  const pendingNameHint = !pendingNames
    ? ""
    : listName[0] && tagName[0]
      ? t("清单名和标签名尚未确认。", "List and tag names are unconfirmed.")
      : listName[0]
        ? t("清单名尚未确认。", "The list name is unconfirmed.")
        : t("标签名尚未确认。", "The tag name is unconfirmed.");
  const separate =
    !!original && (hasStep || !!drafts.draft || hasLimit || pendingNames);
  const guidance = separate
    ? [
        unsavedRuleOrStep &&
          unsavedRuleOrStep +
            t("，请在下方单独保存。", ". Save separately below."),
        hasLimit &&
          t(
            "请核对生成截止日，再单独生成实例。",
            "Check the end date and generate occurrences separately.",
          ),
        pendingNameHint &&
          pendingNameHint +
            t(
              "请回到选择器按回车确认或清空名称。",
              " Return to the picker to confirm with Enter or clear the name.",
            ),
      ]
        .filter(Boolean)
        .join(t("", " "))
    : "";
  // A task opened from an old row can already know about a rename or
  // deletion that hasn't reached the sidebar. Show the same evidence we use.
  const labels = useCategoryLabels();
  const directory = useMemo(() => {
    const options = available(snapshot.lists);
    const current = task?.active_list;
    let changed = false;
    if (current !== undefined) {
      const index = options.findIndex((l) => l.id === task?.list_id);
      if (current === null) {
        if (index >= 0) {
          options.splice(index, 1);
          changed = true;
        }
      } else if (
        options[index]?.version !== current.version ||
        !sameQualifiers(options[index], current)
      ) {
        const item = {
          ...options[index],
          ...current,
          qualifiers: current.qualifiers,
          deleted: false,
        };
        if (index < 0) options.push(item);
        else options[index] = item;
        changed = true;
      }
    }
    const choices = newLists.length ? [...options, ...newLists] : options;
    return {
      detailAhead: changed,
      lists: options,
      listChoices: choices,
      listLabels:
        changed || newLists.length
          ? editorListLabels(choices, lang, current?.id)
          : labels.lists,
    };
  }, [
    snapshot.lists,
    task?.list_id,
    task?.active_list,
    labels,
    lang,
    newLists,
  ]);
  const { lists, listChoices, listLabels } = directory;
  const { catalog } = snapshot;
  const tagChoices = useMemo(
    () =>
      newTags.length ? [...catalog.available, ...newTags] : catalog.available,
    [catalog, newTags],
  );
  const tagLabels = useMemo(
    () =>
      newTags.length ? editorTagLabels(tagChoices, labels.tags) : labels.tags,
    [newTags, tagChoices, labels.tags],
  );
  const savedTags = useMemo(
    () => effectiveTags(original?.tag_ids ?? [], catalog.deleted),
    [original?.tag_ids, catalog],
  );
  const tags = useMemo(
    () => effectiveTags(chosenTags, catalog.deleted),
    [chosenTags, catalog],
  );
  const deletedCount = chosenTags.length - tags.length;
  const tagDecision = useTagDecisions(
    savedTags,
    tags,
    newTags,
    labels.tagEvidence,
    restored?.input.expected_tags,
  );
  const [checkSource, setCheckSource] = useState(false);
  // Explicit false and "" override a prefilled star or date. Keep defaults
  // outside the draft so that simply opening Quick Add never pins a view.
  const [chosenImportant, setImportant] = useState(
    quick
      ? undefined
      : (initial?.priority ?? original?.priority === "important"),
  );
  const [chosenPlan, setPlan] = useState(
    quick
      ? undefined
      : (initial?.planned_date ?? original?.planned_date ?? planned ?? ""),
  );
  const originalDue = original?.due ?? null,
    timedDue = originalDue && "at" in originalDue ? originalDue : null;
  const [dueMode, setDueMode] = useState(
    initial?.due?.[0] ?? (timedDue ? "time" : "date"),
  );
  const [dueDate, setDueDate] = useState(
    initial?.due?.[1] ??
      (originalDue && "date" in originalDue ? originalDue.date : (due ?? "")),
  );
  const initialTimes = original?.editor_times;
  const [dueField, setDueField] = useState(
      () => restored?.dueField ?? timeField(original, "due"),
    ),
    [alarmField, setAlarmField] = useState(
      () => restored?.alarmField ?? timeField(original, "reminder"),
    );
  const dueTime = dueField.local,
    reminder = alarmField.local;
  // Empty fields follow the other displayed time, or the selected zone.
  const dueZone = dueField.zone ?? alarmField.zone ?? zone;
  const alarmZone = alarmField.zone ?? dueField.zone ?? zone;
  const deadline = useEditorTime(dueField, dueZone, dueMode === "time");
  const alarm = useEditorTime(alarmField, alarmZone);
  const resolving = switching || deadline.pending || alarm.pending;
  const timeError = (time: ReturnType<typeof useEditorTime>, id: string) =>
    time.error && (
      <div id={id} className="error line" role="alert">
        <span>{time.error}</span>
        {time.retry && (
          <button
            type="button"
            onClick={time.retry}
            disabled={detached || switching}
          >
            {t("重试", "Retry")}
          </button>
        )}
      </div>
    );
  const dueId = quick ? "quick-due" : "detail-due";
  const alarmId = quick ? "quick-reminder" : "detail-reminder";
  function editClock(field: "due" | "reminder", value: string) {
    if (field === "due") {
      setDueField(enterTime(dueField, value, dueZone));
      if (!value) setDueDate("");
    } else setAlarmField(enterTime(alarmField, value, alarmZone));
  }
  function clockEvents(field: "due" | "reminder") {
    const dateOnly = field === "due" && dueMode === "date";
    const [clock, setClock, timezone] =
      field === "due"
        ? [dueField, setDueField, dueZone]
        : [alarmField, setAlarmField, alarmZone];
    function read({ currentTarget: input }: SyntheticEvent<HTMLInputElement>) {
      // A partial segment and a deliberate clear both serialize to "".
      // Keep the draft zone and any time hidden behind a date until clear.
      if (input.validity.badInput) {
        if (dateOnly) {
          if (dueDate) setDueDate("");
        } else if (clock.local || !clock.zone) {
          setClock({ ...clock, local: "", zone: timezone });
        }
        return;
      }
      const value = input.value;
      const releaseZone = !value && !!clock.zone;
      if (value === (dateOnly ? dueDate : clock.local) && !releaseZone) return;
      if (dateOnly && value) setDueDate(value);
      else editClock(field, value);
    }
    // Editing the first or last segment need not fire a change event.
    return { onChange: read, onKeyUp: read, onBlur: read };
  }
  const [expanded, setExpanded] = useState(!quick),
    [advanced, setAdvanced] = useState(!quick),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(() =>
      recovery ? refusalText(recovery.reason, !recovery.draft.input.id, t) : "",
    );
  const flight = useRef<ClosedDraft | undefined>(undefined);
  const [duplicate, setDuplicate] = useState<{
    prior: SaveInput;
    proposed: SaveInput;
  }>();
  const addingAnother = useRef(false);
  const inputLocked = busy || pendingExtra === "close";
  // A dismissal can race a write that changes list membership. Until the
  // receipt arrives, only a fresh read can vouch for the old entry.
  function close() {
    if (!detached && flight.current) inbox?.park(flight.current, "pending");
    else if (!detached && retry) inbox?.abandon(retry.input);
    dismiss(
      busy ||
        pendingExtra === "close" ||
        !!retry ||
        !!drafts.uncertain ||
        savedInPlace,
    );
  }
  function requestClose(cancel = false) {
    if (
      retry &&
      !quick &&
      inbox &&
      !detached &&
      !pendingExtra &&
      !separate &&
      !partialDates(form.current).length &&
      (!original || !changedInputs(retry.intent, intent()).size)
    ) {
      if (busy) return close();
      inbox.park(handoff(retry), "unknown");
      return dismiss(true);
    }
    if (
      quick ||
      !needsDecision ||
      (cancel && !separate && !pendingNames && !retry)
    )
      return close();
    if (!busy && !pendingExtra) setConfirmClose(true);
  }
  useModalDismiss(requestClose);
  const lastField = useRef<HTMLElement | null>(null);
  const lock = useRef(false),
    composing = useRef<EventTarget | null>(null),
    listField = useRef<HTMLDivElement>(null),
    form = useRef<HTMLFormElement>(null);
  // Removing a composing field (e.g. a picker) can skip compositionend
  // and even blur. A detached input must never block the next field.
  const isComposing = () =>
    composing.current !== null && composing.current === document.activeElement;
  const [retry, setRetry] = useState<Attempt>();
  const [retryConflict, setRetryConflict] = useState(false);
  const [review, setReview] = useState(initialReview);
  const expectedVersion = useMemo(
    () =>
      original && task
        ? ordinaryVersion(original, task, catalog.deleted)
        : original?.version,
    [original, task, catalog],
  );
  const [incomplete, setIncomplete] = useState(false);
  // A blank quick form follows navigation. Once it has task data, keep the
  // list where editing began unless the user explicitly chooses another.
  const hasDraftFields = Boolean(
    incomplete ||
    trimName(title) ||
    notes ||
    tags.length ||
    chosenImportant !== undefined ||
    chosenPlan !== undefined ||
    dueDate ||
    dueTime ||
    reminder,
  );
  const readIncomplete = useCallback(() => {
    if (detached) return;
    setIncomplete(partialDates(form.current).length > 0);
  }, [detached]);
  function readDateInput(e: SyntheticEvent) {
    if (duplicate && e.type === "input") setDuplicate(undefined);
    if (e.target instanceof HTMLInputElement && e.target.dataset.timeField)
      readIncomplete();
  }
  const collapse = useCallback(() => {
    // Native date editors keep unfinished segments only in the live element.
    readIncomplete();
    setExpanded(false);
  }, [readIncomplete]);
  useEffect(() => {
    if (!quick) return;
    const out = (e: MouseEvent) => {
      // Keep the pressed target in place until its native click has reached
      // its owner. A picker option may already be detached by that handler.
      if (
        form.current &&
        !e.composedPath().includes(form.current) &&
        // Completion, star and selection are often consecutive clicks.
        // Waiting for click only protects the first of those gestures.
        !e
          .composedPath()
          .some(
            (el) => el instanceof Element && el.hasAttribute("data-keep-entry"),
          ) &&
        outsideControl(form.current, e)
      )
        collapse();
    };
    document.addEventListener("click", out);
    return () => document.removeEventListener("click", out);
  }, [quick, collapse]);
  const dirty =
    hasDraftFields ||
    !!chosenList ||
    !!newTags.length ||
    pendingNames ||
    !!retry;
  useLayoutEffect(() => {
    onDraft?.(dirty);
  }, [dirty, onDraft]);
  const origin = quick ? quickDefaults : defaults;
  const effectiveList = chosenList ?? origin.list;
  const important = chosenImportant ?? origin.important;
  const plan = chosenPlan ?? origin.plan;
  const skippedToday =
    origin.view === "today" && !origin.plan && !plan && !incomplete;
  // Keep the review within this keyed editor. Reconcile before children
  // render so a refreshed row never exposes a stale enabled control.
  const seen = task
    ? observe(review, task, effectiveList !== task.list_id || separate, lang)
    : review;
  // A visible rename is the only automatic change of an accepted target.
  // Before accepting it, let the mounted controls check for edits that
  // haven't reached React yet. This finishes in layout, before the next event.
  const checkRename =
    task && review.accepted && seen.accepted !== review.accepted
      ? (editing: boolean) =>
          setReview(
            editing ||
              pendingSelection(listField.current) ||
              pendingCategoryName(form.current)
              ? observe(review, task, true, lang)
              : seen,
          )
      : undefined;
  if (seen !== review && !checkRename) setReview(seen);
  const hasUnsavedChanges =
    incomplete ||
    title !== (original?.title ?? "") ||
    notes !== (original?.notes ?? "") ||
    effectiveList !== (original?.list_id ?? pageList) ||
    important !== (original?.priority === "important") ||
    plan !== (original?.planned_date ?? planned ?? "") ||
    (!!(originalDue || due || dueDate || dueTime) &&
      dueMode !== (timedDue ? "time" : "date")) ||
    (dueMode === "time"
      ? (!!dueDate && !dueTime) ||
        dueTime !== (initialTimes?.due?.local ?? "") ||
        (!!dueTime && dueZone !== initialTimes?.due?.zone)
      : dueDate !==
        (originalDue && "date" in originalDue
          ? originalDue.date
          : (due ?? ""))) ||
    reminder !== (initialTimes?.reminder?.local ?? "") ||
    (!!reminder && alarmZone !== initialTimes?.reminder?.zone) ||
    tags.length !== savedTags.length ||
    tagDecision.delta.remove_tags.length > 0;
  // During a normal save the submitted fields are locked and already
  // handed off. Separate drafts and edits made before a retry still belong
  // to the user, including an unfinished native date in an otherwise empty form.
  const needsDecision =
    separate || !!retry || (!busy && (hasUnsavedChanges || pendingNames));
  // An unchanged intent must replay the original request, even if a later
  // observation changed the version we'd use for a new submission.
  const intent = (): Intent => ({
    title,
    notes,
    categoryNames: [listName[0], tagName[0]],
    priority: important,
    list_id: effectiveList,
    // An external deletion is not a user edit to the original request.
    tag_ids: chosenTags,
    planned_date: plan,
    due: [dueMode, dueDate, dueTime, dueTime && dueZone],
    reminder: [reminder, reminder && alarmZone],
  });
  function handoff(attempt: Attempt): ClosedDraft {
    return {
      input: attempt.input,
      intent: attempt.intent,
      original,
      newLists,
      newTags,
      dueField,
      alarmField,
      destination: listLabels.get(attempt.intent.list_id),
      tags: attempt.intent.tag_ids.map((id) => tagLabels.get(id) ?? id),
    };
  }
  const { guard, interruption } = useActivation();
  function submit(e: FormEvent) {
    e.preventDefault();
    if (
      detached ||
      isComposing() ||
      lock.current ||
      resolving ||
      pendingExtra ||
      drafts.uncertain ||
      reviewDraft ||
      retryConflict
    )
      return;
    if (retry) return replay(false);
    if (tagDecision.stale.size || checkSource) {
      setExpanded(true);
      return;
    }
    if (deadline.error || alarm.error) {
      setExpanded(true);
      if (alarm.error) setAdvanced(true);
      return;
    }
    if (dueMode === "time" && !dueTime && dueDate) {
      setExpanded(true);
      setError(
        t(
          "请填写具体截止时刻，或切回日期。",
          "Enter a due time or switch back to Date.",
        ),
      );
      return;
    }
    // An imported title may have boundaries the WebView would trim.
    // Editing another field must not generate an implicit title change.
    const submittedTitle = title === original?.title ? title : trimName(title);
    if (!submittedTitle) {
      setError(t("请填写任务标题", "Enter a task title"));
      setExpanded(true);
      return;
    }
    const newList = newLists.find((x) => x.id === effectiveList);
    const selected = new Set(tags);
    const freshTags = newTags.filter((x) => selected.has(x.id));
    const nextDue: Due | null =
      dueMode === "time"
        ? (deadline.intent ?? null)
        : dueDate
          ? { date: dueDate }
          : null;
    const changes: Fields = {
      title: submittedTitle,
      notes,
      priority: important ? "important" : "normal",
      planned_date: plan || null,
      due: nextDue,
      reminder: alarm.intent ?? null,
      list_id: newList ? undefined : effectiveList,
    };
    const fields: Fields = Object.fromEntries(
      Object.entries(changes).filter(
        ([key, value]) =>
          value !== undefined &&
          (!original ||
            JSON.stringify(value) !==
              JSON.stringify(original[key as keyof Task])),
      ),
    );
    Object.assign(fields, tagDecision.delta);
    const body: SaveBody = {
      ...(original
        ? {
            id: original.id,
            expected_version: expectedVersion ?? original.version,
            task: fields,
          }
        : { task: { ...fields, title: submittedTitle } }),
      ...(newList ? { new_list: { name: newList.name } } : {}),
      new_tags: freshTags.map((x) => ({ name: x.name })),
    };
    const targets: [string, Pick<Category, "name" | "qualifiers"> | null][] =
      [];
    if (task && task.active_list !== undefined) {
      targets.push([task.list_id, task.active_list]);
    } else if (task) {
      // A successful creation can precede both directory reads. Only the
      // accepted receipt for this exact task and list can supply the name.
      // The host must still reject a rename or newly ambiguous source.
      const source = receiptSource(seen, task, snapshot, lang);
      if (!source) {
        setCheckSource(true);
        refresh("verify");
        return;
      }
      targets.push([task.list_id, source]);
    }
    if (!newList && task?.list_id !== effectiveList) {
      const selectedList = lists.find((l) => l.id === effectiveList);
      if (!selectedList) {
        setExpanded(true);
        listField.current
          ?.querySelector<HTMLButtonElement>(".pick-trigger")
          ?.focus();
        setError(
          t(
            "此清单已不可用，请重新选择清单。",
            "This list is unavailable. Choose another list.",
          ),
        );
        return;
      }
      targets.push([effectiveList, selectedList]);
    }
    const input = {
      ...body,
      ...listEvidence(lang, targets),
      ...tagDecision.evidence,
      idempotency_key: crypto.randomUUID(),
      ...scopeOwner(snapshot),
    };
    const prior = inbox?.duplicate(input);
    if (
      addingAnother.current &&
      (!duplicate ||
        duplicate.prior !== prior ||
        !sameCreation(input, duplicate.proposed))
    ) {
      setDuplicate(undefined);
      setError(
        t(
          "上次新增或当前输入已变化，请先核对。",
          "The previous save or this draft changed. Review before continuing.",
        ),
      );
      return;
    }
    if (prior && !addingAnother.current) {
      setExpanded(true);
      setDuplicate({ prior, proposed: input });
      setError("");
      return;
    }
    setDuplicate(undefined);
    if (task)
      setReview(
        propose(
          seen,
          task,
          input,
          lists,
          lang,
          !newList || listLabels.get(newList.id) === newList.name,
        ),
      );
    void send({
      input,
      intent: intent(),
      extras: {
        step: drafts.step,
        draft: drafts.draft,
        through: drafts.through,
      },
      times: {
        timezone: zone,
        due: nextDue && "at" in nextDue ? deadline.clock : undefined,
        reminder: alarm.intent ? alarm.clock : undefined,
      },
    });
  }
  function replay(explicit: boolean) {
    if (!retry || isComposing()) return;
    const keep = changedInputs(retry.intent, intent());
    // A partially entered native date and a genuinely empty input both
    // serialize to "". Keep the control mounted while replaying the receipt.
    for (const field of partialDates(form.current))
      keep.add(field.dataset.timeField as keyof Intent);
    // The generation date lives outside the task form. Its blank native
    // value can also contain a partial date, including before the first save.
    const changedThrough =
      drafts.through !== undefined && drafts.through !== retry.extras.through;
    if (
      !explicit &&
      (keep.size || changedThrough || changedStepOrRule(retry.extras, drafts))
    ) {
      setError(
        t(
          "输入已改变。请先重试上次保存，再单独保存新修改。",
          "Your draft changed. Retry the previous save before saving new changes.",
        ),
      );
      return;
    }
    // Clearing a name changes retry intent, but leaves nothing to preserve.
    if (!pendingNames) keep.delete("categoryNames");
    void send(retry, keep);
  }
  async function send(attempt: Attempt, keep = new Set<keyof Intent>()) {
    if (detached || lock.current || pendingExtra || drafts.uncertain) return;
    lock.current = true;
    inbox?.begin(attempt.input);
    if (inbox) flight.current = handoff(attempt);
    setBusy(true);
    setSavedInPlace(false);
    setError("");
    setConfirmClose(false);
    // The title is disabled while the first request is outstanding. A later
    // focus, gesture or blur takes precedence over continuing keyboard entry.
    const continuation =
      quick && document.activeElement === titleInput.ref.current
        ? new AbortController()
        : null;
    if (continuation) {
      const cancel = (event: Event) => {
        if (
          event instanceof KeyboardEvent &&
          event.repeat &&
          event.key === "Enter"
        )
          return;
        continuation.abort();
      };
      for (const event of ["focusin", "pointerdown", "keydown", "wheel"])
        document.addEventListener(event, cancel, {
          signal: continuation.signal,
          capture: true,
        });
      window.addEventListener("blur", cancel, { signal: continuation.signal });
    }
    try {
      const receipt = await saveTask(attempt.input);
      inbox?.finish(attempt.input, {
        state: "saved",
        title: receipt.task.title,
      });
      setRetry(undefined);
      if (!original || (!separate && !keep.size)) {
        const resume =
          continuation && !continuation.signal.aborted
            ? () =>
                document.hasFocus() && document.activeElement === document.body
            : undefined;
        saved(
          receipt.task.version,
          true,
          quick ? receipt.task : undefined,
          resume,
        );
        return;
      }
      const observation = refresh({ ...receipt, times: attempt.times });
      if (!observation) return; // This editor was replaced or closed.
      const { task: next, deletedTags } = observation;
      setReview((previous) => finishSave(previous, receipt, next, lang));
      const newer = next.version !== receipt.task.version;
      // The post-retry form starts with the latest observation. Only carry
      // inputs actually changed after the first attempt, never the stale
      // values the user had already submitted.
      setOriginal(next);
      if (!keep.has("title")) setTitle(next.title);
      if (!keep.has("notes")) setNotes(next.notes);
      if (!keep.has("priority")) setImportant(next.priority === "important");
      if (!keep.has("planned_date")) setPlan(next.planned_date ?? "");
      if (!keep.has("list_id")) {
        setChosenList(next.list_id);
        setNewLists([]);
      }
      if (!keep.has("tag_ids")) {
        tagDecision.reset();
        setTags(next.tag_ids);
        setNewTags([]);
      }
      if (!keep.has("due")) {
        setDueMode(next.editor_times.due ? "time" : "date");
        setDueDate(next.due && "date" in next.due ? next.due.date : "");
        setDueField(timeField(next, "due"));
      }
      if (!keep.has("reminder")) setAlarmField(timeField(next, "reminder"));
      if (keep.size) {
        if (retryOverlaps(keep, receipt.task, next, deletedTags)) {
          setRetryConflict(true);
          setError(
            t(
              "上次保存已确认，但任务目标或同一字段也有更新。请复制要保留的输入，再重新打开任务核对。",
              "Previous save confirmed. The target or an edited field also changed. Copy any edits you need, then reopen the task to review it.",
            ),
          );
        } else {
          setError(
            t(
              "上次保存已确认。当前输入尚未保存。",
              "The previous save succeeded. Your new edits are still unsaved.",
            ),
          );
        }
        return;
      }
      if (newer)
        setError(
          t(
            "保存已确认。任务随后又有修改，已显示最新内容。",
            "Save confirmed. Showing newer changes to this task.",
          ),
        );
      else setSavedInPlace(true);
    } catch (err) {
      setExpanded(true);
      const failure = saveFailure(flight.current ?? handoff(attempt), err);
      refresh();
      if (inbox?.finish(attempt.input, failure)) return;
      if (failure.state === "refused") {
        setRetry(undefined);
        setReview((r) => ({ ...r, proposal: undefined }));
        setError(refusalText(failure.reason, !attempt.input.id, t));
      } else {
        setRetry(attempt);
        setError(
          t(
            "保存结果未确认。重试将使用上次的输入，不会重复写入。",
            "Save result unknown. Retrying uses the previous request without duplicating it.",
          ),
        );
      }
    } finally {
      flight.current = undefined;
      continuation?.abort();
      lock.current = false;
      setBusy(false);
    }
  }
  const addCategory = (kind: "list" | "tag", name: string) => {
    const item = { id: "draft-" + crypto.randomUUID(), name, deleted: false };
    if (kind === "list") {
      setNewLists([...newLists, item]);
      setChosenList(item.id);
    } else {
      setNewTags([...newTags, item]);
      setTags([...tags, item.id]);
    }
  };
  const titleInput = useDraftInput(title);
  const notesInput = useDraftInput<HTMLTextAreaElement>(notes);
  const planInput = useDraftInput(plan);
  const dueTypeInput = useDraftSelect(dueMode);
  const dueInput = useDraftInput(dueMode === "date" ? dueDate : dueTime);
  const reminderInput = useDraftInput(reminder);
  const priorityInput = useDraftCheckbox(important);
  // A clock or workspace change can arrive between the first native
  // input and React's change event. Before replacing an apparently empty
  // form or its defaults, check what is already in the live controls.
  const pendingTaskInput = () =>
    (titleInput.ref.current && titleInput.ref.current.value !== title) ||
    notesInput.ref.current?.value ||
    (planInput.ref.current && planInput.ref.current.value !== plan) ||
    dueInput.ref.current?.value ||
    reminderInput.ref.current?.value ||
    partialDates(form.current).length ||
    (priorityInput.ref.current &&
      priorityInput.ref.current.checked !== important) ||
    pendingSelection(listField.current) ||
    form.current?.querySelector('.picker input[type="checkbox"]:checked');
  useImperativeHandle(checkQuick, () => () => {
    if (
      !detached &&
      !dirty &&
      (pendingTaskInput() || pendingCategoryName(form.current))
    )
      onDraft?.(true);
  });
  useLayoutEffect(() => {
    // Category searches and unconfirmed names don't pin the default list.
    if (
      !quick ||
      detached ||
      hasDraftFields ||
      chosenList ||
      quickDefaults === defaults ||
      pendingTaskInput()
    )
      return;
    setQuickDefaults(defaults);
  });
  const showAdvanced = advanced || detached || !!alarm.error;
  const notesControl = (
    <label>
      {t("备注", "Notes")}
      <textarea
        readOnly={detached}
        rows={quick ? 2 : 3}
        {...notesInput}
        onChange={(e) => setNotes(e.target.value)}
        placeholder={t("添加备注…", "Add notes…")}
      />
    </label>
  );
  const reminderControl = (
    <div className="field">
      <label htmlFor={alarmId}>{t("提醒时间", "Remind me")}</label>
      <DateInput
        emptyText={t("不提醒", "No reminder")}
        data-time-field="reminder"
        id={alarmId}
        disabled={detached || switching}
        type="datetime-local"
        aria-describedby={
          alarm.error
            ? alarmId + "-error"
            : alarm.hint
              ? alarmId + "-hint"
              : undefined
        }
        {...reminderInput}
        {...clockEvents("reminder")}
      />
      {alarm.hint && (
        <span className="meta" role="status" id={alarmId + "-hint"}>
          {alarm.hint}
        </span>
      )}
      {timeError(alarm, alarmId + "-error")}
    </div>
  );
  const submitButton = (
    <button
      className="primary"
      type="submit"
      {...guard(() => [
        snapshot.workspace_id,
        snapshot.writer_id,
        task?.id,
        task?.title,
        task?.list_id,
        task?.active_list && labels.identity(task.active_list),
        effectiveList,
        ...(quick ? [plan, important] : []),
        listLabels.get(effectiveList),
        labels.targets.get(effectiveList),
        ...(retry ? [retry.input.idempotency_key] : tagDecision.intent),
      ])}
      disabled={
        inputLocked ||
        (!!retry && !original) ||
        reviewDraft ||
        retryConflict ||
        !!drafts.uncertain ||
        resolving ||
        !!deadline.retry ||
        !!alarm.retry ||
        !!pendingExtra
      }
    >
      {busy ? t("正在保存…", "Saving…") : t("保存", "Save")}
    </button>
  );
  const extraSummary = quick
    ? [
        notes && t("有备注", "Notes added"),
        reminder && t("提醒 ", "Reminder ") + reminder.replace("T", " "),
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const taskForm = (
    <form
      ref={form}
      onSubmit={submit}
      // A workspace can change before the first date segment loses focus.
      onInput={readDateInput}
      onKeyUp={readDateInput}
      onBlurCapture={(e) => {
        if (composing.current === e.target) composing.current = null;
        readDateInput(e);
      }}
      className={quick ? "composer" : "page-stack"}
      onCompositionStart={(e) => {
        composing.current = e.target;
      }}
      onCompositionEnd={(e) => {
        if (composing.current === e.target) composing.current = null;
      }}
      onKeyDown={(e) => {
        if (
          e.nativeEvent.isComposing ||
          isComposing() ||
          e.nativeEvent.keyCode === 229
        ) {
          if (e.key === "Enter") e.stopPropagation();
          return;
        }
        if (
          e.key === "Enter" &&
          !e.defaultPrevented &&
          (e.metaKey || e.ctrlKey)
        ) {
          e.preventDefault();
          form.current?.requestSubmit();
        } else if (
          e.key === "Enter" &&
          e.target instanceof HTMLInputElement &&
          (e.target.type === "checkbox" || e.target.type === "radio")
        ) {
          // A native form may activate its submit button from these controls.
          e.preventDefault();
        }
        if (e.key === "Escape" && quick) {
          collapse();
          e.preventDefault();
        }
      }}
    >
      {detached && (
        <div className="section-body">
          <p role="status">
            {t(
              "这是上一工作区的草稿，仅供核对和复制。关闭窗口后不保留。",
              "This draft belongs to the previous workspace. Copy what you need before closing the window.",
            )}
          </p>
          {listName[0] && (
            <p>
              {t("未确认的清单名", "Unconfirmed list name")} · {listName[0]}
            </p>
          )}
          {tagName[0] && (
            <p>
              {t("未确认的标签名", "Unconfirmed tag name")} · {tagName[0]}
            </p>
          )}
          <button type="button" onClick={close}>
            {quick
              ? t("放弃旧草稿并新建", "Discard old draft and start a new task")
              : t("放弃旧草稿并关闭", "Discard old draft and close")}
          </button>
        </div>
      )}
      <div className={quick ? "composer-title" : "title-field"}>
        {quick ? (
          <Plus size={20} />
        ) : (
          <label htmlFor="detail-title">{t("标题", "Title")}</label>
        )}
        <input
          aria-label={
            quick ? t("添加待办", "Add a task") : t("任务标题", "Task title")
          }
          id={quick ? "quick-title" : "detail-title"}
          readOnly={detached}
          disabled={!detached && (inputLocked || (!!retry && !original))}
          {...titleInput}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={t("添加待办…", "Add a task…")}
          onFocus={() => setExpanded(true)}
          onClick={() => setExpanded(true)}
          data-initial-focus={!quick || undefined}
          autoFocus={!quick}
          required
          maxLength={4096}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (
                !isComposing() &&
                !e.repeat &&
                !e.nativeEvent.isComposing &&
                e.nativeEvent.keyCode !== 229
              )
                form.current?.requestSubmit();
            }
          }}
        />
        {quick && expanded && !detached && submitButton}
        {quick && !detached && (
          <button
            type="button"
            className="icon"
            aria-expanded={expanded}
            disabled={busy}
            aria-label={t("展开或收起草稿", "Expand or collapse draft")}
            onClick={() => (expanded ? collapse() : setExpanded(true))}
          >
            <ChevronDown size={16} />
          </button>
        )}
      </div>
      {quick && !expanded && dirty && !detached && (
        <p className="meta draft-summary">
          {[
            t("草稿", "Draft"),
            listLabels.get(effectiveList) ??
              t("请重新选择清单", "Choose another list"),
            important && t("重要", "Important"),
            !!tags.length && t(`${tags.length} 个标签`, `${tags.length} tags`),
            plan && t("计划 ", "Planned ") + formatDate(plan),
            dueMode === "date" &&
              dueDate &&
              t("截止 ", "Due ") + formatDate(dueDate),
            dueMode === "time" &&
              dueTime &&
              t("截止 ", "Due ") + dueTime.replace("T", " "),
            extraSummary,
            pendingNameHint,
            incomplete && t("日期或时间未填完整", "Incomplete date or time"),
            (error ||
              deadline.error ||
              alarm.error ||
              tagDecision.stale.size > 0) &&
              t("需核对", "Review needed"),
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {(expanded || incomplete || detached) && (
        <fieldset
          style={expanded || detached ? undefined : { display: "none" }}
          onInvalid={() => {
            setExpanded(true);
            setAdvanced(true);
          }}
          className="form-body"
          disabled={!detached && (inputLocked || (!!retry && !original))}
        >
          {!quick && notesControl}
          <fieldset
            className="bare columns"
            disabled={
              detached ||
              (!!retry &&
                (!!retry.input.new_list || retry.input.new_tags.length > 0))
            }
          >
            <div className="field" ref={listField}>
              <span>{t("所属清单", "List")}</span>
              <Picker
                label={t("所属清单", "List")}
                empty={
                  task &&
                  task.list_id === effectiveList &&
                  task.active_list === undefined
                    ? t("正在更新清单信息…", "Updating list details…")
                    : t("请重新选择清单", "Choose a new list")
                }
                items={listChoices}
                labels={listLabels}
                selected={[effectiveList]}
                change={(ids) => setChosenList(ids[0])}
                createLabel={t("新建清单", "New list")}
                createDraft={listName}
                create={(v) => addCategory("list", v)}
              />
            </div>
            <div className="field">
              <span>{t("标签", "Tags")}</span>
              <Picker
                label={t("标签", "Tags")}
                empty={t("选择标签", "Select tags")}
                items={tagChoices}
                labels={tagLabels}
                selected={tags}
                change={(ids) => {
                  tagDecision.choose(ids);
                  setTags(ids);
                }}
                multiple
                createLabel={t("新增标签", "New tag")}
                createDraft={tagName}
                create={(v) => addCategory("tag", v)}
              />
              {deletedCount > 0 && (
                <span className="meta" role="status">
                  {t(
                    `${deletedCount} 个所选标签已删除，保存时会跳过。`,
                    deletedCount === 1
                      ? "One selected tag was deleted and will be skipped."
                      : `${deletedCount} selected tags were deleted and will be skipped.`,
                  )}
                </span>
              )}
            </div>
          </fieldset>
          <div className="columns date-fields">
            <label>
              <span>{t("计划日期", "Planned date")}</span>
              <DateInput
                emptyText={t("未安排", "Not planned")}
                type="date"
                disabled={detached}
                data-time-field="planned_date"
                {...planInput}
                onChange={(e) =>
                  setPlan(
                    quick && e.target.value === origin.plan
                      ? undefined
                      : e.target.value,
                  )
                }
              />
            </label>
            <div className="field">
              <div className="due-heading">
                <label htmlFor={dueId}>{t("截止要求", "Due")}</label>
                <select
                  aria-label={t("截止类型", "Due type")}
                  disabled={detached || switching}
                  {...dueTypeInput}
                  onChange={(e) => {
                    // Changing the native input type discards unfinished
                    // date segments and makes a partial date look cleared.
                    if (dueInput.ref.current?.reportValidity() === false) {
                      e.currentTarget.value = dueMode;
                      return;
                    }
                    const mode = e.target.value;
                    if (mode === "date" && dueTime)
                      setDueDate(dueTime.slice(0, 10));
                    if (mode === "time" && dueTime) {
                      editClock(
                        "due",
                        dueDate ? dueDate + dueTime.slice(10) : "",
                      );
                    }
                    setDueMode(mode);
                  }}
                >
                  <option value="date">{t("日期", "Date")}</option>
                  <option value="time">{t("具体时刻", "Date and time")}</option>
                </select>
              </div>
              <DateInput
                emptyText={t("未设置", "Not set")}
                data-time-field="due"
                id={dueId}
                aria-describedby={deadline.error ? dueId + "-error" : undefined}
                disabled={detached || (switching && dueMode === "time")}
                type={dueMode === "date" ? "date" : "datetime-local"}
                {...dueInput}
                {...clockEvents("due")}
              />
              {dueMode === "time" && !dueTime && dueDate && (
                <span className="meta" role="status">
                  {t(
                    `原截止日期为 ${formatDate(dueDate)}。请选择日期和时间。`,
                    `Previously due ${formatDate(dueDate)}. Choose a date and time.`,
                  )}
                </span>
              )}
              {deadline.hint && (
                <span className="meta" role="status">
                  {deadline.hint}
                </span>
              )}
              {timeError(deadline, dueId + "-error")}
            </div>
          </div>
          {dueZone !== alarmZone ? (
            <p className="meta" role="status">
              {t(
                `截止仍按${zoneLabel(dueZone, lang)}时间保存，提醒仍按${zoneLabel(alarmZone, lang)}时间保存。`,
                `Due uses ${zoneLabel(dueZone, lang)} time. Reminders use ${zoneLabel(alarmZone, lang)} time.`,
              )}
            </p>
          ) : (
            zone !== dueZone && (
              <p className="meta" role="status">
                {t(
                  `${zone === system ? "系统时区已改变" : "显示时区已改变"}。这份草稿的截止和提醒仍按${zoneLabel(dueZone, lang)}时间保存。`,
                  `The time zone changed. This draft still uses ${zoneLabel(dueZone, lang)} time for due times and reminders.`,
                )}
              </p>
            )
          )}
          {skippedToday && (
            <p className="meta">
              {t(
                "开始录入时尚未核实今天，未预填计划日期。",
                "Today's date wasn't available when you started. No date was filled in.",
              )}
              {!switching && !failure && (
                <button
                  type="button"
                  className="link"
                  {...guard(
                    () => [day, zone],
                    () => setPlan(day),
                  )}
                >
                  {t("使用今天", "Use today")} · {formatDate(day)}
                </button>
              )}
            </p>
          )}
          {quickView === "planned" && !plan && !dueDate && !dueTime && (
            <p className="meta">
              {t(
                "设定计划或截止日期后，任务才会出现在已计划中。",
                "Tasks need a planned or due date to appear in Planned.",
              )}
            </p>
          )}
          {!quick && reminderControl}
          <div className="line editor-meta">
            <label className="check">
              <input
                type="checkbox"
                disabled={detached}
                {...priorityInput}
                onChange={(e) =>
                  setImportant(
                    quick && e.target.checked === origin.important
                      ? undefined
                      : e.target.checked,
                  )
                }
              />
              <Star size={15} />
              {t("标记重要", "Mark important")}
            </label>
            {quick && !detached && (
              <div className="inline">
                <button
                  type="button"
                  className="subtle"
                  aria-expanded={showAdvanced}
                  disabled={!!alarm.error}
                  aria-controls="quick-options"
                  onClick={() => {
                    if (
                      showAdvanced &&
                      reminderInput.ref.current?.reportValidity() === false
                    )
                      return;
                    setAdvanced(!showAdvanced);
                  }}
                >
                  {t("更多", "More")}
                  <ChevronDown size={15} />
                </button>
                <button type="button" className="subtle" onClick={close}>
                  {t("取消", "Cancel")}
                </button>
              </div>
            )}
            {original && (
              <p className="meta">
                {t("创建时间", "Created")} · {formatDate(original.created_at)}
              </p>
            )}
          </div>
          {quick && (
            <div
              id="quick-options"
              className="columns"
              style={showAdvanced ? undefined : { display: "none" }}
            >
              {notesControl}
              {reminderControl}
            </div>
          )}
          {quick && !showAdvanced && extraSummary && (
            <p className="meta">{extraSummary}</p>
          )}
          {error && (
            <div role="alert" className="error">
              {error}
            </div>
          )}
          {duplicate && !detached && (
            <div className="conflict" role="alert">
              {t(
                "相同内容的新增结果尚未确认。请先核对上次新增，或明确另建一项。",
                "An identical task is awaiting confirmation. Check the previous save or add a separate task.",
              )}
              <button
                type="button"
                {...guard(
                  () => [
                    snapshot.workspace_id,
                    snapshot.writer_id,
                    duplicate.proposed.idempotency_key,
                  ],
                  () => {
                    addingAnother.current = true;
                    try {
                      form.current?.requestSubmit();
                    } finally {
                      addingAnother.current = false;
                    }
                  },
                )}
              >
                {t("仍要另建", "Add separately")}
              </button>
            </div>
          )}
          {reviewDraft && task && restored && (
            <div className="conflict recovered-task">
              {t(
                "当前任务也有更新，请先核对已保存的内容。",
                "Review the current task before using this draft.",
              )}
              {(
                [
                  "title",
                  "list_id",
                  "notes",
                  "priority",
                  "planned_date",
                  "due",
                  "reminder",
                ] as const
              )
                .filter(
                  (key) =>
                    key === "title" ||
                    key === "list_id" ||
                    key in restored.input.task,
                )
                .map((key) => (
                  <p key={key}>
                    {historyLabels(t)[key]} ·{" "}
                    {key === "list_id"
                      ? (listLabels.get(task.list_id) ??
                        t("未归属清单", "Unassigned"))
                      : (scheduleLabel(key, task[key], formatDate, zone, t) ??
                        displayValue(key, task[key] ?? null, t))}
                    {(key === "due" || key === "reminder") &&
                      task[key] &&
                      "at" in task[key] && <small> · {task[key].at}</small>}
                  </p>
                ))}
              {task.deleted ? (
                t(
                  "任务已在回收站，请先复制需要保留的输入。",
                  "Task is in the trash. Copy any input you need.",
                )
              ) : (
                <button
                  type="button"
                  disabled={readFailed || task.version !== original?.version}
                  {...guard(
                    () => [
                      task.id,
                      task.version,
                      task.active_list && labels.identity(task.active_list),
                    ],
                    () => {
                      setReviewDraft(false);
                      setError("");
                    },
                  )}
                >
                  {t("已核对，继续编辑", "Reviewed, continue editing")}
                </button>
              )}
            </div>
          )}
          {!original && !detached && pendingNameHint && (
            <p className="meta">
              {pendingNameHint}
              {t(
                "未确认的名称不会随新任务创建。",
                " Unconfirmed names will not be created with this task.",
              )}
            </p>
          )}
          {interruption}
          {!detached && !quick && (!retry || original) && (
            <div className="actions">
              <button
                type="button"
                onClick={() => requestClose(true)}
                disabled={separate && !!pendingExtra}
              >
                {hasUnsavedChanges && !separate && !pendingNames && !retry
                  ? t("取消修改", "Discard changes")
                  : t("取消", "Cancel")}
              </button>
              {submitButton}
            </div>
          )}
          {/* A native date can report its last segment cleared on blur.
              Keep this changing message below the pressed submit button. */}
          {separate && (
            <p className="meta" role="status">
              {savedInPlace &&
                !hasUnsavedChanges &&
                t("任务已保存。", "Task saved. ")}
              {guidance}
              {(busy || (pendingExtra && pendingExtra !== "copy")) &&
                t("正在处理，请稍候。", " Waiting for changes to save.")}
            </p>
          )}
          {checkSource && (
            <div role="status" className="conflict">
              {task?.active_list === undefined ? (
                t(
                  "正在核对原清单，尚未保存。",
                  "Checking the original list. Changes have not been saved.",
                )
              ) : (
                <>
                  {t("请核对原清单", "Review the original list")} ·{" "}
                  {listLabels.get(task.list_id) ??
                    t("未归属清单", "Unassigned")}
                  <button
                    type="button"
                    disabled={readFailed}
                    {...guard(
                      () => [
                        task.id,
                        task.list_id,
                        task.active_list && labels.identity(task.active_list),
                      ],
                      () => setCheckSource(false),
                    )}
                  >
                    {t("确认原清单", "Confirm original list")}
                  </button>
                </>
              )}
            </div>
          )}
          {!detached && !retry && tagDecision.stale.size > 0 && (
            <div role="status" className="conflict">
              {t(
                "标签已变化，请核对后重新选择。",
                "Tags changed. Review them and select again.",
              )}
              <button
                type="button"
                disabled={inputLocked}
                {...guard(
                  () => tagDecision.intent,
                  () => {
                    setTags(tagDecision.revert());
                    setError("");
                  },
                )}
              >
                {t("撤回失效的标签更改", "Undo outdated tag changes")}
              </button>
            </div>
          )}
          {confirmClose && needsDecision && (!retry || original) && (
            <div className="actions">
              <span role="status" className="meta">
                {retry
                  ? t(
                      "保存结果未确认，关闭后将无法重试原请求。",
                      "Save unconfirmed. Closing will discard the option to retry.",
                    )
                  : t(
                      "关闭会放弃未保存的修改。",
                      "Closing will discard unsaved changes.",
                    )}
              </span>
              <button
                type="button"
                autoFocus
                onClick={() => {
                  setConfirmClose(false);
                  lastField.current?.focus();
                  if (!lastField.current?.matches(":focus"))
                    titleInput.ref.current?.focus();
                }}
              >
                {t("继续编辑", "Keep editing")}
              </button>
              <button type="button" className="danger" onClick={close}>
                {t("放弃草稿并关闭", "Discard drafts and close")}
              </button>
            </div>
          )}
        </fieldset>
      )}
      {retry && !detached && (
        <div className="actions">
          {!original && (
            <button type="button" disabled={busy} onClick={close}>
              {t("放弃本地草稿", "Discard local draft")}
            </button>
          )}
          <button
            type="button"
            disabled={busy || !!pendingExtra || !!drafts.uncertain}
            onClick={() => replay(true)}
          >
            {t("重试上次保存", "Retry previous save")}
          </button>
        </div>
      )}
    </form>
  );
  if (quick) return taskForm;
  // The independent controls in TaskExtras must not affect form validity.
  return (
    // Closing the discard prompt during capture can render the old field
    // value before React delivers the change to the controlled input.
    <div
      className="editor"
      onKeyDownCapture={(e) => {
        if (
          e.key === "Escape" &&
          (e.repeat ||
            e.nativeEvent.isComposing ||
            e.nativeEvent.keyCode === 229 ||
            isComposing())
        )
          e.preventDefault();
      }}
      onFocusCapture={(e) => {
        if (e.target.matches("input, textarea, select"))
          lastField.current = e.target;
      }}
      onInput={confirmClose ? () => setConfirmClose(false) : undefined}
    >
      {!checkOnly && taskForm}
      {original && !reviewDraft && (
        <TaskExtras
          doneChecking={checkOnly ? () => dismiss(true) : undefined}
          review={seen}
          checkRename={checkRename}
          onConfirm={() => setReview(confirm(seen, task ?? original, lang))}
          readFailed={readFailed}
          missingAttachments={missingAttachments}
          directory={directory}
          snapshot={snapshot}
          drafts={drafts}
          hasDraft={hasUnsavedChanges}
          independent={separate ? guidance : null}
          busy={busy || !!pendingExtra}
          setPending={(action) => {
            if (action) setConfirmClose(false);
            setPendingExtra(action);
          }}
          task={task ?? original}
          editorVersion={expectedVersion ?? original.version}
          refresh={refresh}
          saved={saved}
        />
      )}
    </div>
  );
}
