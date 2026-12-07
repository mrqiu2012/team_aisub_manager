import React, { useCallback, useEffect, useRef, useState } from "react";
import { Plus, RefreshCw } from "lucide-react";
import type {
  AccountActivityInput,
  AccountActivityKind,
  AccountActivityResult,
  AccountActivityTarget,
  DirectorySnapshot,
} from "./types";
import { Dialog, Empty, Field, Pagination, Tag, listPageSize, message, time } from "./ui";

const manualLabels: Record<AccountActivityKind, string> = {
  password_pending: "待更新密码",
  password_updated: "密码已更新",
  manual_login: "登记登录",
  manual_logout: "登记退出",
};
const labels: Record<string, string> = {
  ...manualLabels,
  password_retained: "已核对 · 无需改密",
  created: "创建账号",
  edited: "编辑账号资料",
  retired: "停用账号",
  reactivated: "启用账号",
  detected_login: "检测到登录",
  detected_logout: "检测到退出",
  employee_manual_logout: "员工登记退出",
  admin_claim_confirmed: "管理员确认领用",
  employee_claim_confirmed: "员工确认领用",
  employee_claim_restored: "补记员工领用",
  detected_switch: "检测到切换账号",
  confirmed_use: "确认使用账号",
  member_assigned: "分配使用人",
  member_removed: "结束使用人分配",
  remote_logout_requested: "发起远程退出",
  remote_logout_verified: "远程退出已核验",
  remote_logout_account_changed: "远程退出 · 账号已更换",
  remote_logout_unverified: "远程退出 · 未能核验",
  remote_logout_manual_required: "远程退出 · 需人工处理",
  remote_logout_failed: "远程退出失败",
  subscription_linked: "关联订阅",
  subscription_released: "释放订阅席位",
  subscription_edited: "编辑订阅",
  subscription_posted: "订阅入账",
  renewal_on: "登记自动续费开启",
  renewal_off: "登记自动续费关闭",
  renewal_unknown: "登记续费待确认",
};
const sources = { admin: "管理台", device: "设备检测", employee: "员工端", ledger: "订阅台账" };
const surfaces: Record<string, string> = {
  web: "网页",
  desktop: "客户端",
  cli: "CLI",
};

function ActivityForm({
  resolveAccount,
  close,
  saved,
}: {
  resolveAccount: () => Promise<number>;
  close: () => void;
  saved: (id: number) => Promise<void>;
}) {
  const [directory, setDirectory] = useState<DirectorySnapshot>();
  const [directoryError, setDirectoryError] = useState("");
  const [kind, setKind] = useState<AccountActivityKind>("password_updated");
  const [occurredAt, setOccurredAt] = useState(() => {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
  });
  const [person, setPerson] = useState(0);
  const [device, setDevice] = useState(0);
  const [surface, setSurface] =
    useState<NonNullable<AccountActivityInput["surface"]>>("web");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [operation] = useState(() => crypto.randomUUID());
  const loginEvent = kind === "manual_login" || kind === "manual_logout";
  useEffect(() => {
    let active = true;
    window.team
      .directory()
      .then((data) => {
        if (active) setDirectory(data);
      })
      .catch((e) => {
        if (active) setDirectoryError(message(e));
      });
    return () => {
      active = false;
    };
  }, []);
  return (
    <Dialog title="登记账号事件" close={() => !busy && close()}>
      <form
        className="accountform"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          setError("");
          try {
            const accountId = await resolveAccount();
            await window.team.recordAccountActivity(accountId, {
              operation,
              kind,
              occurredAt: new Date(occurredAt).toISOString(),
              performedBy: person || undefined,
              ...(loginEvent ? { surface, deviceId: device || undefined } : {}),
            });
            await saved(accountId);
          } catch (e) {
            setError(message(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="field">
          事件类型
          <select
            aria-label="事件类型"
            value={kind}
            onChange={(event) =>
              setKind(event.target.value as AccountActivityKind)
            }
          >
            {Object.entries(manualLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <Field
          label="发生时间"
          type="datetime-local"
          required
          value={occurredAt}
          onChange={(event) => setOccurredAt(event.target.value)}
        />
        <label className="field">
          执行人员
          <select
            aria-label="执行人员"
            value={person}
            onChange={(event) => setPerson(Number(event.target.value))}
          >
            <option value={0}>未指定</option>
            {directory?.people.map((item) => (
              <option value={item.id} key={item.id}>
                {item.name} · {item.no}
              </option>
            ))}
          </select>
        </label>
        {loginEvent ? (
          <>
            <label className="field">
              使用入口
              <select
                aria-label="使用入口"
                value={surface}
                onChange={(event) =>
                  setSurface(event.target.value as typeof surface)
                }
              >
                {Object.entries(surfaces).map(([value, label]) => (
                  <option value={value} key={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              设备
              <select
                aria-label="设备"
                value={device}
                onChange={(event) => setDevice(Number(event.target.value))}
              >
                <option value={0}>未指定</option>
                {directory?.devices.map((item) => (
                  <option value={item.id} key={item.id}>
                    {item.label}
                    {item.asset ? ` · ${item.asset}` : ""}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : (
          <p className="muted">在服务商处更新密码后，在此登记完成状态。</p>
        )}
        {directoryError && (
          <p className="error" role="alert">
            人员和设备读取失败 · {directoryError}
          </p>
        )}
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
          <button disabled={busy}>{busy ? "正在登记…" : "保存日志"}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function AccountActivity({
  accountId,
  provider,
  login,
  resolveObserved,
  refreshAccount,
}: AccountActivityTarget & { resolveObserved?: () => Promise<number>; refreshAccount?: () => Promise<void> }) {
  const [data, setData] = useState<AccountActivityResult>();
  const [page, setPage] = useState(1);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const load = useCallback(
    async (page = 1, id = accountId) => {
      const n = ++request.current;
      setBusy(true);
      setError("");
      try {
        const next = await window.team.accountActivity(
          { accountId: id, provider, login },
          (page - 1) * listPageSize,
          listPageSize,
        );
        if (request.current === n) {
          setData(next);
          setPage(page);
        }
      } catch (e) {
        if (request.current === n) setError(message(e));
      } finally {
        if (request.current === n) setBusy(false);
      }
    },
    [accountId, provider, login],
  );
  useEffect(() => {
    void load();
    return () => {
      request.current++;
    };
  }, [load]);
  return (
    <section className="panel accountactivity" aria-label="账号日志">
      <div className="sectionhead">
        <h2>账号日志</h2>
        <div className="actions">
          <button
            className="secondary"
            disabled={busy}
            onClick={() => void load()}
          >
            <RefreshCw size={15} />
            刷新日志
          </button>
          {(accountId > 0 || resolveObserved) && (
            <button onClick={() => setRecording(true)}>
              <Plus size={16} />
              登记事件
            </button>
          )}
        </div>
      </div>
      {data && accountId > 0 && (
        <div className="accountpasswordstate">
          <span>密码状态</span>
          <Tag
            tone={
              data.passwordState === "password_updated"
                ? "green"
                : data.passwordState === "password_pending"
                  ? "amber"
                  : "neutral"
            }
          >
            {data.passwordState ? labels[data.passwordState] : "暂无登记"}
          </Tag>
          {data.passwordAt && <small>{time(data.passwordAt)}</small>}
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {data?.events.length ? (
        <>
          <div
            className="scroll accountactivitytable"
            role="region"
            aria-label="账号日志滚动区域"
            tabIndex={0}
          >
            <table aria-label="账号操作日志">
              <thead>
                <tr>
                  <th scope="col">时间</th>
                  <th scope="col">事件</th>
                  <th scope="col">来源</th>
                  <th scope="col">人员 / 设备</th>
                </tr>
              </thead>
              <tbody>
                {data.events.map((row) => (
                  <tr key={row.key}>
                    <td>
                      <time dateTime={row.at}>{time(row.at)}</time>
                    </td>
                    <td>
                      <strong>{labels[row.kind] || row.kind}</strong>
                      {row.label || row.fields?.length ? (
                        <small>{row.label || row.fields?.join("、")}</small>
                      ) : null}
                    </td>
                    <td>
                      {sources[row.source]}
                      {(row.tool || row.surface) && (
                        <small>
                          {[row.tool, row.surface && surfaces[row.surface]]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      )}
                    </td>
                    <td>
                      {row.person || "—"}
                      {row.device && <small>{row.device}</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        !error && <Empty>{busy ? "正在读取日志…" : "暂无账号事件"}</Empty>
      )}
      {data && (
        <Pagination label="账号日志分页" page={page} pages={Math.ceil(data.total / listPageSize)} disabled={busy}
          change={(next) => void load(next)} />
      )}
      {recording && (
        <ActivityForm
          resolveAccount={resolveObserved ?? (async () => accountId)}
          close={() => setRecording(false)}
          saved={async (id) => {
            if (!accountId) await refreshAccount?.();
            await load(1, id);
            setRecording(false);
          }}
        />
      )}
    </section>
  );
}
