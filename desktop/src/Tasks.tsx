import React, { useEffect, useState } from "react";
import {
  CalendarClock,
  ClipboardList,
  Copy,
  RefreshCw,
  UserRoundMinus,
  Armchair,
  LogOut,
  KeyRound,
  UserRoundPlus,
} from "lucide-react";
import { Select } from "./AccountPages";
import { FinanceDialog, usePageData } from "./FinancePages";
import { accountSubscriptionShortcut, accountIdentityKey, passwordReviewResults, type Section } from "./inventory";
import type { SubscriptionTask, TaskKind, TaskResolution } from "./types";
import { Empty, PagedList, Field, SymbolBox, Tag, time } from "./ui";

const categories = {
  expiry: { label: "3 天内到期", icon: CalendarClock },
  missing_subscription: { label: "待完善订阅", icon: ClipboardList },
  idle: { label: "闲置账号", icon: Armchair },
  duplicate: { label: "疑似重复购买", icon: Copy },
  offboard: { label: "离职后支出或续费", icon: UserRoundMinus },
  cleanup: { label: "待退出账号", icon: LogOut },
  rotate: { label: "共用账号改密", icon: KeyRound },
  onboard: { label: "待开账号", icon: UserRoundPlus },
};
type TaskCategory = keyof typeof categories;
const categoryKeys = Object.keys(categories) as TaskCategory[];
const categoryFor = (kind: TaskKind): TaskCategory => kind === "offboard_logout" ? "cleanup" : kind;
const resolutions = { done: "已完成处理", cancelled: "已核实保留" };
const onboardingResults = { done: "已开通", cancelled: "无需开通" };
const readTasks = () => window.team.tasks();

function ResolveDialog({
  task,
  close,
  saved,
}: {
  task: SubscriptionTask;
  close: () => void;
  saved: () => Promise<void>;
}) {
  const rotate = task.kind === "rotate";
  const onboard = task.kind === "onboard";
  const explicitResult = rotate || onboard;
  const [state, setState] = useState<TaskResolution | "">(explicitResult ? "" : "done");
  const [note, setNote] = useState("");
  const results = rotate ? passwordReviewResults : onboard ? onboardingResults : resolutions;
  if (task.kind === "offboard_logout") {
    return (
      <FinanceDialog
        title="确认手动退出"
        label="确认已退出"
        close={close}
        save={async () => {
          await window.team.resolveTask({ key: task.key, state: "done", note: "", confirmedLogout: true });
          await saved();
        }}
      >
        <div>
          <p>设备 · {task.device}</p>
          <p>账号 · {task.label}</p>
          <p>离职人员 · {task.person}</p>
        </div>
        <p className="muted">{task.reason}。请在设备上核对所列账号，手动退出后再确认结果。</p>
      </FinanceDialog>
    );
  }
  return (
    <FinanceDialog
      title="处理待办"
      label="保存结果"
      close={close}
      save={async () => {
        if (!state) throw new Error("请选择处理结果");
        await window.team.resolveTask({ key: task.key, state, note });
        await saved();
      }}
    >
      <p>
        <strong>{task.label}</strong> · {onboard ? task.person : categories[categoryFor(task.kind)].label}
      </p>
      <p className="muted">{task.reason}</p>
      <Select
        label="处理结果"
        value={state}
        required
        onChange={(event) => setState(event.target.value as TaskResolution)}
      >
        {explicitResult && <option value="" disabled>请选择处理结果</option>}
        {Object.entries(results).filter(([value]) => task.kind !== "cleanup" || value === "done").map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </Select>
      {rotate && <p className="muted">请在服务商平台手动修改密码，完成后登记结果。</p>}
      {onboard && <p className="muted">分配已有对应套餐的账号后，待办会自动完成。</p>}
      {!explicitResult && <Field
        label="处理说明"
        value={note}
        maxLength={300}
        required
        onChange={(event) => setNote(event.target.value)}
      />}
    </FinanceDialog>
  );
}

export function useTaskList(enabled: boolean) {
  const { data, error, refresh } = usePageData(readTasks, enabled);
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
  }, [enabled, refresh]);
  return { data, error, refresh, pending: (data ?? []).filter(task => !task.state) };
}

export function TasksPage({
  open,
  list,
}: {
  open: (section: Section, id?: string, subscriptionTaskPlan?: string | null) => void;
  list: ReturnType<typeof useTaskList>;
}) {
  const { data, error, refresh } = list;
  const [category, setCategory] = useState<TaskCategory>();
  const [history, setHistory] = useState(false);
  const [target, setTarget] = useState<SubscriptionTask>();
  const tasks = data || [];
  const pending = tasks.filter(t => !t.state);
  const exitTasks = category === "cleanup";
  const visible = tasks.filter(
    (task) => Boolean(task.state) === history && (!category || categoryFor(task.kind) === category),
  );
  function showHistory(next: boolean) {
    setHistory(next);
    if (!exitTasks && category !== "onboard") setCategory(undefined);
  }

  return (
    <>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="taskmetrics" role="group" aria-label="待办类型">
        {categoryKeys.map((type) => (
          <button
            className="panel taskmetric"
            key={type}
            aria-pressed={category === type}
            onClick={() => {
              setHistory(false);
              setCategory(category === type ? undefined : type);
            }}
          >
            <SymbolBox icon={categories[type].icon} />
            <span>
              {categories[type].label}
              <strong>
                {data
                  ? pending.filter((task) => categoryFor(task.kind) === type).length
                  : "—"}
              </strong>
            </span>
          </button>
        ))}
      </div>
      <div className="tasktoolbar">
        <div className="dimension" role="group" aria-label="处理状态">
          <button aria-pressed={!history} onClick={() => showHistory(false)}>
            待处理
          </button>
          <button aria-pressed={history} onClick={() => showHistory(true)}>
            已处理
          </button>
        </div>
        {category && (
          <button className="textlink" onClick={() => setCategory(undefined)}>
            查看全部类型
          </button>
        )}
        <span className="muted">{data && `共 ${visible.length} 条`}</span>
        <button className="secondary" onClick={() => void refresh()}>
          <RefreshCw size={15} />
          刷新
        </button>
      </div>
      {!data ? (
        <Empty>{error ? "暂未获取待办事项" : "正在读取待办事项…"}</Empty>
      ) : !visible.length ? (
        <Empty>{history ? "暂无处理记录" : "暂无待处理事项"}</Empty>
      ) : (
        <PagedList items={visible} label="待办事项列表" key={JSON.stringify([history, category])}>
          {pageRows => (
            <div
              className={`directorytable tasktable scroll${exitTasks ? " tasktable-exit" : ""}`}
              role="region"
              aria-label="待办事项滚动区域"
              tabIndex={0}
            >
              <table aria-label="待办事项列表">
                <thead>
                  <tr>
                    <th scope="col">{exitTasks ? "设备" : "类型"}</th>
                    <th scope="col">{exitTasks ? "账号" : "关联对象"}</th>
                    {exitTasks && <th scope="col">离职人员</th>}
                    <th scope="col">{history ? "处理结果" : "触发原因"}</th>
                    <th scope="col">{history ? "处理时间" : category === "expiry" ? "到期日" : "相关时间"}</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((task) => (
                    <tr key={task.key}>
                      <td>{exitTasks ? (
                        <button className="textlink" onClick={() => open("设备", String(task.deviceId))}>
                          {task.device}
                        </button>
                      ) : categories[categoryFor(task.kind)].label}</td>
                      <td>
                        <button
                          className="textlink"
                          onClick={() => {
                            if (task.kind === "missing_subscription" || task.kind === "offboard_logout" || exitTasks) open("账号", accountIdentityKey(task.provider, task.label));
                            else if (task.kind === "onboard") open("人员", String(task.personId));
                            else if (task.deviceId) open("设备", String(task.deviceId));
                            else if (task.accountId) open("账号", accountIdentityKey(task.provider, task.label));
                            else open("订阅", String(task.subscriptionId));
                          }}
                        >
                          {task.label}
                        </button>
                        <small>{(exitTasks ? [task.provider] : [task.provider, task.device, task.person]).filter(Boolean).join(" · ")}</small>
                        {task.assignee && <small>处理人 {task.assignee}</small>}
                        {task.kind === "onboard" && task.accountId && task.relatedLabel && (
                          <button
                            className="textlink taskrelated"
                            onClick={() => open("账号", accountIdentityKey(task.provider, task.relatedLabel!))}
                          >
                            {task.relatedLabel}
                          </button>
                        )}
                        {task.relatedId && (
                          <button
                            className="textlink taskrelated"
                            onClick={() => open("订阅", String(task.relatedId))}
                          >
                            {task.relatedLabel}
                          </button>
                        )}
                      </td>
                      {exitTasks && (
                        <td>
                          {task.personId ? <button className="textlink" onClick={() => open("人员", String(task.personId))}>
                            {task.person}
                          </button> : "—"}
                        </td>
                      )}
                      <td>
                        {task.state ? (
                          <>
                            <Tag tone={task.state === "done" ? "green" : "neutral"}>
                              {task.kind === "offboard_logout" && task.state === "done"
                                ? task.note || resolutions.done
                                : (task.kind === "rotate" ? passwordReviewResults
                                  : task.kind === "onboard" ? onboardingResults : resolutions)[task.state]}
                            </Tag>
                            {task.kind === "rotate" && <small>{task.reason}</small>}
                            {task.note && (task.kind !== "offboard_logout" || task.state !== "done") && <small>{task.note}</small>}
                          </>
                        ) : (
                          task.reason
                        )}
                      </td>
                      <td>{history ? time(task.closedAt) : task.expiry || "—"}</td>
                      <td>
                        {task.state ? (
                          "—"
                        ) : task.kind === "missing_subscription" ? (
                          <button className="textlink" onClick={() => open(
                            "账号",
                            accountSubscriptionShortcut + (task.accountId ? "registered:" + task.accountId : accountIdentityKey(task.provider, task.label)),
                            task.detectedPlan ?? null,
                          )}>
                            补录订阅
                          </button>
                        ) : (
                          <button
                            className="textlink"
                            onClick={() => setTarget(task)}
                          >
                            {task.kind === "offboard_logout" ? "手动退出确认" : task.kind === "onboard" ? "手动处理" : "处理"}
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
      )}
      {target && (
        <ResolveDialog
          task={target}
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
