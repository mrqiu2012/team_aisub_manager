import React, { useEffect, useRef, useState } from "react";
import { Usage } from "./Ledger";
import { deviceKey, group, type Section } from "./inventory";
import type { DeviceLogoutIdentity, DeviceLogoutStatus, InventoryRow } from "./types";
import { Dialog, PagedList, Tag, message, time } from "./ui";

const labels: Record<DeviceLogoutStatus["status"], string> = {
  queued: "待执行",
  running: "执行中",
  verified: "已退出",
  account_changed: "账号已更换",
  unverified: "未能核验",
  manual_required: "需人工处理",
  failed: "退出失败",
  expired: "任务已过期",
  custody_changed: "设备已移交",
  device_inactive: "设备无法执行",
  cancelled: "任务已取消",
};
const pending = (row: DeviceLogoutStatus) => row.status === "queued" || row.status === "running";

export function RemoteLogout({
  target,
  rows,
  open,
  onUpdate,
}: {
  target: DeviceLogoutIdentity;
  rows: InventoryRow[];
  open: (section: Section, id?: string) => void;
  onUpdate: () => void;
}) {
  const [statuses, setStatuses] = useState<DeviceLogoutStatus[]>([]);
  const [choice, setChoice] = useState<{ device: InventoryRow; operation: string }>();
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const signature = useRef("");
  const update = useRef(onUpdate);
  update.current = onUpdate;
  const { provider, login } = target;

  async function read() {
    return window.team.deviceLogouts({ provider, login });
  }
  function show(next: DeviceLogoutStatus[]) {
    const key = next.map(row => [row.id, row.installId, row.status].join(":")).join("|");
    if (signature.current !== key) {
      signature.current = key;
      setStatuses(next);
      update.current();
    }
    setError("");
  }
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await read();
        if (active) show(next);
      } catch (e) {
        if (active) setError(message(e));
      } finally {
        if (active) timer = setTimeout(poll, 3000);
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [provider, login]);

  const devices = group(rows.filter(row => row.DeviceID && !row.InactiveBinding &&
    row.Status === "signed_in" && (row.Tool === "Codex CLI" || row.Tool === "Claude Code")), deviceKey);
  const results = new Map<string, DeviceLogoutStatus[]>();
  for (const row of statuses) {
    const entries = results.get(row.deviceId);
    if (entries) entries.push(row);
    else results.set(row.deviceId, [row]);
  }
  return (
    <section className="panel">
      <h2>设备使用记录</h2>
      <Usage rows={rows} open={open} actions={(row) => {
        if (devices.get(deviceKey(row))?.[0] !== row) return null;
        const active = results.get(deviceKey(row))?.some(pending);
        return (
          <button className="secondary" disabled={active} onClick={() => {
            setSubmitError("");
            setChoice({ device: row, operation: crypto.randomUUID() });
          }}>
            远程退出
          </button>
        );
      }} />
      {error && <p role="alert" className="error">退出状态读取失败 · {error}</p>}
      {!!statuses.length && (
        <PagedList items={[...results]} label={"远程退出记录"}>
          {pageRows => (
            <div className="scroll">
              <table aria-label="远程退出记录">
                <thead><tr><th>目标设备</th><th>发起时间</th><th>退出状态</th></tr></thead>
                <tbody>
                  {pageRows.map(([id, entries]) => {
                    const states = [...new Set(entries.map(row => row.status))];
                    return <tr key={id}>
                      <td><button className="textlink" onClick={() => open("设备", id)}>{entries[0].device}</button></td>
                      <td>{time(entries[0].requestedAt)}</td>
                      <td>{states.map(state => <Tag key={state} tone={state === "verified" ? "green" : "amber"}>{labels[state]}</Tag>)}</td>
                    </tr>;
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PagedList>
      )}
      {choice && (
        <Dialog title="远程退出账号" close={() => !submitting && setChoice(undefined)}>
          <form className="accountform" onSubmit={async (event) => {
            event.preventDefault();
            if (submitting) return;
            setSubmitting(true);
            setSubmitError("");
            try {
              await window.team.requestDeviceLogout({ provider, login, deviceId: Number(choice.device.DeviceID), operation: choice.operation });
              setChoice(undefined);
              await read().then(show).catch(e => setError(message(e)));
            } catch (e) {
              setSubmitError(message(e));
            } finally {
              setSubmitting(false);
            }
          }}>
            <div>
              <strong>{choice.device.Host}</strong>
              <p>{login}</p>
              <p className="muted">员工端会在这台设备上退出此账号的受支持入口。正在运行的 Codex 桌面端可能会关闭。</p>
            </div>
            {submitError && <p className="error" role="alert">{submitError}</p>}
            <div className="entryactions">
              <button type="button" className="secondary" disabled={submitting} onClick={() => setChoice(undefined)}>取消</button>
              <button disabled={submitting}>{submitting ? "正在提交…" : "确认远程退出"}</button>
            </div>
          </form>
        </Dialog>
      )}
    </section>
  );
}
