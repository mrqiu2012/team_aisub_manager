import React, { useEffect, useState } from "react";
import { displayPlanLabel } from "./subscriptionPlans";
import type {
  EmployeeChoice,
  EmployeeProfile,
  PersonalAccounts,
} from "./types";
import {
  DateBar,
  Empty,
  Field,
  LoginLayout,
  PagedList,
  Tag,
  message,
  teamDate,
} from "./ui";

const defaultEmployeePassword = "123456";
const demoEmployeeNo = "DEMO-03";

export function EmployeeIdentity({
  ready,
}: {
  ready: (profile: EmployeeProfile) => void;
}) {
  const demo = window.team.launchMode === "demo";
  const [choices, setChoices] = useState<EmployeeChoice[]>();
  const [employeeNo, setEmployeeNo] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [setupAddress, setSetupAddress] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const selected = choices?.find((employee) => employee.no === employeeNo);
  const showDefaultPassword = !selected?.hasPassword;

  useEffect(() => {
    let active = true;
    window.team
      .employeeChoices()
      .then((list) => {
        if (!active) return;
        setChoices(list ?? []);
        const demoEmployee = demo ? list?.find((employee) => employee.no === demoEmployeeNo) : undefined;
        if (demoEmployee) {
          setEmployeeNo(demoEmployee.no);
          setPassword(demoEmployee.hasPassword ? "" : defaultEmployeePassword);
        }
      })
      .catch(async (e) => {
        const address = await window.team.setupAddress().catch(() => null);
        if (active) {
          setError(message(e));
          setSetupAddress(address);
        }
      });
    return () => {
      active = false;
    };
  }, [demo, reload]);

  async function signIn(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !selected) return;
    setBusy(true);
    setError("");
    try {
      const profile = await window.team.employeeSignIn(selected.no, password);
      setPassword("");
      ready(profile);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <LoginLayout title="确认员工身份">
      <form className="panel login" onSubmit={signIn}>
        {demo && <p className="muted">登录后可体验新员工领用账号。</p>}
        <label className="field">
          <span>员工</span>
          <select
            aria-label="员工"
            value={employeeNo}
            required
            disabled={busy || !choices?.length}
            onChange={(event) => {
              const nextNo = event.target.value;
              const next = choices?.find((employee) => employee.no === nextNo);
              setEmployeeNo(nextNo);
              setPassword(
                next && !next.hasPassword ? defaultEmployeePassword : "",
              );
              setError("");
            }}
          >
            <option value="" disabled>
              {choices?.length
                ? "请选择员工"
                : choices
                  ? "暂无在职员工"
                  : error
                    ? "员工列表加载失败"
                    : "正在读取员工…"}
            </option>
            {choices?.map((employee) => (
              <option key={employee.no} value={employee.no}>
                {employee.name} · {employee.no}
              </option>
            ))}
          </select>
        </label>
        <div className="employee-password-field">
          <Field
            label="员工密码"
            aria-describedby={
              showDefaultPassword ? "employee-default-password" : undefined
            }
            autoComplete="current-password"
            type="password"
            required
            disabled={!selected || busy}
            maxLength={128}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          {showDefaultPassword && (
            <small id="employee-default-password">
              默认密码 {defaultEmployeePassword}
            </small>
          )}
        </div>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {!choices && error && setupAddress !== null && (
          <details>
            <summary>设置台账服务地址</summary>
            <Field label="台账服务地址" value={setupAddress} placeholder="https://ledger.example.org"
              disabled={busy} onChange={event => setSetupAddress(event.target.value)} />
            <button type="button" className="secondary" disabled={busy || !setupAddress.trim()} onClick={async () => {
              setBusy(true);
              try {
                await window.team.setServerAddress(setupAddress);
                setError("");
                setReload(previous => previous + 1);
              } catch (e) {
                setError(message(e));
              } finally {
                setBusy(false);
              }
            }}>保存地址并连接</button>
          </details>
        )}
        {!choices && error ? (
          <button
            type="button"
            onClick={() => {
              setError("");
              setReload(reload + 1);
            }}
          >
            重试加载员工
          </button>
        ) : (
          <button disabled={!selected || busy}>
            {busy ? "登录中…" : "登录员工端"}
          </button>
        )}
      </form>
    </LoginLayout>
  );
}

export function EmployeeAccounts({ profile }: { profile: EmployeeProfile }) {
  const [data, setData] = useState<PersonalAccounts | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    async function refresh() {
      try {
        const result = await window.team.employeeAccounts();
        if (active) {
          setData(result);
          setError("");
        }
      } catch (e) {
        if (active) {
          setData(null);
          setError(message(e));
        }
      }
    }
    void refresh();
    const timer = setInterval(refresh, 15_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [profile.id]);
  return (
    <>
      <DateBar />
      <header>
        <h1>我的账号</h1>
      </header>
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : !data ? (
        <Empty>正在读取本人账号…</Empty>
      ) : data.accounts?.length ? (
        <PagedList items={data.accounts} label="本人账号列表" key={profile.id}>
          {pageRows => (
            <div className="employee-accounts-table scroll" role="region" aria-label="本人账号表格" tabIndex={0}>
              <table aria-label="本人账号列表">
                <thead>
                  <tr>
                    {[
                      "账号",
                      "厂商",
                      "工具",
                      "套餐",
                      "订阅时间",
                      "到期时间",
                      "剩余天数",
                      "登录设备",
                    ].map((label) => (
                      <th key={label} scope="col">
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((row) => {
                    const days = row.expiry
                      ? (Date.parse(row.expiry) - Date.parse(teamDate())) /
                        86_400_000
                      : null;
                    return (
                      <tr key={JSON.stringify([row.provider, row.login])}>
                        <td>{row.login}</td>
                        <td>{row.provider}</td>
                        <td>{row.tool || "—"}</td>
                        <td>{displayPlanLabel(row.provider, row.plan)}</td>
                        <td>{row.purchased || "未登记"}</td>
                        <td>{row.expiry || "未登记"}</td>
                        <td>
                          {days === null ? (
                            "—"
                          ) : days < 0 ? (
                            <Tag tone="amber">已过期 {-days} 天</Tag>
                          ) : days === 0 ? (
                            <Tag tone="amber">今天到期</Tag>
                          ) : (
                            `${days} 天`
                          )}
                        </td>
                        <td>
                          {row.devices.length
                            ? row.devices.map((name) => (
                                <div key={name}>{name}</div>
                              ))
                            : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PagedList>
      ) : (
        <Empty>暂无已分配的本人账号</Empty>
      )}
    </>
  );
}
