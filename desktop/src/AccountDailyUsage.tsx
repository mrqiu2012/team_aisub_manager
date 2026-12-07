import React, { useCallback, useEffect } from "react";
import { usePageData } from "./FinancePages";
import { Empty, PagedList, teamDate, time } from "./ui";

const formatTokens = new Intl.NumberFormat("zh-CN");

export function AccountDailyUsage({ id, openReport }: { id: number; openReport: () => void }) {
  const read = useCallback(() => window.team.accountDailyUsage(id), [id]);
  const { data, error, refresh } = usePageData(read);
  useEffect(() => {
    const timer = setInterval(() => void refresh(), 60_000);
    return () => clearInterval(timer);
  }, [refresh]);
  const today = teamDate();
  const official = data?.filter((row) => row.officialTokens != null) ?? [];
  const currentMonth = official.filter((row) => row.day.startsWith(today.slice(0, 7)));
  const officialTotal = currentMonth.reduce((sum, row) => sum + BigInt(row.officialTokens!), 0n);
  return (
    <section className="panel">
      <div className="sectionhead"><h3>每日 Token 用量</h3><button className="secondary" onClick={openReport}>查看用量分析</button></div>
      {official.length ? (
        <p className="muted">
          {currentMonth.length
            ? `本月 OpenAI 官方用量 ${formatTokens.format(officialTotal)} · 截至 ${currentMonth[0].day}`
            : "等待本月 OpenAI 官方用量"}
        </p>
      ) : <p className="muted">按北京时间统计已采集的 Codex CLI 和 Claude Code 用量。</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {data?.length ? (
        <PagedList items={data} label="每日 Token 用量">
          {pageRows => (
            <div className="directorytable scroll">
              <table aria-label="每日 Token 用量">
                <thead><tr><th scope="col">日期</th><th scope="col">Token 用量</th><th scope="col">采集状态</th><th scope="col">更新时间</th></tr></thead>
                <tbody>
                  {pageRows.map(row => {
                    const tokens = official.length ? row.officialTokens : row.tokens;
                    const updated = official.length ? row.officialUpdatedAt : row.updatedAt;
                    const status = official.length
                      ? tokens != null ? row.officialFinalized ? "已日结" : "当日已同步" : row.day > official[0].day ? "待官方更新" : "暂无官方记录"
                      : row.complete ? "已汇总" : row.day === today ? "采集中" : row.tokens === null ? "未采集" : "部分数据";
                    return (
                      <tr key={row.day}>
                        <td>{row.day}</td>
                        <td>{tokens == null ? "—" : formatTokens.format(BigInt(tokens))}</td>
                        <td>{status}</td>
                        <td>{updated && tokens != null ? time(updated) : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PagedList>
      ) : !error && <Empty>{data ? "暂无用量记录" : "正在读取每日用量…"}</Empty>}
    </section>
  );
}
