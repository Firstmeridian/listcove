import {
  chooseInput,
  chooseOutput,
  selectionFailure,
  OutputResults,
  useOutputs,
} from "./file-outputs";
import {
  taskOperation,
  useOperation,
  type Verification,
  type PendingExtra,
} from "./operation-state";
import {
  conflictNames,
  identityCodes,
  listLabel,
  listEvidence,
  rowHints,
  type EditorLists,
  useCategoryLabels,
  type CategoryEvidence,
} from "./category-labels";
import {
  attachmentHints,
  fileSize,
  attachmentChanged,
  attachmentChangedMessage,
} from "./file-info";
import { scopeOwner } from "./filter-scope";
import {
  useState,
  useMemo,
  useRef,
  useLayoutEffect,
  type SyntheticEvent,
} from "react";
import {
  ActionCheckbox,
  pendingSelection,
  useDraftInput,
  DateInput,
  useDraftSelect,
} from "./controls";
import { taskTarget, useActivation } from "./activation";
import { editTask, type Edits, type Detail } from "./task-command";
import {
  checkedAction,
  changeTask,
  generate,
  Unconfirmed,
} from "./checked-action";
import { writeBasis, type Review, type Refresh } from "./detail-session";
import { ZonePicker } from "./zone-picker";
import {
  Paperclip,
  History,
  ListChecks,
  Repeat,
  Trash2,
  Download,
} from "lucide-react";
import {
  errorMessage,
  isRefusal,
  actionMessage,
  useClock,
  useDate,
  labelOf,
  trimName,
  useLanguage,
  type Attachment,
  type WorkspaceMeta,
  useText,
  type Task,
} from "./model";

import {
  TaskHistory,
  displayValue,
  historyLabels,
  scheduleLabel,
  frequencyLabel,
} from "./task-history";

type Rule = NonNullable<Task["recurrence"]>;
// Normalize numbers only for the command. Rewriting "1e0" to "1" while
// typing "1e02" changes the intended interval from 100 to 12.
type RuleDraft = Omit<Rule, "interval"> & { interval: string };

// Partial and cleared dates both expose input.value === "". Check the
// native segments on keyup and blur too, since change may not fire.
function dateInput(input: HTMLInputElement) {
  return input.validity.badInput ? "" : input.value || null;
}

// Number("365.0000000000000001") rounds to 365. Check the decimal
// places of the original input without expanding the exponent.
function hasFraction(text: string) {
  const [coefficient, exponent = "0"] = text.split(/[eE]/);
  const [whole, fraction = ""] = coefficient.split(".");
  const places = fraction.length - Number(exponent);
  return places > 0 && /[1-9]/.test((whole + fraction).slice(-places));
}

// Localize domain errors only after the host confirmed a refusal.
function editRefusal(
  op: keyof Edits,
  message: string,
  t: ReturnType<typeof useText>,
) {
  if (op === "set_recurrence") {
    if (message === "invalid until")
      return t(
        "结束日期不能早于起始日期。",
        "The end date cannot precede the start date.",
      );
    if (/^invalid_date(?:: |$)/.test(message))
      return t(
        "请检查重复规则的起始日期和结束日期。",
        "Check the start and end dates of the recurrence rule.",
      );
    if (
      [
        "invalid interval",
        "invalid timezone",
        "unsupported_frequency",
        "occurrence_cannot_be_series",
      ].includes(message)
    )
      return t(
        "重复规则无效，请检查后再保存。",
        "Check the recurrence rule before saving again.",
      );
  }
  if (op === "add_attachment") {
    if (message === "size_limit")
      return t(
        "单个附件不能超过 16 MiB。请另选文件。",
        "Choose a file no larger than 16 MiB.",
      );
    if (
      message === "invalid_attachment_name" ||
      message === "invalid attachment filename"
    )
      return t(
        "附件文件名无效。请重命名后再添加。",
        "Rename the file before attaching it.",
      );
    if (message === "choose a file outside the active workspace")
      return t(
        "请选择当前工作区以外的文件。",
        "Choose a file outside the active workspace.",
      );
    if (
      message === "expected_regular_file" ||
      message === "No such file or directory (os error 2)"
    )
      return t("请选择可读取的普通文件。", "Choose a readable file.");
  }
  if (message === "invalid_field: title")
    return t(
      "请检查步骤名称，长度不能超过 2048 字节。",
      "Check the step title. It cannot exceed 2048 bytes.",
    );
  if (
    [
      "stale_version",
      "deleted_task",
      "not_found",
      "step_not_found",
      "step_conflict",
      "no_step_conflict",
      "unknown_step_candidate",
      "attachment_not_found",
    ].includes(message)
  )
    return op === "set_recurrence"
      ? t(
          "任务已更新，重复规则未保存。",
          "The task changed before the rule could be saved.",
        )
      : op.endsWith("_attachment")
        ? attachmentChangedMessage(t)
        : t(
            "任务已更新，步骤未保存。请核对最新内容。",
            "The task changed. Review the latest steps before trying again.",
          );
}

export function useExtraDrafts(workspace: string, id?: string) {
  const [step, setStep] = useState("");
  const [draft, setDraft] = useState<{ basis: string; rule: RuleDraft } | null>(
    null,
  );
  // A hand-edited generation limit is input for a separate action. It is
  // neither part of the recurrence rule nor the automatically advancing day.
  const [through, setThrough] = useState<string | null>();
  const action = useOperation(taskOperation(workspace, id));
  return { step, setStep, draft, setDraft, through, setThrough, ...action };
}

export function TaskExtras({
  doneChecking,
  task,
  review,
  checkRename,
  onConfirm,
  readFailed,
  missingAttachments,
  directory,
  snapshot,
  drafts,
  editorVersion,
  hasDraft,
  independent,
  busy,
  setPending,
  refresh,
  saved,
}: {
  task: Detail;
  doneChecking?: () => void;
  review: Review;
  checkRename?: (editing: boolean) => void;
  onConfirm: () => void;
  readFailed: boolean;
  missingAttachments?: string[];
  directory: EditorLists;
  snapshot: WorkspaceMeta;
  drafts: ReturnType<typeof useExtraDrafts>;
  editorVersion: string;
  hasDraft: boolean;
  independent: string | null;
  busy: boolean;
  setPending: (action: PendingExtra) => void;
  refresh: Refresh;
  saved: (version: string) => void;
}) {
  const t = useText(),
    lang = useLanguage();
  const outputs = useOutputs();
  const attachmentSummary = useRef<HTMLElement>(null);
  const copyChannel = "attachment/" + task.id;
  const { step, setStep, draft, setDraft } = drafts;
  const [err, setErr] = useState<string | ReturnType<typeof selectionFailure>>(
    "",
  );
  const { uncertain, setUncertain } = drafts;
  const feedback = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    feedback.current?.scrollIntoView({ block: "nearest" });
  }, [uncertain?.phase]);
  // A removed winner has no row in task.steps. Identify every unresolved
  // step from its field, including when two decisions have the same text.
  const { stepConflicts, stepHints } = useMemo(() => {
    const entries = Object.entries(task.conflicts ?? {}).filter(([key]) =>
      key.startsWith("step."),
    );
    const conflicts = entries.map(([key, choices]) => {
      const titles = new Set<string>();
      for (const value of choices)
        if (
          value &&
          typeof value === "object" &&
          "title" in value &&
          typeof value.title === "string"
        )
          titles.add(value.title);
      // Don't ascribe a particular name to a removal if the names diverged.
      const title = titles.size === 1 ? [...titles][0] : "";
      return { key, choices, id: key.slice("step.".length), title };
    });
    const codes = identityCodes(conflicts.map(({ id }) => id));
    const required = new Map(conflicts.map(({ id }, i) => [id, codes[i]]));
    const rows = task.steps ?? [];
    const stepHints = rowHints(
      conflicts.length
        ? [...rows.filter(({ id }) => !required.has(id)), ...conflicts]
        : rows,
      (step) => step.title,
      undefined,
      required,
    );
    const stepConflicts = new Map(
      conflicts.map(({ key, choices, id, title }) => {
        const context = [title, stepHints.get(id)].filter(Boolean).join(" · ");
        const text = choices.map((value) => displayValue(key, value, t));
        const distinct = conflictNames(text, t);
        const labels = text.map((value) => distinct.get(value) ?? value);
        return [key, { context, choices, labels }] as const;
      }),
    );
    return { stepConflicts, stepHints };
  }, [task.conflicts, task.steps, lang]);
  const { zone, day, switching } = useClock();
  const [generatedThrough, setGeneratedThrough] = useState<string>();
  // Reconcile the previous native value before advancing an untouched
  // default. A day change can land between input and React's onChange.
  const [shownDay, showDay] = useState(day);
  const selectedThrough =
    drafts.through === undefined
      ? (generatedThrough ?? shownDay)
      : drafts.through;
  const through = selectedThrough ?? "";
  const savedRule = task.recurrence ?? {
    frequency: "weekly",
    start: task.planned_date || day,
    timezone: zone,
    interval: 1,
    until: null,
  };
  const initial = { ...savedRule, interval: String(savedRule.interval) };
  // A step or attachment can advance the task version without changing the
  // rule being edited. Include concurrent alternatives even if the winner
  // is unchanged, then check the latest observed task version at commit.
  const basis = JSON.stringify([task.recurrence, task.conflicts?.recurrence]);
  // A new task read can arrive after a native edit but before onChange.
  // Adopt a changed rule after checking the controls of the previous rule.
  const [shown, show] = useState({ basis, rule: initial });
  const rule = draft?.rule ?? shown.rule;
  const zoneSource = useRef<typeof shown | null>(null);
  const ruleFields = useRef<HTMLFieldSetElement>(null);
  const stepInput = useDraftInput(step);
  const frequencyInput = useDraftSelect(rule.frequency);
  const startInput = useDraftInput(rule.start);
  const untilInput = useDraftInput(rule.until ?? "");
  const intervalInput = useDraftInput(rule.interval);
  const throughInput = useDraftInput(through);
  useLayoutEffect(() => {
    const changed =
      shown.basis !== basis ||
      (!task.recurrence &&
        (shown.rule.start !== initial.start ||
          shown.rule.timezone !== initial.timezone));
    if (!changed && !checkRename && shownDay === day) return;
    const limit = throughInput.ref.current;
    const entered = limit ? dateInput(limit) : selectedThrough;
    if (shownDay !== day) {
      if (entered !== selectedThrough) drafts.setThrough(entered);
      showDay(day);
    }
    let edited: RuleDraft | undefined;
    const end = untilInput.ref.current;
    if (!draft && end) {
      const native = {
        ...shown.rule,
        frequency: frequencyInput.ref.current?.value ?? shown.rule.frequency,
        interval: intervalInput.ref.current?.value ?? shown.rule.interval,
        start: startInput.ref.current?.value ?? shown.rule.start,
        until: dateInput(end),
      };
      if (JSON.stringify(native) !== JSON.stringify(shown.rule))
        edited = native;
    }
    if (checkRename) {
      checkRename(
        !!trimName(stepInput.ref.current?.value ?? "") ||
          !!edited ||
          (entered !== null && entered !== selectedThrough) ||
          pendingSelection(ruleFields.current),
      );
    }
    if (changed) {
      if (edited) setDraft({ basis: shown.basis, rule: edited });
      show({ basis, rule: initial });
    }
  });
  const staleRule = !!draft && draft.basis !== basis;
  // Generation copies title, notes, list, priority and tags. The editor may
  // still show the prior values after a background refresh of the rule.
  const staleSource = editorVersion !== task.version;
  const interval = Number(rule.interval);
  const invalidInterval =
    !Number.isInteger(interval) ||
    interval < 1 ||
    interval > 365 ||
    hasFraction(rule.interval);
  const invalidDates = !rule.start || rule.until === "";
  function editRule(fields: Partial<RuleDraft>, source = draft ?? shown) {
    const next = { ...source.rule, ...fields };
    setDraft(
      source.basis === basis &&
        task.recurrence &&
        JSON.stringify(next) === JSON.stringify(initial)
        ? null
        : { basis: source.basis, rule: next },
    );
  }
  function readUntil({
    currentTarget: input,
  }: SyntheticEvent<HTMLInputElement>) {
    const until = dateInput(input);
    if (until !== rule.until) editRule({ until });
  }
  function readThrough({
    currentTarget: input,
  }: SyntheticEvent<HTMLInputElement>) {
    const value = dateInput(input);
    if (value !== selectedThrough) drafts.setThrough(value);
  }
  const [historyOpen, setHistoryOpen] = useState(false);
  const fileHints = useMemo(
    () => attachmentHints(task.attachments ?? []),
    [task.attachments],
  );
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const { guard, checkbox, interruption, interrupt } = useActivation(() =>
    setNotice(""),
  );
  const currentList = task.active_list;
  const pendingList = currentList === undefined;
  const showTarget = review.pending || review.confirmed;
  const confirmationKey = JSON.stringify([
    ...taskTarget(task, currentList?.name),
    currentList?.qualifiers?.[lang],
    pendingList,
    review.pending,
  ]);
  useLayoutEffect(() => {
    // The first click cannot authorize deletion under a changed target.
    if (confirmation) {
      setConfirmation(null);
      interrupt();
    }
  }, [confirmationKey]);
  const reviewList = useMemo(() => {
    if (!showTarget || !currentList) return null;
    const name = labelOf(currentList, lang);
    const duplicate = directory.listChoices.some(
      (l) => !l.deleted && l.id !== currentList.id && labelOf(l, lang) === name,
    );
    const label = listLabel(currentList, lang);
    return duplicate ? label + " · " + currentList.id : label;
  }, [currentList, lang, directory.listChoices, showTarget]);
  // Capture both tokens in this handler, before a dialog can suspend it.
  const basisForTask = writeBasis(review, task, lang);
  const listTarget = () => listEvidence(lang, [[task.list_id, currentList]]);
  const writeTarget = basisForTask && {
    ...basisForTask,
    ...scopeOwner(snapshot),
    ...listEvidence(
      lang,
      [[task.list_id, currentList]],
      currentList && currentList.qualifiers?.[lang]?.group_id === undefined
        ? (currentList.observed_at ?? snapshot.revision)
        : undefined,
    ),
  };
  const blockChanges = readFailed || !!uncertain || !writeTarget;
  // The native dialog outlives the click. An observed change (even one
  // later reversed) or unmount retires this choice before dispatch.
  const picker = useRef<{ file?: Attachment } | null>(null);
  useLayoutEffect(
    () => () => {
      picker.current = null;
    },
    [confirmationKey, readFailed, snapshot.workspace_id, snapshot.writer_id],
  );
  useLayoutEffect(() => {
    const selected = picker.current?.file;
    if (
      selected &&
      !task.attachments.some(
        (file) =>
          file.id === selected.id &&
          file.name === selected.name &&
          file.sha256 === selected.sha256,
      )
    )
      picker.current = null;
  }, [task.attachments]);
  const discardWarning = (hasDraft || independent !== null) && (
    <p className="meta" role="status">
      {t(
        "此操作将关闭详情并放弃草稿。",
        "This closes the task and discards drafts. ",
      )}
      {hasDraft &&
        t("要保留任务修改，请先保存。", "Save task edits first to keep them. ")}
      {independent}
    </p>
  );
  async function verify(result: Unconfirmed, field?: string) {
    setConfirmation(null);
    setUncertain({ result, field, phase: "retiring" });
    try {
      await result.retire();
    } catch (error) {
      if (errorMessage(error) === "workspace_changed") refresh();
      setUncertain({ result, field, phase: "failed" });
      return;
    }
    // This read must start *after* retirement. A notification, an old
    // projection or a read from a previous attempt cannot acknowledge it.
    setUncertain({ result, field, phase: "reading" });
  }
  // A reply can arrive after the user closes and reopens this task.
  // Only the mounted editor can start a read for its active session.
  useLayoutEffect(() => {
    if (uncertain?.phase === "reading") refresh("verify");
  }, [uncertain]);
  const run = async (
    fn: () => Promise<void>,
    action: PendingExtra = "edit",
    field?: string,
  ) => {
    if (busy) return;
    setPending(action);
    setErr("");
    setNotice("");
    try {
      await fn();
    } catch (error) {
      if (error instanceof Unconfirmed) {
        void verify(error, field);
        return;
      }
      const message = actionMessage(error, t);
      if (message === "workspace_changed") {
        setConfirmation(null);
        refresh();
        setErr(
          t(
            "工作区已切换，本次操作未执行。",
            "Workspace changed. Nothing was applied.",
          ),
        );
      } else setErr(message);
    } finally {
      setPending(null);
    }
  };
  const changeItem = async <K extends keyof Edits>(op: K, input: Edits[K]) => {
    if (blockChanges || !writeTarget) throw Error("missing_task_basis");
    try {
      refresh(
        await checkedAction(op, writeTarget, (ticket) =>
          editTask(op, writeTarget, input, ticket),
        ),
      );
      setNotice(t("本机已保存", "Saved on this device"));
    } catch (error) {
      if (!isRefusal(error) || error.message === "workspace_changed")
        throw error;
      const refusal = editRefusal(op, errorMessage(error), t);
      if (refusal) {
        refresh(
          op === "remove_attachment" && "attachment_id" in input
            ? { missingAttachment: input.attachment_id }
            : undefined,
        );
        throw new Error(refusal);
      }
      throw error;
    }
  };
  const chooseFile = async (file?: Attachment) => {
    const choice = { file };
    picker.current = choice;
    try {
      const fail = (error: unknown) => {
        if (picker.current === choice) setErr(() => selectionFailure(error));
        return null;
      };
      if (!file) {
        const path = await chooseInput({ multiple: false }).catch(fail);
        if (!path) return;
        if (picker.current !== choice) return interrupt();
        return changeItem("add_attachment", { path });
      }
      const selected = await chooseOutput(
        { defaultPath: file.name },
        () => picker.current === choice,
      ).catch(fail);
      if (!selected) return;
      if (picker.current !== choice) return interrupt();
      const { path, since } = selected;
      try {
        await outputs.write<{ size: number }>(
          "file_attachment",
          {
            ...scopeOwner(snapshot),
            ...listTarget(),
            id: task.id,
            attachment_id: file.id,
            path,
            since,
            expected_target: {
              title: task.title,
              list_id: task.list_id,
              list_name: currentList?.name ?? null,
              deleted: task.deleted,
              name: file.name,
              sha256: file.sha256,
            },
          },
          (receipt) => receipt?.size === file.size,
          { channel: copyChannel },
        );
      } catch (error) {
        if (!isRefusal(error) || error.message === "workspace_changed")
          throw error;
        // An explicit rejection is not permission to reopen the picker.
        // A file that no longer exists needn't block other valid copies.
        if (attachmentChanged(error.message))
          refresh(
            error.message === "attachment_not_found"
              ? { missingAttachment: file.id }
              : "verify",
          );
      }
    } finally {
      if (picker.current === choice) picker.current = null;
    }
  };
  const applyRule = async (op: "set_recurrence" | "generate_occurrences") => {
    if (op === "set_recurrence") {
      await changeItem(op, { ...rule, interval });
      setDraft(null);
      return;
    }
    if (blockChanges || !writeTarget || !currentList || staleSource)
      throw Error("missing_task_basis");
    try {
      await generate({ ...writeTarget, through });
      // Keep the chosen date visible, but a successful action has consumed
      // this input. An untouched default must still follow the local day.
      if (drafts.through !== undefined) {
        setGeneratedThrough(through);
        drafts.setThrough(undefined);
      }
      refresh();
      setNotice(t("本机已保存", "Saved on this device"));
    } catch (error) {
      if (!isRefusal(error)) throw error;
      if (errorMessage(error).includes("recurrence_list_unavailable")) {
        refresh();
        throw new Error(
          t(
            "原清单已不可用，未生成实例。请重新选择清单并保存任务。",
            "The original list is unavailable. Choose a list and save the task before generating occurrences.",
          ),
        );
      }
      if (!errorMessage(error).includes("stale_version")) throw error;
      refresh();
      throw new Error(
        t(
          "任务已更新，未生成实例。请核对任务内容和重复规则后重试。",
          "The task changed. No occurrences were generated. Review the task and its rule before trying again.",
        ),
      );
    }
  };
  const confirmChange = async (
    op: "delete_task" | "restore_field",
    version: string,
    restoration?: {
      event_id: string;
      field: string;
      expected_names?: Record<string, string>;
      expected_tags?: Record<string, CategoryEvidence>;
    },
    reviewedValue?: unknown,
  ) => {
    try {
      const restored =
        restoration?.field === "list_id" && restoration.expected_names
          ? Object.keys(restoration.expected_names)[0]
          : undefined;
      const receipt = await changeTask(
        op,
        {
          ...(restored && restored !== task.list_id
            ? listEvidence(lang, [
                [task.list_id, currentList],
                [restored, directory.lists.find((l) => l.id === restored)],
              ])
            : listTarget()),
          ...scopeOwner(snapshot),
          id: task.id,
          expected_version: version,
          expected_list_name: currentList?.name ?? null,
          ...restoration,
        },
        reviewedValue,
      );
      saved(receipt.version);
    } catch (error) {
      if (!isRefusal(error)) throw error;
      const message = errorMessage(error);
      if (
        message.includes("restore_tag_unavailable") ||
        message.includes("restore_list_unavailable")
      ) {
        refresh();
        throw new Error(
          message.includes("restore_tag_unavailable")
            ? t(
                "原标签已不可用，未恢复。请重新选择标签。",
                "An original tag is unavailable. No changes made. Choose tags again.",
              )
            : t(
                "原清单已不可用，未恢复。请重新选择清单。",
                "The original list is unavailable. No changes made. Choose a list again.",
              ),
        );
      }
      if (!message.includes("stale_version")) throw error;
      setConfirmation(null);
      refresh();
      throw new Error(
        t(
          "任务已更新，本次操作未执行。请重新打开任务，核对后再确认。",
          "The task changed. No action was taken. Reopen the task and review it before confirming.",
        ),
      );
    }
  };
  const resultReview = uncertain && (
    <div role="alert" className="conflict" ref={feedback}>
      {uncertain.phase === "failed" ? (
        <>
          <p>
            {t(
              "尚未确认结果。请重新核对后再操作。",
              "Result unconfirmed. Check again before making another change.",
            )}
          </p>
          <button
            type="button"
            onClick={() => void verify(uncertain.result, uncertain.field)}
          >
            {t("重新核对", "Check again")}
          </button>
        </>
      ) : uncertain.phase !== "reading" || readFailed ? (
        <p>
          {t(
            "尚未确认结果，正在核对。如读取失败，请重新读取。",
            "Result unconfirmed. Checking now. Retry if the read fails.",
          )}
        </p>
      ) : (
        <ObservedResult
          state={uncertain}
          checkOnly={!!doneChecking}
          task={task}
          directory={directory}
          snapshot={snapshot}
          stepHints={stepHints}
          fileHints={fileHints}
        />
      )}
      <button
        type="button"
        disabled={readFailed || pendingList || uncertain.phase !== "reading"}
        {...guard(
          () => [confirmationKey, task.version, task.generated_through],
          () => {
            uncertain.result.acknowledge();
            uncertain.also?.forEach(({ result }) => result.acknowledge());
            doneChecking?.();
            setUncertain(undefined);
            setErr("");
          },
        )}
      >
        {t("已检查保存结果", "I've checked the result")}
      </button>
    </div>
  );
  if (doneChecking)
    return (
      <div className="section-body">
        <strong>{task.title}</strong>
        <small className="meta">{task.id}</small>
        {resultReview}
      </div>
    );
  return (
    <fieldset
      className="extras"
      disabled={busy}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      <legend className="meta">
        {t("以下操作单独保存", "These actions save immediately")}
      </legend>
      {task.deleted ? (
        <p role="status" className="conflict">
          {t(
            "任务已移至回收站。请先恢复任务。",
            "This task is in the trash. Restore it first.",
          )}
        </p>
      ) : pendingList ? (
        <p role="status" className="meta">
          {t("正在更新清单信息…", "Updating list details…")}
          <button
            type="button"
            disabled={readFailed}
            onClick={() => refresh("verify")}
          >
            {t("刷新清单", "Refresh list")}
          </button>
        </p>
      ) : !showTarget && !currentList ? (
        <p className="meta" role="status">
          {t("未归属清单", "Unassigned")}
        </p>
      ) : (
        showTarget && (
          <div role="status" className="conflict">
            <strong>{t("当前任务", "Current task")}</strong> · {task.title} ·{" "}
            {reviewList ?? t("未归属清单", "Unassigned")}
            {review.pending ? (
              <>
                <p>
                  {t(
                    "标题或清单已在其他位置更改。请先核对，再修改步骤、附件、重复规则或生成实例。",
                    "The title or list changed elsewhere. Review this task before editing steps, attachments or its rule, or generating occurrences.",
                  )}
                </p>
                <button
                  key={confirmationKey}
                  type="button"
                  disabled={readFailed}
                  {...guard(
                    () => [confirmationKey],
                    () => {
                      onConfirm();
                      setErr("");
                    },
                  )}
                >
                  {t("确认当前任务", "Confirm current task")}
                </button>
              </>
            ) : (
              <p>
                {t(
                  "已核对。上方的输入保留原样。",
                  "Confirmed. Your entries above are unchanged.",
                )}
              </p>
            )}
          </div>
        )
      )}
      {drafts.pending && drafts.pending !== "copy" && (
        <p role="status">
          {t("正在等待本次操作结果…", "Waiting for the current operation…")}
        </p>
      )}
      {resultReview}
      <details>
        <summary>
          <ListChecks size={17} />
          <span>{t("任务步骤", "Steps")}</span>{" "}
          <small>
            {task.steps?.length
              ? t("已完成 ", "Done ") +
                task.steps.filter((step) => step.completed).length +
                "/" +
                task.steps.length
              : 0}
          </small>
          {stepConflicts.size > 0 && (
            <small>{t("有冲突待处理", "Review conflicts")}</small>
          )}
        </summary>
        <div className="section-body">
          {Array.from(stepConflicts, ([key, { context, choices, labels }]) => (
            <div className="conflict" key={key}>
              {t("步骤冲突", "Step conflict")} ·{" "}
              <span id={key + "-context"}>{context}</span>
              {choices.map((candidate, i) => (
                <div key={i} className="line">
                  <span id={key + "-" + i}>{labels[i]}</span>
                  <button
                    type="button"
                    disabled={blockChanges}
                    aria-describedby={key + "-" + i + " " + key + "-context"}
                    {...guard(
                      () => [
                        confirmationKey,
                        key,
                        context,
                        labels[i],
                        JSON.stringify(choices),
                        JSON.stringify(candidate),
                      ],
                      () =>
                        void run(() =>
                          changeItem("resolve_step", {
                            step_id: key.slice("step.".length),
                            candidate,
                          }),
                        ),
                    )}
                  >
                    {candidate === null
                      ? t("确认移除", "Keep removed")
                      : t("保留此版本", "Keep this version")}
                  </button>
                </div>
              ))}
            </div>
          ))}
          {task.steps?.map((s) => {
            if (task.conflicts?.["step." + s.id]) return null;
            const intent = () => [
              confirmationKey,
              s.id,
              s.title,
              stepHints.get(s.id),
              s.completed,
            ];
            // Press can start on the wrapping label, but only a change of
            // the input itself may commit. Keep native checkbox semantics.
            const { onChange, ...press } = checkbox(
              intent,
              () =>
                void run(() =>
                  changeItem("set_step", {
                    step_id: s.id,
                    completed: !s.completed,
                  }),
                ),
            );
            return (
              <div className="line step-row" key={s.id}>
                <label className="check" {...press}>
                  <ActionCheckbox
                    disabled={blockChanges}
                    checked={s.completed}
                    onChange={onChange}
                  />
                  <span id={"step-label-" + s.id}>
                    {s.title}
                    {stepHints.has(s.id) && (
                      <small> · {stepHints.get(s.id)}</small>
                    )}
                  </span>
                </label>
                <button
                  type="button"
                  className="icon"
                  disabled={blockChanges}
                  aria-label={t("移除步骤", "Remove step")}
                  aria-describedby={"step-label-" + s.id}
                  {...guard(
                    intent,
                    () =>
                      void run(() =>
                        changeItem("remove_step", { step_id: s.id }),
                      ),
                  )}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            );
          })}
          <div className="inline">
            <input
              aria-label={t("步骤名称", "Step title")}
              {...stepInput}
              onChange={(e) => setStep(e.target.value)}
              placeholder={t("添加一个步骤…", "Add a step…")}
            />
            <button
              type="button"
              disabled={blockChanges || !trimName(step)}
              {...guard(
                () => [confirmationKey, step],
                () =>
                  void run(async () => {
                    await changeItem("add_step", { title: step });
                    setStep("");
                  }),
              )}
            >
              {t("添加", "Add")}
            </button>
          </div>
        </div>
      </details>
      <details>
        <summary ref={attachmentSummary}>
          <Paperclip size={17} />
          {t("附件", "Attachments")}{" "}
          <small>{task.attachments?.length || 0}</small>
        </summary>
        <div className="section-body">
          {task.attachments?.map((a) => (
            <div className="attachment-item" key={a.id}>
              <div className="line">
                <span id={"file-label-" + a.id}>
                  <bdi>{a.name}</bdi> <small>{fileSize(a.size)}</small>
                  {fileHints.has(a.id) && (
                    <small> · {fileHints.get(a.id)}</small>
                  )}
                </span>
                <div className="inline">
                  <button
                    type="button"
                    className="icon"
                    disabled={
                      pendingList ||
                      readFailed ||
                      missingAttachments?.includes(a.id)
                    }
                    aria-label={t("保存附件副本", "Save attachment copy")}
                    aria-describedby={"file-label-" + a.id}
                    {...guard(
                      () => [confirmationKey, a.id, a.name, a.sha256],
                      () => void run(() => chooseFile(a), "copy"),
                    )}
                  >
                    <Download size={16} />
                  </button>
                  <button
                    type="button"
                    className="icon"
                    disabled={
                      blockChanges || missingAttachments?.includes(a.id)
                    }
                    aria-label={t("移除附件", "Remove attachment")}
                    aria-describedby={"file-label-" + a.id}
                    {...guard(
                      () => [confirmationKey, a.id, a.name, a.sha256],
                      () =>
                        void run(() =>
                          changeItem("remove_attachment", {
                            attachment_id: a.id,
                          }),
                        ),
                    )}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>
              <details className="technical meta">
                <summary aria-describedby={"file-label-" + a.id}>
                  {t("技术详情", "Technical details")}
                </summary>
                <code>{a.size.toLocaleString()} B</code>
                <code>SHA-256 {a.sha256}</code>
                <code>ID {a.id}</code>
              </details>
            </div>
          ))}
          <button
            type="button"
            disabled={blockChanges}
            {...guard(
              () => [confirmationKey],
              () => void run(() => chooseFile()),
            )}
          >
            {t("选择文件…", "Choose file…")}
          </button>
        </div>
      </details>
      {task.series_id ? (
        <p className="meta">
          {t("重复实例的原计划日期", "Original occurrence date")} ·{" "}
          {task.original_date}
        </p>
      ) : (
        <details>
          <summary>
            <Repeat size={17} />
            <span>{t("重复任务", "Recurrence")}</span>
            {task.recurrence && (
              <small>
                {frequencyLabel(task.recurrence.frequency, t)}
                {task.recurrence.interval > 1 &&
                  t(" · 间隔 ", " · Interval ") + task.recurrence.interval}
                {task.recurrence.timezone !== zone &&
                  " · " + task.recurrence.timezone}
              </small>
            )}
          </summary>
          <fieldset
            ref={ruleFields}
            className="bare section-body"
            disabled={switching}
          >
            <div className="columns">
              <label>
                {t("频率", "Frequency")}
                <select
                  {...frequencyInput}
                  onChange={(e) => editRule({ frequency: e.target.value })}
                >
                  {["daily", "weekly", "monthly", "yearly"].map((id) => (
                    <option key={id} value={id}>
                      {frequencyLabel(id, t)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t("起始日期", "Starts on")}
                <DateInput
                  emptyText={t("请选择日期", "Choose a date")}
                  type="date"
                  {...startInput}
                  aria-invalid={!rule.start}
                  onChange={(e) => editRule({ start: e.target.value })}
                />
              </label>
            </div>
            <div className="columns">
              <label>
                {t("间隔", "Interval")}
                <input
                  type="number"
                  min={1}
                  max={365}
                  aria-invalid={invalidInterval}
                  {...intervalInput}
                  onChange={(e) => editRule({ interval: e.target.value })}
                />
                {invalidInterval && (
                  <span className="meta" role="alert">
                    {t(
                      "请输入 1 到 365 的整数",
                      "Enter a whole number from 1 to 365",
                    )}
                  </span>
                )}
              </label>
              <label>
                {t("结束日期（可选）", "End date (optional)")}
                <DateInput
                  emptyText={t("不限", "No end date")}
                  type="date"
                  // Discard native date segments even if both rules end in a blank.
                  key={draft?.basis ?? shown.basis}
                  {...untilInput}
                  aria-invalid={rule.until === ""}
                  onChange={readUntil}
                  onKeyUp={readUntil}
                  onBlur={readUntil}
                />
              </label>
            </div>
            {invalidDates && (
              <p role="alert" className="meta">
                {!rule.start
                  ? t("请补全起始日期。", "Complete the start date.")
                  : t(
                      "请补全或清空结束日期。",
                      "Complete or clear the end date.",
                    )}
              </p>
            )}
            <ZonePicker
              label={t("规则时区", "Rule time zone")}
              value={rule.timezone}
              onOpen={() => {
                zoneSource.current = draft ?? shown;
              }}
              change={(timezone) =>
                editRule({ timezone }, zoneSource.current ?? undefined)
              }
            />
            <p className="meta">
              {t(
                "保存后的规则不随显示时区改变。选择生成截止日后，点击「生成实例」创建任务。新任务有计划日期，不继承截止要求和提醒。",
                "Saved rules keep their time zone. Choose an end date and click Generate occurrences. Each new task gets a planned date without a due date or reminder.",
              )}
            </p>
            {task.conflicts?.recurrence && (
              <p role="status">
                {t(
                  "重复规则有多个版本。请确认并保存一条规则后再生成。",
                  "Concurrent rules require a decision. Save the intended rule before generating occurrences.",
                )}
              </p>
            )}
            {staleRule && (
              <div>
                <p role="status">
                  {t(
                    "重复规则已更新。载入最新规则后可重新编辑。",
                    "The recurrence rule changed. Load the latest rule to edit it.",
                  )}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setDraft(null);
                    setErr("");
                  }}
                >
                  {t(
                    "放弃草稿并载入最新规则",
                    "Discard draft and load latest rule",
                  )}
                </button>
              </div>
            )}
            <button
              type="button"
              disabled={
                blockChanges || staleRule || invalidInterval || invalidDates
              }
              {...guard(
                () => [confirmationKey, basis, JSON.stringify(rule)],
                () => void run(() => applyRule("set_recurrence")),
              )}
            >
              {t("保存重复规则", "Save recurrence rule")}
            </button>
            {draft && !staleRule && !task.conflicts?.recurrence && (
              <p className="meta">
                {t(
                  "保存重复规则后可生成实例。",
                  "Save the rule before generating occurrences.",
                )}
              </p>
            )}
            <label>
              {t("生成实例至", "Generate occurrences through")}
              <DateInput
                emptyText={t("请选择日期", "Choose a date")}
                type="date"
                {...throughInput}
                aria-invalid={!through}
                onChange={readThrough}
                onKeyUp={readThrough}
                onBlur={readThrough}
              />
            </label>
            {!through && (
              <p role="alert" className="meta">
                {t(
                  "请补全生成截止日。",
                  "Complete the date for generating occurrences.",
                )}
              </p>
            )}
            {pendingList ? null : !currentList ? (
              <p className="meta" role="status">
                {t(
                  "请重新选择清单并保存任务后再生成实例。",
                  "Choose a list and save the task before generating occurrences.",
                )}
              </p>
            ) : staleSource ? (
              <p className="meta" role="status">
                {t(
                  "任务内容已更新。请重新打开任务，核对标题、清单等内容后再生成实例。",
                  "The task changed. Reopen it to review the title, list and other details before generating occurrences.",
                )}
              </p>
            ) : hasDraft && task.recurrence ? (
              <p className="meta" role="status">
                {t(
                  "生成实例将使用已保存的任务内容，不含当前草稿。要使用修改后的内容，请先保存任务。",
                  "Occurrences use the saved task details. Save the task first to include your edits.",
                )}
              </p>
            ) : null}
            <button
              type="button"
              disabled={
                !currentList ||
                blockChanges ||
                staleSource ||
                !through ||
                !!draft ||
                !task.recurrence ||
                !!task.conflicts?.recurrence
              }
              {...guard(
                // Only fields copied to occurrences, the rule and range
                // affect generation. An unrelated step can advance version.
                () => [
                  confirmationKey,
                  basis,
                  through,
                  task.notes,
                  task.priority,
                  ...task.tag_ids,
                ],
                () => void run(() => applyRule("generate_occurrences")),
              )}
            >
              {t("生成实例", "Generate occurrences")}
            </button>
          </fieldset>
        </details>
      )}
      <details onToggle={(e) => setHistoryOpen(e.currentTarget.open)}>
        <summary>
          <History size={17} />
          {t("历史与字段恢复", "History and field recovery")}
        </summary>
        {historyOpen &&
          (!uncertain || (uncertain.phase === "reading" && !readFailed)) && (
            <TaskHistory
              key={task.id + ":" + task.version + ":" + !!uncertain}
              stepLabels={stepConflicts}
              guard={guard}
              directory={directory}
              target={confirmationKey}
              task={task}
              snapshot={snapshot}
              stale={
                staleSource ||
                task.deleted ||
                readFailed ||
                pendingList ||
                !!uncertain
              }
              discardWarning={discardWarning}
              refresh={refresh}
              restore={(
                event_id,
                field,
                value,
                expected_names,
                expected_tags,
              ) =>
                void run(
                  () =>
                    confirmChange(
                      "restore_field",
                      task.version,
                      {
                        event_id,
                        field,
                        expected_names,
                        expected_tags,
                      },
                      value,
                    ),
                  "close",
                  field,
                )
              }
            />
          )}
      </details>
      <OutputResults
        channel={copyChannel}
        returnFocus={() => attachmentSummary.current?.focus()}
      />
      {interruption || (notice && <p role="status">{notice}</p>)}
      {err && (
        <p role="alert" className="error">
          {typeof err === "string" ? err : err(t)}
        </p>
      )}
      {confirmation && discardWarning}
      {confirmation ? (
        <div className="actions">
          <button type="button" onClick={() => setConfirmation(null)}>
            {t("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="danger"
            disabled={pendingList || readFailed || !!uncertain || task.deleted}
            {...guard(
              () => [confirmationKey, confirmation, !!discardWarning],
              () =>
                void run(
                  () => confirmChange("delete_task", confirmation),
                  "close",
                ),
            )}
          >
            {discardWarning
              ? t("放弃草稿并移至回收站", "Discard drafts and move to trash")
              : t("移至回收站", "Move to trash")}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="danger"
          disabled={!!uncertain || task.deleted}
          {...guard(
            () => [confirmationKey, editorVersion],
            () => setConfirmation(editorVersion),
          )}
        >
          <Trash2 size={15} />
          {t("删除任务", "Delete task")}
        </button>
      )}
    </fieldset>
  );
}

function ObservedResult({
  checkOnly,
  state,
  task,
  directory,
  snapshot,
  stepHints,
  fileHints,
}: {
  checkOnly: boolean;
  stepHints: ReadonlyMap<string, string>;
  fileHints: ReadonlyMap<string, string>;
  state: Verification;
  task: Detail;
  directory: EditorLists;
  snapshot: WorkspaceMeta;
}) {
  const t = useText();
  const labels = historyLabels(t);
  const format = useDate(),
    { zone } = useClock(),
    { tags: tagLabels } = useCategoryLabels();
  const checks = [state, ...(state.also ?? [])];
  const actions = new Set(checks.map((c) => c.result.action));
  const fields = new Set(checks.flatMap((c) => (c.field ? [c.field] : [])));
  const hasCategories = fields.has("list_id") || fields.has("tag_ids");
  const categories = useMemo(
    () =>
      hasCategories
        ? {
            lists: new Map(directory.lists.map((l) => [l.id, l])),
            listLabels: directory.listLabels,
            tagLabels,
            tags: new Map(snapshot.tags.map((tag) => [tag.id, tag])),
          }
        : undefined,
    [
      hasCategories,
      directory.lists,
      directory.listLabels,
      tagLabels,
      snapshot.tags,
    ],
  );
  const value = (field: string) =>
    field === "decision"
      ? { state: task.state, completed_at: task.completed_at }
      : field
        ? task[field as keyof Task]
        : null;
  const steps = checks.some(({ result }) => result.action.endsWith("_step"));
  const attachments = checks.some(({ result }) =>
    result.action.endsWith("_attachment"),
  );
  const rule =
    actions.has("set_recurrence") || actions.has("generate_occurrences");
  const describe = (k: string) =>
    scheduleLabel(k, value(k), format, zone, t) ??
    displayValue(k, value(k) ?? null, t, categories);
  const raw = [...fields].filter((k) =>
    [
      "list_id",
      "tag_ids",
      "due",
      "reminder",
      "decision",
      "recurrence",
    ].includes(k),
  );
  if (rule && !fields.has("recurrence")) raw.push("recurrence");
  return (
    <>
      {(task.deleted || checkOnly || actions.has("delete_task")) && (
        <p>
          {task.deleted
            ? t("任务当前在回收站。", "The task is currently in the trash.")
            : t(
                "任务当前不在回收站。",
                "The task is currently outside the trash.",
              )}
        </p>
      )}
      {[...fields].map((field) => (
        <p key={field}>
          {labels[field]} · {t("当前字段值", "Current field value")} ·{" "}
          <bdi className="history-value">{describe(field)}</bdi>
        </p>
      ))}
      {steps && (
        <div>
          {t("当前步骤", "Current steps")} · {task.steps.length}
          {task.steps.map((item) => (
            <p key={item.id}>
              <bdi>{item.title}</bdi>
              {stepHints.has(item.id) && " · " + stepHints.get(item.id)} ·{" "}
              {item.completed ? t("已完成", "Completed") : t("未完成", "Open")}
            </p>
          ))}
        </div>
      )}
      {attachments && (
        <div>
          {t("当前附件", "Current attachments")} · {task.attachments.length}
          {task.attachments.map((item) => (
            <p key={item.id}>
              <bdi className="history-value">{item.name}</bdi> ·{" "}
              {fileSize(item.size)}
              {fileHints.has(item.id) && " · " + fileHints.get(item.id)}
            </p>
          ))}
        </div>
      )}
      {actions.has("generate_occurrences") && (
        <p>
          {t("当前规则的生成进度", "Current rule coverage")} ·{" "}
          {task.generated_through ?? t("没有记录", "Not recorded")}
        </p>
      )}
      {rule && !fields.has("recurrence") && (
        <p>
          {t("当前规则", "Current rule")} · {describe("recurrence")}
        </p>
      )}
      {(steps || attachments || raw.length > 0) && (
        <details className="technical meta">
          <summary>{t("核对详情", "Verification details")}</summary>
          {raw.map((k) => (
            <code key={k}>
              {labels[k]} · {JSON.stringify(value(k) ?? null)}
            </code>
          ))}
          {steps &&
            task.steps.map((item) => (
              <code key={item.id}>
                {item.title} · ID {item.id}
              </code>
            ))}
          {attachments &&
            task.attachments.map((item) => (
              <code key={item.id}>
                {item.name} · {item.size} B · SHA-256 {item.sha256} · ID{" "}
                {item.id}
              </code>
            ))}
        </details>
      )}
      <p>
        {t(
          "本次操作的结果未确认。请核对当前内容，其他设备也可能做过修改。",
          "This action is unconfirmed. Review the current data, which may include edits from another device.",
        )}
      </p>
      {!checkOnly && fields.size > 0 && (
        <p>
          {t(
            "上方输入保留原样。要按当前内容继续编辑，请重新打开任务。",
            "Your entries above are unchanged. Reopen the task to edit the current data.",
          )}
        </p>
      )}
    </>
  );
}
