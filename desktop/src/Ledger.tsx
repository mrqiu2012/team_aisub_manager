import React from "react";
import type { InventoryRow } from "./types";
import { displayPlanLabel } from "./subscriptionPlans";
import {
  accountKey,
  deviceKey,
  employeeKey,
  group,
  provider,
  reportKey,
  type Section,
} from "./inventory";
import { Empty, PagedList, StatusTag, Tag, time } from "./ui";
type Open = (section: Section, id?: string) => void;
function Link({
  children,
  open,
}: React.PropsWithChildren<{ open: () => void }>) {
  return (
    <button className="textlink" onClick={open}>
      {children}
    </button>
  );
}
export function Usage({ rows, open, actions }: {
  rows: InventoryRow[];
  open: Open;
  actions?: (row: InventoryRow) => React.ReactNode;
}) {
  if (!rows.length) return <Empty>暂无登录上报</Empty>;
  return (
    <PagedList items={rows} label={"设备使用记录"}>
      {pageRows => (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "人员 / 设备",
                  "工具入口",
                  "账号 / 套餐",
                  "使用确认",
                  "采集时间",
                  ...(actions ? ["操作"] : []),
                ].map((x) => (
                  <th key={x}>{x}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pageRows.map((r) => (
                <tr key={reportKey(r)}>
                  <td>
                    {r.EmployeeNo ? (
                      <Link open={() => open("人员", employeeKey(r))}>
                        {r.Name}
                      </Link>
                    ) : (
                      "未分配人员"
                    )}
                    <small>
                      <Link open={() => open("设备", deviceKey(r))}>{r.Host}</Link>
                    </small>
                  </td>
                  <td>{r.Tool}</td>
                  <td>
                    {accountKey(r) ? (
                      <Link open={() => open("账号", accountKey(r))}>
                        {r.Login}
                      </Link>
                    ) : (
                      r.Login
                    )}
                    <small>{displayPlanLabel(provider(r), r.Plan, "套餐未知")}</small>
                  </td>
                  <td>
                    {r.InactiveBinding ? (
                      <Tag>历史上报</Tag>
                    ) : r.LoginBlocked ? (
                      <Tag tone="amber">登录待清理或分配</Tag>
                    ) : (
                      <Tag tone={r.ConfirmedAt ? "green" : "amber"}>
                        {r.ConfirmedAt ? "本人已确认" : "待确认使用"}
                      </Tag>
                    )}
                    {r.ConfirmedAt && <small>{time(r.ConfirmedAt)}</small>}
                  </td>
                  <td>{time(r.ObservedAt)}</td>
                  {actions && <td>{actions(r)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </PagedList>
  );
}
export function DeviceReports({
  rows,
  open,
}: {
  rows: InventoryRow[];
  open: Open;
}) {
  return (
    <section className="panel">
      <h2>登录入口</h2>
      {!rows.length && <Empty>暂无设备上报</Empty>}
      {[...group(rows, (x) => x.UserLabel || "未知用户")].map(
        ([user, data]) => (
          <div key={user}>
            <h3 className="strip">系统用户 {user}</h3>
            <PagedList items={data.filter((row) => row.Tool)} label={`系统用户 ${user} 登录入口`}>
              {pageRows => (
                <div className="scroll">
                  <table>
                    <thead>
                      <tr>
                        {["工具入口", "账号", "当前状态", "采集来源"].map((c) => (
                          <th key={c}>{c}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {pageRows.map((x) => (
                          <tr key={reportKey(x)}>
                            <td>
                              {x.Tool}
                              <small>{x.ToolVersion}</small>
                            </td>
                            <td>
                              {accountKey(x) ? (
                                <Link open={() => open("账号", accountKey(x))}>
                                  {x.Login}
                                </Link>
                              ) : (
                                x.Login || "—"
                              )}
                              {(accountKey(x) || x.AccountRetired) && (
                                <small>
                                  {x.ConfirmedAt ? "本人已确认" : "待确认使用"}
                                </small>
                              )}
                            </td>
                            <td>
                              <StatusTag status={x.Status} />
                              {x.InactiveBinding && <small>历史上报</small>}
                            </td>
                            <td>
                              {x.Surface === "web"
                                ? "网页"
                                : x.Surface === "desktop"
                                  ? "桌面端"
                                  : "CLI"}{" "}
                              检测<small>{time(x.ObservedAt)}</small>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              )}
            </PagedList>
            {!data.some((x) => x.Tool) && <Empty>等待首次检测上报</Empty>}
          </div>
        ),
      )}
      <p className="note">桌面端和网页端尚未采集登录状态。</p>
    </section>
  );
}
