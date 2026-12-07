import React, { useEffect, useRef, useState } from "react";
import { Check, CheckCheck, Copy, Laptop, LogIn, LogOut, RefreshCw } from "lucide-react";
import type { AccountProduct, DeviceState, DeviceSubscriptionDates, EmployeePage, EmployeeProfile, Observation } from "./types";
import { EmployeeAccounts, EmployeeIdentity } from "./EmployeeIdentity";
import { isAssignedEmployeeAccount, productProviders } from "./inventory";
import { displayPlanLabel } from "./subscriptionPlans";
import {
  DateBar,
  Dialog,
  Empty,
  message,
  StatusTag,
  SymbolBox,
  Tag,
  teamDate,
  time,
  PagedList,
} from "./ui";
import "./employee.css";

const products = {
  codex: { name: "Codex", icon: new URL("./assets/codex.png", import.meta.url).href },
  claude: { name: "Claude", icon: new URL("./assets/claude.png", import.meta.url).href },
  cursor: { name: "Grok Build", icon: new URL("./assets/providers/cursor.svg", import.meta.url).href },
  antigravity: { name: "Antigravity", icon: new URL("./assets/providers/google-color.svg", import.meta.url).href },
};
const productList = Object.keys(products) as AccountProduct[];
const logoutInstructions: Record<AccountProduct, string> = {
  codex: "在 Codex 客户端的账号菜单中选择退出。如果也使用命令行，在终端运行 codex logout。",
  claude: "在 Claude 桌面端的账号菜单中选择退出。如果也使用 Claude Code，在终端运行 claude auth logout。",
  cursor: "在 Grok Build 桌面端的账号菜单中选择退出。如果也使用命令行，运行 grok logout 或 cursor-agent logout。",
  antigravity: "在 Antigravity 桌面端的账号菜单中选择退出。如果也使用命令行，在 agy 中输入 /logout。",
};
const quotaPercent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });

function loginTitle(tool: AccountProduct) {
  return `登录 ${tool === "claude" ? "Claude Code" : products[tool].name}`;
}

function LoginCommand({ command }: { command: string }) {
  const [feedback, setFeedback] = useState<"copied" | "failed">();
  useEffect(() => {
    if (feedback !== "copied") return;
    const timer = setTimeout(() => setFeedback(undefined), 2000);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setFeedback("copied");
    } catch {
      setFeedback("failed");
    }
  }
  return <>
    <div className="product-login-copy-row">
      <code className="product-login-command">{command}</code>
      <button className="secondary product-login-copy" type="button" aria-label={`复制 ${command}`} onClick={copy}>
        {feedback === "copied" ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
        <span aria-live="polite">{feedback === "copied" ? "已复制" : "复制"}</span>
      </button>
    </div>
    {feedback === "failed" && <small role="alert">复制失败，请选中命令手动复制。</small>}
  </>;
}

function LoginInstructions({ tool, installClaude }: { tool: AccountProduct; installClaude: boolean }) {
  switch (tool) {
    case "codex":
      return <>
        <section className="product-login-method">
          <h3>桌面端</h3>
          <p>打开 Codex，选择使用 ChatGPT 账号登录，并在浏览器中完成授权。</p>
        </section>
        <section className="product-login-method">
          <h3>命令行</h3>
          <p>在终端运行命令，再用 ChatGPT 账号登录。</p>
          <LoginCommand command="codex login" />
        </section>
      </>;
    case "claude":
      return <>
        {installClaude && <p>请先安装 Claude Code。</p>}
        <section className="product-login-method">
          <h3>使用 Claude 订阅</h3>
          <p>需要订阅包含 Claude Code 的套餐，例如 Pro、Max 或 Ultra。在终端运行命令，再按浏览器提示授权。</p>
          <LoginCommand command="claude auth login" />
        </section>
        <section className="product-login-method">
          <h3>使用 Anthropic Console</h3>
          <p>按 API 用量付费。在终端运行命令，再登录 Console 账号。</p>
          <LoginCommand command="claude auth login --console" />
        </section>
      </>;
    case "cursor":
      return <>
        <section className="product-login-method">
          <h3>桌面端</h3>
          <p>打开 Grok Build 桌面端，按登录提示在浏览器中登录账号。</p>
        </section>
        <section className="product-login-method">
          <h3>命令行</h3>
          <p>在终端运行命令，首次启动会引导浏览器登录。</p>
          <LoginCommand command="grok" />
        </section>
      </>;
    case "antigravity":
      return <>
        <section className="product-login-method">
          <h3>桌面端</h3>
          <p>打开 Antigravity，点击「登录」，在浏览器中使用 Google 账号授权。公司使用 Gemini Enterprise 时，选择企业登录。</p>
        </section>
        <section className="product-login-method">
          <h3>命令行</h3>
          <p>在终端运行命令，选择登录方式并按浏览器提示授权。</p>
          <LoginCommand command="agy" />
        </section>
      </>;
  }
}

function SubscriptionDates({ dates }: { dates?: DeviceSubscriptionDates }) {
  return (
    <dl className="reportdates" aria-label="订阅日期">
      <div>
        <dt>订阅时间</dt>
        <dd>
          {dates?.purchased ? (
            <time dateTime={dates.purchased}>{dates.purchased}</time>
          ) : (
            "未登记"
          )}
        </dd>
      </div>
      <div>
        <dt>到期时间</dt>
        <dd>
          {dates?.expiry ? (
            <time dateTime={dates.expiry}>{dates.expiry}</time>
          ) : (
            "未登记"
          )}
        </dd>
      </div>
    </dl>
  );
}

function RemainingDays({ expiry }: { expiry?: string | null }) {
  const days = expiry
    ? (Date.parse(expiry) - Date.parse(teamDate())) / 86400000
    : null;
  return (
    <>
      <small>剩余天数</small>
      {days === null ? (
        <span>—</span>
      ) : (
        <Tag tone={days <= 3 ? "amber" : "neutral"}>
          {days < 0
            ? `已过期 ${-days} 天`
            : days === 0
              ? "今天到期"
              : `${days} 天`}
        </Tag>
      )}
    </>
  );
}

export function Employee({ page, open }: { page: EmployeePage; open: (page: EmployeePage) => void }) {
  const [state, setState] = useState<DeviceState>(),
    [working, setWorking] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [profile, setProfile] = useState<EmployeeProfile | null>(),
    [logout, setLogout] = useState<Observation>(),
    [manualLogout, setManualLogout] = useState(false),
    [logoutHint, setLogoutHint] = useState(""),
    [loginHelp, setLoginHelp] = useState<AccountProduct>();
  const revision = useRef(0);
  useEffect(() => {
    let live = true;
    async function read() {
      try {
        const s = await window.team.state();
        if (live) setState(s);
      } catch (e) {
        if (live) setError(message(e));
      }
    }
    void window.team.startReporting().catch((error) => {
      if (live) setError(message(error));
    });
    void read();
    const timer = setInterval(read, 1200);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    let live = true;
    async function refresh() {
      const current = revision.current;
      try {
        const verified = await window.team.employeeProfile();
        if (live && current === revision.current) setProfile(verified);
      } catch (error) {
        if (live && current === revision.current) {
          setProfile(previous => previous ?? null);
          setError(message(error));
        }
      }
    }
    void refresh();
    const timer = setInterval(refresh, 8000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  async function run(label: string, fn: () => Promise<void>) {
    setWorking(label);
    setError("");
    setNotice("");
    try {
      await fn();
      setState(await window.team.state());
      setProfile(await window.team.employeeProfile());
    } catch (e) {
      setError(message(e));
    } finally {
      setWorking("");
    }
  }
  const busy = !!working || !!state?.busy;
  const reports = state?.reports || [];
  const loginReport = reports.find(report => report.tool === loginHelp);
  const confirmedLogin = loginReport?.status === "signed_in" && !!loginReport.login &&
    (loginHelp !== "claude" || !loginReport.cachedIdentity);
  useEffect(() => {
    if (confirmedLogin) setLoginHelp(undefined);
  }, [confirmedLogin]);
  const logoutReport = reports.find(report => report.tool === logout?.tool);
  useEffect(() => {
    if (!manualLogout || working || logoutReport?.status !== "signed_out") return;
    setLogout(undefined);
    setNotice(logoutReport.manualLogout ? "已登记手动退出。" : "已检测到退出，设备状态已更新。");
  }, [logoutReport, manualLogout, working]);
  if (profile === undefined) return <Empty>正在读取员工身份…</Empty>;
  if (!profile) return <EmployeeIdentity ready={verified => {
    revision.current++;
    setProfile(verified);
    setError("");
    open("我的设备");
  }} />;
  if (page === "我的账号") return <EmployeeAccounts key={profile.id} profile={profile} />;
  if (page === "个人信息") return (
    <>
      <DateBar />
      <header><h1>个人信息</h1></header>
      <section className="panel employee-identity">
        <div className="sectionhead"><h2>{profile.name}</h2><Tag tone="green">身份已确认</Tag></div>
        <dl><div><dt>工号</dt><dd>{profile.no}</dd></div><div><dt>岗位</dt><dd>{profile.job || "—"}</dd></div></dl>
        <div className="entryactions">
          {(["退出员工身份", "更换员工身份"] as const).map(label => <button key={label}
            className={label === "退出员工身份" ? "secondary" : undefined} disabled={!!working}
            onClick={() => {
              revision.current++;
              setProfile(null);
              setLogout(undefined);
              setNotice("");
              void window.team.employeeLeave();
            }}>{label}</button>)}
        </div>
      </section>
    </>
  );
  const matchesDevice = profile.device !== "review";
  return (
    <>
      <DateBar />
      <header>
        <h1>我的设备</h1>
        {state && (
          <button
            className="secondary"
            disabled={busy}
            onClick={() => run("scan", () => window.team.scan())}
          >
            <RefreshCw size={16} />
            {busy ? "处理中…" : "重新检测并同步"}
          </button>
        )}
      </header>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {notice && <p role="status" className="notice">{notice}</p>}
      {!state ? (
        <Empty>正在读取设备信息…</Empty>
      ) : (
        <>
          <section className="devicebanner">
            <Laptop size={51} strokeWidth={1.3} />
            <div className="grow">
              <h2>{state.host}</h2>
              <p>
                {state.system} · 系统用户 {state.userLabel}
                {profile.device === "mine" && " · " + profile.name}
              </p>
            </div>
            <Tag
              tone={
                state.pending ? "amber" : state.lastSync ? "green" : "neutral"
              }
            >
              {state.pending
                ? "待同步"
                : state.lastSync
                  ? "已同步"
                  : busy
                    ? "正在检测"
                    : "待上报"}
            </Tag>
            <div>
              <small>最近成功同步</small>
              {time(state.lastSync)}
            </div>
          </section>
          {profile.device === "review" && (
            <p className="notice" role="status">本机需管理员核对领用关系，请联系管理员处理设备移交。</p>
          )}
          {state.issue && (
            <p role="status" className="notice">
              {state.issue}
            </p>
          )}
          <div className="sectionhead">
            <h2>本机账号检测</h2>
            {!!reports.length && <span className="muted">{productList.length} 个产品</span>}
          </div>
          {reports.length ? (
            <div className="reportcards">
              {productList.map((tool) => {
                const r = reports.find(report => report.tool === tool);
                const blocked = !matchesDevice || (r && state.blockedReports?.includes(r.eventID));
                const signedIn = r?.status === "signed_in" && !!r.login;
                const showLogin = !blocked && (!signedIn || !!r.claudeCodeLogin);
                const canLogout = r && profile.device === "mine" && (signedIn || !!r.localAccountId);
                const confirming = working === `confirm:${r?.eventID}`;
                const grokCached = tool === "cursor" && r?.cachedIdentity;
                const reported = r && state.reportedAccountIds?.includes(r.eventID);
                const assigned = !!r && isAssignedEmployeeAccount(profile, r);
                const registered = r && state.registeredAccountIds?.includes(r.eventID);
                const approved = r && state.approvedAccountIds?.includes(r.eventID);
                const sameCustody = !!profile.custodyId && r?.custodyID === profile.custodyId;
                const confirmed = sameCustody && !!r?.confirmedAt;
                const dates = r && sameCustody ? state.subscriptions?.find(
                  (item) =>
                    item.eventId === r.eventID &&
                    (item.purchased || item.expiry),
                ) : undefined;
                return (
                  <article key={tool} className="panel report">
                    <div className="toolname">
                      <img
                        className="toolmark"
                        alt=""
                        src={products[tool].icon}
                      />
                      <div>
                        <strong>{products[tool].name}</strong>
                        {r?.version && <small>{r.version}</small>}
                      </div>
                    </div>
                    <div className="reportstatus">
                      {r?.manualLogout ? <Tag tone="neutral">已登记退出</Tag> : grokCached ? <Tag tone="green">已检测</Tag> :
                        confirmed && r?.cachedIdentity ? <Tag tone="green">本人已核对</Tag> :
                        r?.cachedIdentity || (tool === "claude" && r?.status === "installed") ?
                          <Tag tone="amber">账号待核对</Tag> : !r || r.status === "not_found" ?
                            <Tag tone="neutral">未检测到</Tag> : <StatusTag status={r.status} />}
                    </div>
                    <div className="address">
                      <small>账号</small>
                      {blocked ? "—" : r?.login || (r?.localAccountId ?
                        <span title={r.localAccountId}>ID · {r.localAccountId.slice(0, 8)}…<small>邮箱未取得</small></span> : "—")}
                    </div>
                    <div className="reportremaining">
                      {signedIn && !blocked && (
                        <RemainingDays expiry={dates?.expiry} />
                      )}
                    </div>
                    <div className="reportplan">
                      <small>套餐</small>
                      {blocked ? "—" : displayPlanLabel(productProviders[tool], r?.plan)}
                    </div>
                    <div className="reportaction">
                      {(signedIn || showLogin || canLogout) && <div className="employee-report-buttons">
                        {showLogin && <button className="secondary" disabled={busy}
                          onClick={() => setLoginHelp(tool)}>
                          <LogIn size={15} />{r?.status === "signed_out" || r?.claudeCodeLogin === "sign_in" ? loginTitle(tool) : "查看登录方式"}
                        </button>}
                        {signedIn && (blocked ? (
                          <Tag tone="amber">登录待清理或分配</Tag>
                        ) : approved && reported && confirmed ? (
                          <Tag tone="green">领用已确认</Tag>
                        ) : assigned && !r.cachedIdentity && profile.device === "mine" ? (
                          <Tag tone={reported && confirmed ? "green" : "amber"}>
                            {reported && confirmed ? "已分配 · 已同步" : "已分配 · 正在同步"}
                          </Tag>
                        ) : confirmed && registered ? (
                          <Tag tone="green">本人已确认</Tag>
                        ) : (
                          <button
                            disabled={busy}
                            onClick={() =>
                              run(`confirm:${r.eventID}`, () =>
                                window.team.confirm(r.eventID),
                              )
                            }
                          >
                            <CheckCheck size={15} />
                            {confirming ? "正在确认…" : assigned ? "上报账号" : r.cachedIdentity && !grokCached ? "核对并领用" : "确认领用"}
                          </button>
                        ))}
                        {canLogout && <button className="secondary" disabled={busy} onClick={() => {
                          setError("");
                          setLogoutHint("");
                          setManualLogout(false);
                          setLogout(r);
                        }}><LogOut size={14} />退出账号</button>}
                      </div>}
                    </div>
                    {r && <footer>
                      {signedIn && !blocked && (
                        <SubscriptionDates dates={dates} />
                      )}
                      {!blocked && !!r.quota?.length && (
                        <div className="reportquotas" aria-label="模型额度">
                          {r.quota.flatMap(group => group.buckets.map(bucket => (
                            <span key={bucket.id}>
                              {group.name} {bucket.window === "weekly" ? "周额度" : "额度"}
                              {bucket.remainingFraction !== null ? " 剩余 " + quotaPercent.format(bucket.remainingFraction) :
                                bucket.remainingAmount !== null ? " 剩余 " + bucket.remainingAmount : ""}
                              {bucket.resetsAt && <> · {time(bucket.resetsAt)} 重置</>}
                            </span>
                          )))}
                        </div>
                      )}
                      <div className="reporttimestamps">
                        <span>
                          检测于{" "}
                          <time dateTime={r.observedAt}>
                            {time(r.observedAt)}
                          </time>
                        </span>
                        {!blocked && confirmed && r.confirmedAt && (
                          <span>
                            {assigned ? "同步于 " : "确认于 "}
                            <time dateTime={r.confirmedAt}>
                              {time(r.confirmedAt)}
                            </time>
                          </span>
                        )}
                      </div>
                    </footer>}
                  </article>
                );
              })}
            </div>
          ) : (
            <Empty>
              {busy ? "正在自动检测本机账号…" : "本机尚无账号检测结果"}
            </Empty>
          )}
          {profile.devices?.some(device => !device.local) && <section className="panel employee-device-list">
            <h2>其他领用设备</h2>
            <PagedList items={profile.devices.filter(device => !device.local)} label={"其他领用设备"}>
              {pageRows => (
                <table aria-label="其他领用设备"><thead><tr><th>设备</th><th>操作系统</th><th>最近同步</th></tr></thead>
                  <tbody>{pageRows.map(device => <tr key={device.id}>
                    <td>{device.name}</td><td>{device.os === "win32" || device.os === "windows" ? "Windows" : device.os === "macos" ? "macOS" : "—"}</td>
                    <td>{time(device.lastSync ?? "")}</td>
                  </tr>)}</tbody>
                </table>
              )}
            </PagedList>
          </section>}
        </>
      )}
      {loginHelp && <Dialog title={loginTitle(loginHelp)} close={() => setLoginHelp(undefined)}>
        <div className="product-login-instructions">
          <LoginInstructions tool={loginHelp} installClaude={loginReport?.claudeCodeLogin === "install" || loginReport?.status === "not_found"} />
        </div>
        <div className="entryactions product-login-actions">
          <button className="secondary" onClick={() => setLoginHelp(undefined)}>关闭</button>
          <button disabled={busy} onClick={() => {
            setLoginHelp(undefined);
            void run("scan", () => window.team.scan(loginHelp));
          }}>已登录，重新检测</button>
        </div>
      </Dialog>}
      {logout && <Dialog title={manualLogout ? "手动退出并更新状态" : "退出本机账号？"} close={() => !busy && setLogout(undefined)}>
        <div className="product-login-instructions">
          <p>{(!blockedLogin(logout, state) && logout.login) || products[logout.tool].name}</p>
          {manualLogout && <p>{logoutInstructions[logout.tool]}</p>}
          {logoutHint && <p role="status" className="notice">{logoutHint}</p>}
          {error && <p role="alert" className="error">{error}</p>}
        </div>
        <div className="entryactions product-login-actions">
          <button className="secondary" disabled={busy} onClick={() => setLogout(undefined)}>取消</button>
          <button disabled={busy} onClick={() => run("logout", async () => {
            const sameLogin = logoutReport && logoutReport.login === logout.login && logoutReport.localAccountId === logout.localAccountId;
            const eventID = sameLogin ? logoutReport.eventID : logout.eventID;
            const outcome = await (manualLogout ? window.team.markLocalLogout(eventID) : window.team.logoutLocal(eventID));
            if (outcome === "manual_required" || outcome === "unverified" || outcome === "failed") {
              setManualLogout(true);
              setLogoutHint(outcome === "failed" ? "仍检测到这个账号处于登录状态，请完成退出后再登记。" :
                outcome === "unverified" ? "未能核验自动退出结果，请在对应入口检查并完成退出。" : "请完成对应入口的退出后，再更新设备状态。");
              return;
            }
            setLogout(undefined);
            setNotice(outcome === "account_changed" ? "登录账号已变更，请重新核对。" :
              manualLogout ? "已登记手动退出。" : "已退出账号，设备状态已更新。");
          })}>{working === "logout" ? manualLogout ? "正在更新…" : "正在自动退出…" : manualLogout ? "已手动退出，更新状态" : "确认退出"}</button>
        </div>
      </Dialog>}
    </>
  );
}

function blockedLogin(report: Observation, state?: DeviceState) {
  return state?.blockedReports?.includes(report.eventID);
}
