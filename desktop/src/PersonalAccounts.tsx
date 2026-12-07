import React, { useEffect, useRef, useState } from "react";
import { displayPlanLabel } from "./subscriptionPlans";
import type { PersonalAccounts as AccountSnapshot } from "./types";
import { Empty, PagedList, Field, message } from "./ui";

export function PersonalAccounts() {
  const [data, setData] = useState<AccountSnapshot | null>(null);
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  useEffect(() => {
    async function refresh() {
      const n = ++request.current;
      try {
        const next = await window.team.personalAccounts();
        if (request.current === n) {
          setData(next);
          setError("");
        }
      } catch (e) {
        if (request.current === n) {
          setData(null);
          setError(message(e));
        }
      }
    }
    void refresh();
    const timer = setInterval(refresh, 30000);
    return () => {
      request.current++;
      clearInterval(timer);
    };
  }, []);
  return (
    <section className="panel personoperation" aria-label="本人账号台账">
      <div className="sectionhead">
        <h2>本人账号台账</h2>
        {data ? (
          <button
            className="secondary"
            onClick={async () => {
              request.current++;
              await window.team.personalLogout();
              setData(null);
              setError("");
            }}
          >
            退出个人登录
          </button>
        ) : (
          !editing && (
            <button className="secondary" onClick={() => setEditing(true)}>
              个人登录
            </button>
          )
        )}
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {editing && !data && (
        <form
          className="personalform"
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy) return;
            const n = ++request.current;
            setBusy(true);
            setError("");
            try {
              const next = await window.team.personalLogin(key);
              if (n === request.current) {
                setData(next);
                setKey("");
                setEditing(false);
              }
            } catch (e) {
              if (n === request.current) setError(message(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          <Field
            label="个人访问密钥"
            type="password"
            value={key}
            required
            onChange={(event) => setKey(event.target.value)}
          />
          <button disabled={busy}>{busy ? "登录中…" : "查看本人账号"}</button>
        </form>
      )}
      {data && (
        <>
          <p>{data.name}</p>
          {data.accounts.length ? (
            <PagedList items={data.accounts} label="本人账号列表">
              {pageRows => (
                <div className="scroll personchecklist">
                  <table aria-label="本人账号列表">
                    <thead>
                      <tr>
                        {["账号", "工具", "套餐", "到期日", "已确认设备"].map(
                          (label) => (
                            <th scope="col" key={label}>
                              {label}
                            </th>
                          ),
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {pageRows.map((row) => (
                        <tr key={row.provider + "/" + row.login}>
                          <td>
                            {row.login}
                            <small>{row.provider}</small>
                          </td>
                          <td>{row.tool || "—"}</td>
                          <td>{displayPlanLabel(row.provider, row.plan)}</td>
                          <td>{row.expiry || "—"}</td>
                          <td>
                            {row.devices.length
                              ? row.devices.map((device) => (
                                  <div key={device}>{device}</div>
                                ))
                              : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </PagedList>
          ) : (
            <Empty>暂无已登记或已确认的本人账号</Empty>
          )}
        </>
      )}
    </section>
  );
}
