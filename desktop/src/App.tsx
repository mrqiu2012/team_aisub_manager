import { LinkedFilters } from "./LinkedFilters";
import React, { lazy, Suspense, useEffect, useRef, useState } from "react";
import { AccountPages } from "./AccountPages";
import { SubscriptionsPage, FinancePage } from "./FinancePages";
import { createRoot } from "react-dom/client";
import {
  Activity,
  ArrowLeft,
  ArrowLeftRight,
  CalendarRange,
  ContactRound,
  Download,
  ListTodo,
  Wallet as WalletIcon,
  Laptop,
  LayoutGrid,
  KeyRound,
  Plus,
  RefreshCw,
  Settings,
  ShieldCheck,
  UserRound,
  UsersRound,
} from "lucide-react";
import type { Bridge, EmployeePage, InventoryRow } from "./types";
import { accountSubscriptionShortcut, type Screen, type Section } from "./inventory";
import { DateBar, Empty, Field, LoginLayout, message } from "./ui";
import { Employee } from "./Employee";
import { Directory } from "./Directory";
import { TasksPage, useTaskList } from "./Tasks";
import { OnboardingSettings } from "./OnboardingSettings";
import { OperationLog } from "./OperationLog";
import { ModeEntry } from "./ModeEntry";
import "./style.css";
declare global {
  interface Window {
    team: Bridge;
  }
}
const OverviewPanels = lazy(() => import("./Overview"));
const TokenUsagePage = lazy(() => import("./TokenUsagePage"));
const sections = {
  工作台: { label: "工作台", icon: LayoutGrid },
  待办事项: { label: "待办事项", icon: ListTodo },
  账号: { label: "账号管理", icon: UserRound },
  订阅: { label: "订阅记录", icon: CalendarRange },
  财务: { label: "财务流水", icon: WalletIcon },
  "Token 用量": { label: "Token 用量", icon: Activity },
  人员: { label: "人员管理", icon: UsersRound },
  设备: { label: "设备管理", icon: Laptop },
  操作日志: { label: "操作日志", icon: ListTodo },
  设置: { label: "设置", icon: Settings },
};
const home: Screen = { section: "工作台", query: "" };
const employeeSections = { 我的设备: Laptop, 我的账号: KeyRound, 个人信息: ContactRound } as const;
function PendingBadge({ tasks }: { tasks: ReturnType<typeof useTaskList>["pending"] }) {
  const count = tasks.length;
  return <span className="nav-task-count" aria-label={count + " 条待处理"}>{count}</span>;
}

function App() {
  const [role, setRole] = useState<"employee" | "admin">(window.team.startInAdmin ? "admin" : "employee"),
    [startup, setStartup] = useState(true),
    [rows, setRows] = useState<InventoryRow[] | null>(null),
    [password, setPassword] = useState(""),
    [busy, setBusy] = useState(false),
    [exporting, setExporting] = useState(false),
    [exportNotice, setExportNotice] = useState(false),
    [error, setError] = useState(""),
    [history, setHistory] = useState<Screen[]>([home]);
  const [employeePage, setEmployeePage] = useState<EmployeePage>("我的设备");
  const loadID = useRef(0),
    screen = history[history.length - 1],
    active = rows !== null;
  const taskList = useTaskList(active && role === "admin");
  useEffect(() => {
    let live = true;
    window.team
      .adminURL()
      .then((u) => {
        if (live && u) {
          setRole("admin");
          return window.team.inventory().then((r) => {
            if (live) setRows(r);
          });
        }
      })
      .catch((e) => {
        if (live) setError(message(e));
      })
      .finally(() => {
        if (live) setStartup(false);
      });
    return () => {
      live = false;
    };
  }, []);
  async function refresh() {
    const run = ++loadID.current;
    try {
      const next = await window.team.inventory();
      if (run === loadID.current) {
        setRows(next);
        setError("");
      }
    } catch (e) {
      const activeURL = await window.team.adminURL();
      if (run === loadID.current) {
        setError(message(e));
        if (!activeURL) {
          setRows(null);
          setHistory([home]);
          setExportNotice(false);
        }
      }
    }
  }
  useEffect(() => {
    if (!active || role !== "admin") return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const interval = screen.section === "设备" ? 3000 : screen.section === "账号" ? 5000 : 30000;
    async function poll() {
      await refresh();
      if (!stopped) timer = setTimeout(poll, interval);
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [active, role, screen.section]);
  function open(section: Section, id?: string, subscriptionTaskPlan?: string | null) {
    setHistory((h) => {
      const prev = h[h.length - 1];
      if (prev.section === section && prev.id === id) return h;
      return [
        ...h,
        { section, id, query: prev.section === section ? prev.query : "", subscriptionTaskPlan },
      ];
    });
  }
  function change(q: string) {
    setHistory((h) => [
      ...h.slice(0, -1),
      { ...h[h.length - 1], id: undefined, query: q, listPage: 1 },
    ]);
  }
  function back() {
    setHistory((h) => (h.length > 1 ? h.slice(0, -1) : [home]));
  }
  function changeListPage(listPage: number) {
    setHistory((h) => [
      ...h.slice(0, -1),
      { ...h[h.length - 1], listPage },
    ]);
  }
  const directoryMode = screen.section === "人员" || screen.section === "设备";
  const editing = screen.id?.startsWith("edit:");
  const creating = screen.id?.startsWith("new:");
  const pageTitle = !screen.id || screen.section === "Token 用量"
    ? screen.section
    : editing
      ? "编辑" + screen.section
      : creating
        ? screen.section === "账号"
          ? screen.id?.startsWith(accountSubscriptionShortcut) ? "新增订阅" : "录入账号"
          : screen.section === "订阅"
            ? screen.id?.startsWith("new:account:") ? "新增订阅" : "登记订阅"
            : "新增" + screen.section
        : screen.section === "财务"
          ? screen.id === "entries" ? "明细" : "流水详情"
          : screen.section + "详情";
  const sorted = React.useMemo(
    () =>
      [...(rows || [])].sort(
        (a, b) =>
          (Date.parse(b.LastSync || "") || 0) -
            (Date.parse(a.LastSync || "") || 0) ||
          a.Host.localeCompare(b.Host) ||
          String(a.Tool).localeCompare(String(b.Tool)),
      ),
    [rows],
  );
  const refreshButton = (
    <button
      className="secondary"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await refresh();
        } finally {
          setBusy(false);
        }
      }}
    >
      <RefreshCw size={15} />
      刷新
    </button>
  );
  const switchLabel = role === "admin" ? "切换到员工工作区" : "切换到管理员工作区";
  return (
    <LinkedFilters enabled={active && role === "admin"} key={String(active) + role} inventory={sorted} section={screen.section}>
    <div className="layout">
      <div className="window-drag" aria-hidden="true" />
      <aside>
        <div className="brand">
          <img
            src="./brand.png"
            alt=""
          />
          <strong>智订阅</strong>
        </div>
        {window.team.launchMode === "demo" && <div className="demo-mode" role="status">模拟演示</div>}
        <nav aria-label="主导航">
          {role === "admin" && active ? (
            (Object.keys(sections) as Section[]).map((s) => {
              const { label, icon: Icon } = sections[s];
              return (
                <button
                  key={s}
                  aria-current={screen.section === s ? "page" : undefined}
                  className={screen.section === s ? "selected" : ""}
                  onClick={() => {
                    setHistory([{ section: s, query: "" }]);
                  }}
                >
                  <Icon />
                  {label}
                  {s === "待办事项" && taskList.data && (
                    <PendingBadge tasks={taskList.pending} />
                  )}
                </button>
              );
            })
          ) : role === "employee" ? (
            (Object.keys(employeeSections) as EmployeePage[]).map(page => {
              const Icon = employeeSections[page];
              return <button key={page} aria-current={employeePage === page ? "page" : undefined}
                className={employeePage === page ? "selected" : ""} disabled={startup}
                onClick={() => setEmployeePage(page)}><Icon />{page}</button>;
            })
          ) : (
            <button
              disabled={busy || startup}
              onClick={() => { setPassword(""); setError(""); setEmployeePage("我的设备"); setRole("employee"); }}
            >
              <Laptop />
              我的设备
            </button>
          )}
        </nav>
        <div className="rolebox">
          <div className="roleheading">
            <span className="rolelabel">
              <ShieldCheck size={17} aria-hidden="true" />
              {role === "admin" ? "管理员工作区" : "员工工作区"}
            </span>
            <button
              type="button"
              className="secondary workspace-switch"
              aria-label={switchLabel}
              title={switchLabel}
              disabled={busy || startup}
              onClick={async () => {
                if (role === "admin") {
                  setBusy(true);
                  try {
                    await window.team.adminLogout();
                  } catch (e) {
                    setError(message(e));
                    return;
                  } finally {
                    setBusy(false);
                  }
                  ++loadID.current;
                  setRows(null);
                  setHistory([home]);
                  setExportNotice(false);
                  setPassword("");
                }
                setError("");
                setRole(role === "admin" ? "employee" : "admin");
              }}
            >
              <ArrowLeftRight size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      </aside>
      <main key={role}>
        {startup ? (
          <Empty>正在打开工作区…</Empty>
        ) : role === "employee" ? (
          <Employee page={employeePage} open={setEmployeePage} />
        ) : (
          <>
            {!active ? (
              <LoginLayout title="管理员登录">
                <form
                  className="panel login"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setBusy(true);
                    setError("");
                    try {
                      await window.team.adminLogin(password);
                      setPassword("");
                      await refresh();
                    } catch (e) {
                      setError(message(e));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <Field
                    label="管理员密码"
                    autoComplete="current-password"
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  {window.team.launchMode === "demo" && <small className="muted">演示管理员密码 123456</small>}
                  {error && <p role="alert" className="error">{error}</p>}
                  <button disabled={busy}>
                    {busy ? "连接中…" : "登录管理台"}
                  </button>
                </form>
              </LoginLayout>
            ) : (
              <>
                <DateBar>
                  {screen.id && screen.section !== "Token 用量" ? screen.section + "  /  " + pageTitle : undefined}
                </DateBar>
                {error && <p role="alert" className="error">{error}</p>}
                {screen.id && (
                  <button className="back" onClick={back}>
                    <ArrowLeft size={15} />
                    返回
                  </button>
                )}
                {!(
                  screen.section === "设备" &&
                  screen.id &&
                  !editing &&
                  !creating
                ) && (
                  <header>
                    <h1>
                      {screen.section === "财务" ? screen.section : pageTitle}
                    </h1>
                    {screen.section === "工作台" ? (
                      <div className="actions">
                        <button
                          className="secondary"
                          disabled={exporting}
                          onClick={async () => {
                            setExporting(true);
                            setExportNotice(false);
                            setError("");
                            try {
                              setExportNotice(await window.team.exportData());
                            } catch (e) {
                              setError(message(e));
                            } finally {
                              setExporting(false);
                            }
                          }}
                        >
                          <Download size={16} />
                          导出备份
                        </button>
                        <button onClick={() => open("账号", "new:")}>
                          <Plus size={17} />
                          录入账号
                        </button>
                      </div>
                    ) : directoryMode ? (
                      !screen.id && (
                        <button onClick={() => open(screen.section, "new:")}>
                          <Plus size={17} />
                          新增{screen.section}
                        </button>
                      )
                    ) : screen.section === "账号" ? (
                      !screen.id && (
                        <button onClick={() => open("账号", "new:")}>
                          <Plus size={17} />
                          录入账号
                        </button>
                      )
                    ) : screen.section === "订阅" ? (
                      !screen.id && (
                        <button onClick={() => open(screen.section, "new:")}>
                          <Plus size={17} />
                          登记订阅
                        </button>
                      )
                    ) : null}
                  </header>
                )}
                {screen.section === "工作台" ? (
                  <Suspense fallback={<Empty>正在读取本月台账…</Empty>}>
                    {exportNotice && (
                      <p className="notice" role="status">
                        业务数据备份已导出
                      </p>
                    )}
                    <OverviewPanels
                      inventory={sorted}
                      open={open}
                      refresh={refreshButton}
                    />
                  </Suspense>
                ) : screen.section === "待办事项" ? (
                  <TasksPage open={open} list={taskList} />
                ) : screen.section === "Token 用量" ? (
                  <Suspense fallback={<Empty>正在打开 Token 用量…</Empty>}>
                    <TokenUsagePage key={screen.id || "all"} shortcut={screen.id} />
                  </Suspense>
                ) : screen.section === "账号" ? (
                  <AccountPages
                    screen={screen}
                    rows={sorted}
                    change={change}
                    changeListPage={changeListPage}
                    open={open}
                    back={back}
                    refreshInventory={refresh}
                    selectTab={(accountTab) => setHistory((h) => {
                      const current = h[h.length - 1];
                      return current.section === "账号" && current.id === screen.id
                        ? [...h.slice(0, -1), { ...current, accountTab }]
                        : h;
                    })}
                    saved={async (id, accountTab) => {
                      if (screen.subscriptionTaskPlan !== undefined) await taskList.refresh();
                      setHistory((h) => [
                        ...h.slice(0, -1),
                        { section: "账号", id, query: h[h.length - 1].query, accountTab },
                      ]);
                    }}
                  />
                ) : screen.section === "订阅" ? (
                  <SubscriptionsPage
                    screen={screen}
                    changeListPage={changeListPage}
                    open={open}
                    back={back}
                    saved={(id) =>
                      setHistory((h) => [
                        ...h.slice(0, -1),
                        { section: "订阅", id: String(id), query: "" },
                      ])
                    }
                  />
                ) : screen.section === "财务" ? (
                  <FinancePage screen={screen} open={open} />
                ) : screen.section === "操作日志" ? (
                  <OperationLog />
                ) : screen.section === "设置" ? (
                  <OnboardingSettings />
                ) : (
                  <Directory
                    screen={screen}
                    rows={sorted}
                    open={open}
                    change={change}
                    changeListPage={changeListPage}
                    back={back}
                    refreshInventory={refresh}
                    selectPersonTab={(personTab) => setHistory((h) => {
                      const current = h[h.length - 1];
                      return current.section === "人员" && current.id === screen.id
                        ? [...h.slice(0, -1), { ...current, personTab }]
                        : h;
                    })}
                    saved={(id) =>
                      setHistory((history) => {
                        const previous = history[history.length - 2];
                        if (
                          previous?.section === screen.section &&
                          previous.id === id
                        )
                          return history.slice(0, -1);
                        return [
                          ...history.slice(0, -1),
                          { section: screen.section, id, query: screen.query },
                        ];
                      })
                    }
                  />
                )}
              </>
            )}
          </>
        )}
      </main>
    </div>
    </LinkedFilters>
  );
}
createRoot(document.getElementById("root")!).render(window.team.launchMode === "chooser" ? <ModeEntry /> : <App />);
