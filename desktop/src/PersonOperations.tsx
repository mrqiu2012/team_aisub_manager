import React, { useCallback, useState } from "react";
import { usePageData } from "./FinancePages";
import { accountIdentityKey, passwordReviewResults, type Section } from "./inventory";
import type {
  ChecklistItem,
  ChecklistState,
  PersonRecord,
} from "./types";
import { Dialog, Empty, PagedList, Tag, message, time } from "./ui";

const workLabels: Record<string, string> = {
  handover: "交接",
  rotate: "共用账号改密",
  release: "核对停用或回收席位",
  logout: "核对设备退出",
  review: "核对账号或费用",
};
const stateLabels = {
  open: "待处理",
  in_progress: "处理中",
  done: "已完成",
  cancelled: "无需办理",
};

function WorkDialog({
  person,
  work,
  people,
  close,
  saved,
}: {
  person: PersonRecord;
  work: ChecklistItem;
  people: PersonRecord[];
  close: () => void;
  saved: () => Promise<void>;
}) {
  const rotate = work.kind === "rotate";
  const [state, setState] = useState<ChecklistState | "">(rotate ? "" : "done");
  const [receiver, setReceiver] = useState(work.receiverId || 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Dialog title={rotate ? "登记改密结果" : "登记交接进度"} close={() => !busy && close()}>
      <form
        className="accountform"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!state) return;
          setBusy(true);
          setError("");
          try {
            await window.team.recordChecklist(
              person.id,
              work.id,
              state,
              rotate ? 0 : receiver,
            );
            await saved();
          } catch (e) {
            setError(message(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        <p>
          <strong>{workLabels[work.kind] || work.kind}</strong> ·{" "}
          {[work.tool, work.account, work.device, work.subscription]
            .filter(Boolean)
            .join(" / ") || person.name}
        </p>
        <label className="field">
          处理状态
          <select
            aria-label="处理状态"
            value={state}
            required
            onChange={(event) => setState(event.target.value as ChecklistState)}
          >
            {rotate && <option value="" disabled>请选择处理结果</option>}
            <option value="done">{rotate ? passwordReviewResults.done : stateLabels.done}</option>
            {!rotate && <option value="in_progress">{stateLabels.in_progress}</option>}
            <option value="cancelled">{rotate ? passwordReviewResults.cancelled : stateLabels.cancelled}</option>
          </select>
        </label>
        {!rotate && <label className="field">
          接手人员
          <select
            aria-label="接手人员"
            value={receiver}
            onChange={(event) => setReceiver(Number(event.target.value))}
          >
            <option value={0}>未指定</option>
            {people
              .filter((item) => !item.offboarded && item.id !== person.id)
              .map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {item.no}
                </option>
              ))}
          </select>
        </label>}
        <p className="muted">{rotate
          ? "请在服务商平台手动修改密码，完成后登记结果。"
          : "确认实际交接、退出或订阅处理完成后，再登记完成状态。"}</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="entryactions">
          <button
            className="secondary"
            type="button"
            onClick={close}
            disabled={busy}
          >
            取消
          </button>
          <button disabled={busy}>{rotate ? "保存结果" : "保存进度"}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function PersonOperations({
  person,
  people,
  open,
}: {
  person: PersonRecord;
  people: PersonRecord[];
  open: (section: Section, id?: string) => void;
}) {
  const read = useCallback(() => window.team.checklist(person.id), [person.id]);
  const { data, error, refresh } = usePageData(read);
  const [target, setTarget] = useState<ChecklistItem>();
  const [preparing, setPreparing] = useState(false);
  const [prepareError, setPrepareError] = useState("");
  const list = (data || []).filter((row) => row.kind !== "onboard");
  return (
    <>
      <section className="panel personoperation" aria-label="离职交接">
        <div className="sectionhead">
          <h2>离职交接</h2>
          {data && !list.length && (
            <button
              className="secondary"
              disabled={preparing}
              onClick={async () => {
                setPreparing(true);
                setPrepareError("");
                try {
                  await window.team.prepareChecklist(person.id);
                  await refresh();
                } catch (e) {
                  setPrepareError(message(e));
                } finally {
                  setPreparing(false);
                }
              }}
            >
              生成清单
            </button>
          )}
        </div>
        {(error || prepareError) && (
          <p className="error" role="alert">
            {error || prepareError}
          </p>
        )}
        {list.length ? (
          <PagedList items={list} label="人员交接清单">
            {pageRows => (
              <div className="scroll personchecklist">
                <table aria-label="人员交接清单">
                  <thead>
                    <tr>
                      {["事项", "对象", "接手人", "状态", "操作"].map((label) => (
                        <th scope="col" key={label}>
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {pageRows.map((item) => (
                      <tr key={item.id}>
                        <td>
                          <strong>
                            {item.kind === "review" && item.device && !item.account
                              ? "核对未登记的登录账号"
                              : workLabels[item.kind] || item.kind}
                          </strong>
                          {item.assignee && <small>办理人 · {item.assignee}</small>}
                        </td>
                        <td>
                          {item.tool && <div>{item.tool}</div>}
                          {item.account && item.provider && (
                            <div>
                              <button
                                className="textlink"
                                onClick={() =>
                                  open(
                                    "账号",
                                    accountIdentityKey(
                                      item.provider!,
                                      item.account!,
                                    ),
                                  )
                                }
                              >
                                {item.account}
                              </button>
                            </div>
                          )}
                          {item.deviceId && (
                            <div>
                              <button
                                className="textlink"
                                onClick={() => open("设备", String(item.deviceId))}
                              >
                                {item.device}
                              </button>
                            </div>
                          )}
                          {item.subscriptionId && (
                            <button
                              className="textlink"
                              onClick={() =>
                                open("订阅", String(item.subscriptionId))
                              }
                            >
                              {item.subscription}
                            </button>
                          )}
                        </td>
                        <td>{item.receiver || "—"}</td>
                        <td>
                          <Tag
                            tone={
                              item.state === "done"
                                ? "green"
                                : item.state === "open"
                                  ? "amber"
                                  : "neutral"
                            }
                          >
                            {item.kind === "rotate" && (item.state === "done" || item.state === "cancelled")
                              ? passwordReviewResults[item.state] : stateLabels[item.state]}
                          </Tag>
                          {item.closedAt && <small>{time(item.closedAt)}</small>}
                        </td>
                        <td>
                          {!item.closedAt && (
                            <button
                              className="textlink"
                              onClick={() => setTarget(item)}
                            >
                              {item.kind === "rotate" ? "登记结果" : "登记进度"}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </PagedList>
        ) : (
          !error && <Empty>{data ? "暂无事项" : "正在读取清单…"}</Empty>
        )}
      </section>
      {target && (
        <WorkDialog
          person={person}
          work={target}
          people={people}
          close={() => setTarget(undefined)}
          saved={async () => {
            await refresh();
            setTarget(undefined);
          }}
        />
      )}
    </>
  );
}
