import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { usePageData } from "./FinancePages";
import { FilterField } from "./LinkedFilters";
import { Empty, Pagination, SearchBox, time } from "./ui";
import type { LogFilters, LogQuery } from "./types";

const defaults: LogFilters = {
  period: "",
  actor: "",
  action: "",
  result: "",
  target: "",
};

export function OperationLog() {
  const [query, setQuery] = useState<LogQuery>({ ...defaults, page: 1 });
  const [draft, setDraft] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const load = useCallback(
    async () => ({ query, report: await window.team.operationLog(query) }),
    [query],
  );
  const { data, error } = usePageData(load);
  const report = data?.query === query ? data.report : undefined;
  const paging =
    !error &&
    query.snapshot !== undefined &&
    query.snapshot === data?.report.snapshot;
  const shown = report ?? (paging ? data?.report : undefined);
  const filtered =
    Object.keys(defaults).some((key) => !!query[key as keyof LogFilters]) ||
    !!draft;
  useEffect(() => {
    const target = draft.trim();
    if (target === query.target) return;
    const timer = setTimeout(
      () => setQuery((q) => ({ ...q, target, page: 1, snapshot: undefined })),
      250,
    );
    return () => clearTimeout(timer);
  }, [draft, query.target]);
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [report]);

  function filter(key: keyof LogFilters, value: string) {
    setQuery((q) => ({ ...q, [key]: value, page: 1, snapshot: undefined }));
  }
  return (
    <section className="panel log-panel">
      <div className="log-toolbar">
        <div className="entity-filters" role="group" aria-label="日志筛选">
          <SearchBox label="搜索操作对象" value={draft} change={setDraft} />
          <FilterField
            label="时间"
            value={query.period}
            onChange={(e) => filter("period", e.target.value)}
          >
            <option value="">全部时间</option>
            <option value="today">今天</option>
            <option value="week">最近 7 天</option>
            <option value="month">最近 30 天</option>
          </FilterField>
          <FilterField
            label="操作人"
            value={query.actor}
            onChange={(e) => filter("actor", e.target.value)}
          >
            <option value="">全部人员</option>
            {data?.report.actors.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </FilterField>
          <FilterField
            label="操作"
            value={query.action}
            onChange={(e) => filter("action", e.target.value)}
          >
            <option value="">全部操作</option>
            {data?.report.actions.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </FilterField>
          <FilterField
            label="结果"
            value={query.result}
            onChange={(e) => filter("result", e.target.value)}
          >
            <option value="">全部结果</option>
            <option value="success">成功</option>
            <option value="failure">失败</option>
            <option value="pending">结果待确认</option>
          </FilterField>
          {filtered && (
            <button
              className="textlink"
              onClick={() => {
                setDraft("");
                setQuery({ ...defaults, page: 1 });
              }}
            >
              清除筛选
            </button>
          )}
        </div>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {shown ? (
        <>
          <div ref={scroll} className="scroll log-table" aria-busy={!report}>
            <table aria-label="系统操作日志">
              <thead>
                <tr>
                  {["时间", "操作人", "操作", "对象", "结果"].map((label) => (
                    <th key={label} scope="col">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.rows.map((row) => (
                  <tr key={row.id}>
                    <td>{time(row.at)}</td>
                    <td>{row.actor}</td>
                    <td>{row.action}</td>
                    <td>{row.target}</td>
                    <td>
                      {row.status === 0
                        ? "结果待确认"
                        : row.status === 200
                          ? "成功"
                          : `失败（${row.status}）`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!shown.total && (
            <Empty>{filtered ? "没有匹配的操作日志" : "暂无操作记录"}</Empty>
          )}
          <div className="log-footer">
            <small className="muted" role="status">
              共 {shown.total.toLocaleString("zh-CN")} 条 · 每页 20 条
            </small>
            {shown.total > 0 && (
              <Pagination
                label="操作日志分页"
                page={shown.page}
                pages={shown.pages}
                change={(page) =>
                  setQuery({ ...query, page, snapshot: shown.snapshot })
                }
              />
            )}
          </div>
        </>
      ) : (
        !error && <Empty>正在读取操作日志…</Empty>
      )}
    </section>
  );
}
