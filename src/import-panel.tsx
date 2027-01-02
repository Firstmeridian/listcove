import { useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { checkedAction, Unconfirmed } from "./checked-action";
import { useOperation } from "./operation-state";
import { chooseInput } from "./file-outputs";
import { FileUp } from "lucide-react";
import {
  revealFileResult,
  type FilePanel,
  type Announce,
} from "./file-feedback";
import { call, errorMessage, isRefusal, useText } from "./model";
import { useActivation } from "./activation";
import {
  attachmentProblem,
  preventPickerRepeat,
  pickerFailure,
} from "./file-info";

type Counts = {
  tasks: number;
  groups: number;
  tags: number;
  lists: number;
  completed: number;
  deleted: number;
  attachments: number;
  files: number;
  series_rules: number;
  digest: string;
  warnings: string[];
};

type Empty = { empty_slot: string };
type Choice = { path: string; report: Counts; job?: string };
type Copies = { ids: string[]; tasks: number };
type Job = {
  job_id: string;
  digest: string;
  expired: boolean;
  result: Copies | null;
};

function validCounts(r: Counts) {
  const counts = [
    r?.tasks,
    r?.groups,
    r?.tags,
    r?.lists,
    r?.completed,
    r?.deleted,
    r?.attachments,
    r?.files,
    r?.series_rules,
  ];
  return (
    counts.every((v) => Number.isSafeInteger(v) && v >= 0) &&
    r.completed <= r.tasks &&
    r.deleted <= r.tasks &&
    r.series_rules <= r.tasks &&
    r.files <= r.attachments &&
    r.files > 0 === r.attachments > 0 &&
    (r.tasks > 0 ? r.lists > 0 : r.attachments === 0) &&
    typeof r.digest === "string" &&
    /^[a-f0-9]{64}$/.test(r.digest) &&
    Array.isArray(r.warnings) &&
    r.warnings.every((w) => typeof w === "string")
  );
}

function Preview({ incoming }: { incoming: Choice }) {
  const t = useText();
  const count = (n: number, zh: string, en: string) =>
    n + " " + t(zh, n === 1 ? en : en + "s");
  return (
    <>
      <code className="file-path">{incoming.path}</code>
      <p>
        {count(incoming.report.tasks, "项任务", "task")} ·{" "}
        {count(incoming.report.groups, "个分组", "group")} ·{" "}
        {count(incoming.report.lists, "个清单", "list")} ·{" "}
        {count(incoming.report.tags, "个标签", "tag")}
      </p>
      <p>
        {t(
          `已完成 ${incoming.report.completed} 项`,
          `Completed ${incoming.report.completed}`,
        )}{" "}
        ·{" "}
        {t(
          `回收站 ${incoming.report.deleted} 项`,
          `In trash ${incoming.report.deleted}`,
        )}{" "}
        ·{" "}
        {t(
          `附件 ${incoming.report.attachments} 个（${incoming.report.files} 个独立文件）`,
          `Attachments ${incoming.report.attachments} (${count(incoming.report.files, "个独立文件", "distinct file")})`,
        )}
      </p>
      {incoming.report.series_rules > 0 && (
        <p>
          {t(
            `含 ${incoming.report.series_rules} 条重复规则`,
            `Recurrence rules ${incoming.report.series_rules}`,
          )}
        </p>
      )}
      <p className="meta">
        {t(
          "导入会创建副本，不会覆盖已有任务。副本只保留导出时的内容，不包含冲突版本、历史记录和共享视图。",
          "Importing creates copies without overwriting existing tasks. Copies retain the exported values and omit conflicting versions, history and shared views.",
        )}
      </p>
      {incoming.report.warnings
        .filter((w) => w !== "snapshot_without_history_conflicts_or_views")
        .map((w, index) => (
          <p key={index}>{w}</p>
        ))}
    </>
  );
}

function copies(result: Copies) {
  return (
    Array.isArray(result?.ids) &&
    result.tasks === result.ids.length &&
    result.ids.every((id) => typeof id === "string" && id) &&
    new Set(result.ids).size === result.ids.length
  );
}

function verified(input: Job, job?: string, digest?: string) {
  if (
    typeof input?.job_id !== "string" ||
    !input.job_id ||
    typeof input.digest !== "string" ||
    (job && input.job_id !== job) ||
    !/^[a-f0-9]{64}$/.test(input.digest) ||
    (digest && input.digest !== digest) ||
    typeof input.expired !== "boolean" ||
    (input.result !== null && (input.expired || !copies(input.result)))
  )
    throw Error("invalid_job_receipt");
  return input;
}

// Keyed by workspace and writer. A browser reload needs only the host's
// recovery slot. The source path lives in this panel until it closes.
export function ImportPanel({ owner, refresh, feedback }: FilePanel) {
  const t = useText();
  const [incoming, select] = useState<Choice>();
  const [job, setJob] = useState<Job | null>();
  const [busy, setBusy] = useState<
    boolean | "importing" | "checking" | "preview"
  >(true);
  const [receipt, setReceipt] = useState<"direct" | "checked">();
  const resultText = useRef<HTMLParagraphElement>(null);
  const chooser = useRef<HTMLButtonElement>(null);
  const returnToChooser = useRef(false);
  const [readError, setReadError] = useState(false);
  const [abandon, setAbandon] = useState<"close" | "another">();
  const { guard, interruption } = useActivation();
  const live = useRef(false);
  const generation = useRef(0);
  const slot = useRef<string | undefined>(undefined);
  const transition = useOperation("import/" + owner.expected_workspace_id);
  useLayoutEffect(() => {
    // Loading an old receipt on page entry must not scroll away from export.
    if (job?.result && receipt && resultText.current)
      revealFileResult(resultText.current);
  }, [job, receipt]);
  useLayoutEffect(() => {
    if (busy || !returnToChooser.current) return;
    returnToChooser.current = false;
    if (!incoming && document.activeElement === document.body)
      chooser.current?.focus();
  }, [busy, incoming]);
  function empty(result: Empty) {
    if (typeof result?.empty_slot !== "string" || !result.empty_slot)
      throw Error("invalid_import_slot");
    slot.current = result.empty_slot;
    return null;
  }

  // The job protects file_import retries. Opening or closing that job has
  // no such key. Retire any in-flight transition before another panel can
  // treat an earlier read of the slot as a new decision.
  function changeSlot<T>(
    op: "prepare_import" | "finish_import",
    id: string,
    payload: Record<string, unknown>,
  ) {
    return checkedAction(op, { ...owner, id }, async (ticket) => {
      const result = new Unconfirmed(op, { ...owner, id }, ticket);
      if (!live.current || !feedback.current()) {
        await result.retire();
        throw { kind: "refused", message: "action_not_issued" };
      }
      transition.setUncertain({ phase: "retiring", result });
      try {
        const value = await invoke<T>("dispatch", {
          op,
          input: { ...owner, ...payload },
          ticket,
        });
        if (transition.current().uncertain?.result === result)
          transition.setUncertain();
        return value;
      } catch (error) {
        if (
          isRefusal(error) &&
          transition.current().uncertain?.result === result
        )
          transition.setUncertain();
        throw error;
      }
    });
  }
  const changed = (say: Announce) => {
    generation.current++;
    setBusy(false);
    setJob(undefined);
    select(undefined);
    setAbandon(undefined);
    setReadError(true);
    slot.current = undefined;
    refresh();
    say(
      t(
        "工作区已切换，本次操作未执行。请核对后重试。",
        "Workspace changed. Nothing was applied. Review and try again.",
      ),
      "alert",
      "changed",
    );
  };
  // One request at a time per panel. A keyed read never accepts a
  // different, newer job as the outcome of a previous command.
  async function read(say?: Announce, target?: Job) {
    const seq = ++generation.current;
    setBusy(target ? "checking" : true);
    setAbandon(undefined);
    try {
      const inFlight = transition.current().uncertain;
      if (inFlight) {
        await inFlight.result.retire();
        if (!live.current || generation.current !== seq) return;
        if (transition.current().uncertain === inFlight)
          transition.setUncertain();
      }
      const result = await call<Job | Empty>("check_import", {
        ...owner,
        observe_empty: true,
        ...(target ? { job_id: target.job_id } : {}),
      });
      if (!live.current || generation.current !== seq || !feedback.current())
        return;
      slot.current = undefined;
      const current =
        "empty_slot" in result
          ? !target
            ? empty(result)
            : undefined
          : verified(result, target?.job_id, target?.digest);
      if (current === undefined) throw Error("invalid_job_receipt");
      setJob(current);
      setReceipt(say && current?.result ? "checked" : undefined);
      setReadError(false);
      select((previous) =>
        current && previous?.job === current.job_id && !current.result
          ? previous
          : undefined,
      );
      if (current?.result) {
        refresh();
      } else if (current?.expired) {
        say?.(
          t(
            "上次导入已过期，不能继续。请核对后放弃本次导入。",
            "The last import expired. Review and abandon it before starting another.",
          ),
          "alert",
        );
      } else if (current) {
        say?.(
          t(
            "尚未查到完成记录。请继续上次导入或重新核对。",
            "No completion record yet. Continue the previous import or check again.",
          ),
          "alert",
        );
      } else
        say?.(t("没有待核对的导入。", "There is no pending import to check."));
    } catch (error) {
      if (!live.current || generation.current !== seq) return;
      const message = errorMessage(error);
      setReadError(true);
      if (isRefusal(error) && message === "workspace_changed")
        changed(say ?? feedback.begin("import"));
      else if (
        message === "import_job_changed" ||
        message === "import_job_closed"
      ) {
        setJob(undefined);
        select(undefined);
        say?.(
          t(
            "上次导入已结束或已更换，请核对当前导入。",
            "The previous import ended or changed. Check the current import.",
          ),
          "alert",
        );
      } else
        say?.(
          t(
            "未能读取导入结果，请重新核对。",
            "Could not read the import result. Check again.",
          ),
          "alert",
        );
    } finally {
      if (live.current && generation.current === seq) setBusy(false);
    }
  }
  useLayoutEffect(() => {
    live.current = true;
    if (!feedback.blocked) void read();
    return () => {
      live.current = false;
      generation.current++;
    };
  }, []);

  async function choose(previous?: Job) {
    let say = feedback.begin("import", true);
    setBusy(true);
    setAbandon(undefined);
    try {
      const path = await chooseInput({
        multiple: false,
        filters: [{ name: "ListCove JSON", extensions: ["json"] }],
      }).catch(() => {
        if (live.current && feedback.current()) say(pickerFailure(t), "alert");
        return null;
      });
      if (!path || !live.current || !feedback.current()) return;
      say = feedback.begin("import");
      select(undefined);
      setBusy("preview");
      const report = await call<Counts>("file_preview", { path, ...owner });
      if (!live.current) return;
      if (!validCounts(report)) {
        say(
          t(
            "导入预览信息不完整或不一致，请重新选择文件。",
            "The import preview is incomplete or inconsistent. Choose the file again.",
          ),
          "alert",
        );
        return;
      }
      if (previous && report.digest !== previous.digest) {
        say(
          t(
            "文件内容与上次导入不同。请重选相同内容，或另建副本。",
            "The file differs from the previous import. Choose matching content or make a separate copy.",
          ),
          "alert",
        );
        return;
      }
      select({ path, report, job: previous?.job_id });
    } catch (error) {
      if (!live.current) return;
      const message = errorMessage(error);
      if (isRefusal(error) && message === "workspace_changed") changed(say);
      else if (message.includes("invalid warnings"))
        say(
          t(
            "文件中的 warnings 必须是字符串数组。请修正后重新选择文件。",
            "The warnings field must be an array of strings. Correct the file and choose it again.",
          ),
          "alert",
        );
      else if (message.includes("duplicate_tag"))
        say(
          t(
            "文件中有任务重复引用同一个标签。请修正后重新选择文件。",
            "A task references the same tag more than once. Correct the file and choose it again.",
          ),
          "alert",
        );
      else
        say(
          attachmentProblem(message, t) ||
            (message.includes("JSON exceeds 128 MiB")
              ? t(
                  "文件超过 128 MiB，请选择较小的 JSON 文件。",
                  "Choose a JSON file no larger than 128 MiB.",
                )
              : t(
                  "预览失败，请检查文件格式和读取权限后重新选择。",
                  "Preview failed. Check the format and read permissions, then choose the file again.",
                )),
          "alert",
        );
    } finally {
      setBusy(false);
    }
  }

  async function apply(choice: Choice) {
    if (
      busy ||
      (readError && !job) ||
      job === undefined ||
      job?.result ||
      job?.expired ||
      (job && choice.job !== job.job_id)
    )
      return;
    const say = feedback.begin("import");
    setBusy("importing");
    setAbandon(undefined);
    const {
      path,
      report: { digest },
    } = choice;
    let prepared = job;
    try {
      if (!prepared) {
        prepared = verified(
          await changeSlot<Job>("prepare_import", digest, {
            digest,
            expected_empty: slot.current,
          }),
          undefined,
          digest,
        );
        if (!live.current || !feedback.current()) return;
        setJob(prepared);
        select({ ...choice, job: prepared.job_id });
        if (prepared.expired || prepared.result) {
          select(undefined);
          return;
        }
      }
      const result = await call<Copies>("file_import", {
        ...owner,
        path,
        digest,
        job_id: prepared.job_id,
      });
      if (!copies(result) || result.tasks !== choice.report.tasks)
        throw Error("invalid_import_receipt");
      refresh();
      if (!live.current) return;
      setJob({ ...prepared, result });
      setReceipt("direct");
      setReadError(false);
      select(undefined);
    } catch (error) {
      if (!live.current) return;
      if (isRefusal(error)) {
        if (error.message === "workspace_changed") return changed(say);
        if (
          [
            "import_job_changed",
            "import_job_closed",
            "import_job_expired",
          ].includes(error.message)
        ) {
          select(undefined);
          await read();
          say(
            t(
              "上次导入已变更或过期，本次未执行。请核对后重试。",
              "The import changed or expired. Nothing was applied. Check again.",
            ),
            "alert",
          );
        } else if (!prepared) {
          say(
            t(
              "无法保存导入记录，未发出导入请求。请重试。",
              "Could not record the import. No import was sent. Try again.",
            ),
            "alert",
          );
        } else {
          select(undefined);
          say(
            error.message === "file changed since preview"
              ? t(
                  "预览后文件内容已变化，本次导入未执行。请重选原文件。",
                  "The file changed after preview. Nothing was imported. Reselect the original file.",
                )
              : attachmentProblem(error.message, t) ||
                  t(
                    "本次导入未执行，请核对后重选原文件。",
                    "This import was declined. Check and reselect the original file.",
                  ),
            "alert",
          );
        }
      } else {
        if (!prepared) {
          select(undefined);
          await read();
          say(
            t(
              "导入记录未确认，未发出导入请求。请核对当前导入。",
              "Setup is unconfirmed. No import was sent. Check the current import.",
            ),
            "alert",
          );
        } else {
          await read(say, prepared);
        }
      }
    } finally {
      if (live.current) setBusy(false);
    }
  }
  async function close(prior: Job, another: boolean) {
    const say = feedback.begin("import");
    setBusy(true);
    setAbandon(undefined);
    try {
      const vacancy = await changeSlot<Empty>("finish_import", prior.job_id, {
        job_id: prior.job_id,
        action: prior.result ? "acknowledge" : "abandon",
      });
      if (!live.current) return;
      setJob(empty(vacancy));
      setReadError(false);
      select(undefined);
      returnToChooser.current = true;
      if (another) await choose();
      else if (!prior.result) say(t("已放弃本次导入。", "Import abandoned."));
    } catch (error) {
      if (!live.current) return;
      if (isRefusal(error) && error.message === "workspace_changed")
        return changed(say);
      // Completion or abandonment may already have taken effect. Keep
      // neither the previous acknowledgement nor its file confirmation.
      setJob(undefined);
      select(undefined);
      await read();
      say(
        t(
          "导入状态已更新或未能确认，请核对后重试。",
          "Import status changed or is unconfirmed. Check again.",
        ),
        "alert",
      );
    } finally {
      if (live.current) setBusy(false);
    }
  }

  if (feedback.blocked)
    return (
      <fieldset className="panel section-body">
        <h2>
          <FileUp />
          {t("导入 JSON", "Import JSON")}
        </h2>
        <p className="meta">
          {t(
            "等待重新读取当前工作区。",
            "Waiting for the current workspace to reload.",
          )}
        </p>
        {feedback.show("import")}
      </fieldset>
    );
  const recheck = (
    <button onClick={() => void read(feedback.begin("import"))}>
      {t("核对上次导入", "Check previous import")}
    </button>
  );
  return (
    <fieldset disabled={!!busy} className="panel section-body">
      <h2>
        <FileUp />
        {t("导入 JSON", "Import JSON")}
      </h2>
      {job === null && !readError && (
        <button
          ref={chooser}
          onKeyDown={preventPickerRepeat}
          onClick={() => void choose()}
        >
          {t("选择并预览…", "Choose and preview…")}
        </button>
      )}
      {job === undefined && !readError && (
        <p className="meta">
          {t("正在核对上次导入…", "Checking the last import…")}
        </p>
      )}
      {readError && (
        <p className="error">
          {t(
            "导入状态未确认。请重新核对。",
            "Import status is unconfirmed. Check again.",
          )}
        </p>
      )}
      {(readError || (job && !job.result)) && recheck}
      {job && !(job.result && readError) && (
        <>
          {job.result ? (
            <p ref={resultText} role="status" className="file-result">
              {t(
                (receipt === "direct" ? "已导入 " : "上次已导入 ") +
                  job.result.tasks +
                  " 项任务。",
                (receipt === "direct" ? "Imported " : "Previously imported ") +
                  job.result.tasks +
                  (job.result.tasks === 1 ? " task." : " tasks."),
              )}
            </p>
          ) : (
            <p>
              {job.expired
                ? t(
                    "上次导入已过期。请先核对并放弃上次导入，再另建副本。",
                    "The last import expired. Review and abandon it before making a separate copy.",
                  )
                : t(
                    "上次导入尚未确认。继续上次导入不会重复创建副本。",
                    "The last import is unconfirmed. Continuing it will not duplicate copies.",
                  )}
            </p>
          )}
          <details className="technical meta" key={job.job_id}>
            <summary>{t("导入详情", "Import details")}</summary>
            <p>
              SHA-256 <code>{job.digest}</code>
            </p>
            {job.result && recheck}
          </details>
          <div className="inline wrap">
            {!job.result && !job.expired && (
              <button
                onKeyDown={preventPickerRepeat}
                onClick={() => void choose(job)}
              >
                {t("重选原文件…", "Reselect original file…")}
              </button>
            )}
            {job.result ? (
              <button
                {...guard(
                  () => [job.job_id],
                  () => void close(job, false),
                )}
              >
                {t("完成", "Done")}
              </button>
            ) : (
              <button onClick={() => setAbandon("close")}>
                {t("放弃本次导入", "Abandon this import")}
              </button>
            )}
            <button
              {...guard(
                () => [job.job_id, !!job.result],
                () =>
                  job.result ? void close(job, true) : setAbandon("another"),
              )}
            >
              {job.result
                ? t("再导入一份副本…", "Import another copy…")
                : t("另建副本", "Make a separate copy")}
            </button>
          </div>
          {abandon && !job.result && (
            <div className="section-body">
              <p>
                {t(
                  "放弃后不能继续本次导入，也不会删除已经导入的任务。",
                  "Abandoning ends this import without deleting any imported tasks.",
                )}
              </p>
              <div className="inline wrap">
                <button onClick={() => setAbandon(undefined)}>
                  {t("取消", "Cancel")}
                </button>
                <button
                  {...guard(
                    () => [job.job_id, abandon],
                    () => void close(job, abandon === "another"),
                  )}
                >
                  {abandon === "another"
                    ? t("确认放弃并另建副本", "Abandon and make another copy")
                    : t("确认放弃", "Confirm abandonment")}
                </button>
              </div>
            </div>
          )}
        </>
      )}
      {incoming &&
        (!readError || job) &&
        !abandon &&
        !job?.expired &&
        !job?.result && (
          <div className="section-body">
            <Preview incoming={incoming} />
            <button
              className="primary"
              {...guard(
                () => [incoming.job, incoming.report.digest],
                () => void apply(incoming),
              )}
            >
              {job
                ? t("继续上次导入", "Continue previous import")
                : t("导入为副本", "Import as copies")}
            </button>
          </div>
        )}
      {interruption}
      {typeof busy === "string" && (
        <p role="status" className="meta">
          {busy === "checking"
            ? t("尚未确认结果，正在核对。", "Result unconfirmed. Checking now.")
            : busy === "preview"
              ? t("正在读取文件…", "Reading file…")
              : t("正在导入…", "Importing…")}
        </p>
      )}
      {feedback.show("import")}
    </fieldset>
  );
}
