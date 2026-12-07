import React, { useMemo } from "react";
import { ArrowUpRight } from "lucide-react";
import { Chart, RankedBars } from "./Charts";
import {
  financeAmount as displayAmount,
  financeDimensions,
  financeScale as scale,
  financeUnits as units,
  type FinanceDimension,
  type FinanceGroup,
} from "./financeRanking";
import type { ReportRange } from "./reportDates";
import type { WalletEntry } from "./types";
import { Empty, SymbolBox } from "./ui";

const outflowColor = "#bf7745";
const axisAmount = new Intl.NumberFormat("zh-CN", {
  notation: "compact",
  maximumFractionDigits: 2,
});
export type FinanceGrain = "day" | "week" | "month";
type FinancePoint = ReportRange & {
  key: string;
  outgoing: bigint;
};

function bucketStart(date: string, grain: FinanceGrain) {
  const day = new Date(`${date}T00:00:00Z`);
  if (grain === "month") day.setUTCDate(1);
  if (grain === "week")
    day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day;
}

function summarize(
  rows: WalletEntry[],
  range: ReportRange,
  grain: FinanceGrain,
) {
  const points = new Map<string, FinancePoint>();
  const end = Date.parse(range.end);
  for (let day = bucketStart(range.start, grain); day.getTime() <= end;) {
    const key = day.toISOString().slice(0, 10);
    const next = new Date(day);
    if (grain === "month") next.setUTCMonth(next.getUTCMonth() + 1);
    else next.setUTCDate(next.getUTCDate() + (grain === "week" ? 7 : 1));
    const bucketEnd = new Date(next.getTime() - 86_400_000)
      .toISOString()
      .slice(0, 10);
    points.set(key, {
      key,
      start: key < range.start ? range.start : key,
      end: bucketEnd > range.end ? range.end : bucketEnd,
      outgoing: 0n,
    });
    day = next;
  }
  let outgoing = 0n, shared = 0n;
  for (const row of rows) {
    const point = points.get(
      bucketStart(row.bookedOn, grain).toISOString().slice(0, 10),
    );
    if (!point) continue;
    const delta = units(row.delta);
    if (delta < 0n) {
      point.outgoing -= delta;
      outgoing -= delta;
      if (row.sharedPeople) shared -= delta;
    }
  }
  return { outgoing, shared, points: [...points.values()] };
}

export default function FinanceBoard({
  entries,
  currency,
  range,
  grain,
  ranking,
  dimension,
  setDimension,
  selectPeriod,
  selectRank,
}: {
  entries: WalletEntry[];
  currency: string;
  range: ReportRange;
  grain: FinanceGrain;
  ranking: FinanceGroup[];
  dimension: FinanceDimension;
  setDimension: (dimension: FinanceDimension) => void;
  selectPeriod: (period: ReportRange) => void;
  selectRank: (key: string, label: string) => void;
}) {
  const { outgoing, shared, points } = useMemo(
    () => summarize(entries, range, grain),
    [entries, range, grain],
  );
  const chartValues = points.map((point) => Number(point.outgoing) / Number(scale));
  const labelCounts = new Map<string, number>();
  for (const row of ranking)
    labelCounts.set(row.label, (labelCounts.get(row.label) ?? 0) + 1);
  return (
    <>
      <section className="summarycards finance-summary" aria-label="财务概览">
        <div className="panel summarycard">
          <div className="summarylabel">
            <SymbolBox icon={ArrowUpRight} />
            <h2>期间实付</h2>
          </div>
          <strong title={displayAmount(outgoing, currency)}>
            {displayAmount(outgoing, currency)}
          </strong>
          {shared > 0n && <small>其中共享费用 {displayAmount(shared, currency)}</small>}
        </div>
      </section>
      <div className="finance-charts">
        <section className="panel" aria-label="支出趋势">
          <div className="finance-chart-header">
            <h2>支出趋势</h2>
          </div>
          {outgoing > 0n ? (
            <Chart
              className="finance-trend"
              selectPoint={(index) => {
                const point = points[index];
                if (point) selectPeriod({ start: point.start, end: point.end });
              }}
              option={{
                animation: false,
                grid: { top: 18, right: 18, bottom: 31, left: 61 },
                tooltip: {
                  trigger: "axis",
                  renderMode: "richText",
                  confine: true,
                  formatter: (event) => {
                    const first = Array.isArray(event) ? event[0] : event;
                    const point = points[first?.dataIndex];
                    if (!point) return "";
                    const date =
                      point.start === point.end
                        ? point.start
                        : `${point.start} 至 ${point.end}`;
                    return `${date}\n实付 ${displayAmount(point.outgoing, currency)}`;
                  },
                },
                xAxis: {
                  type: "category",
                  boundaryGap: grain === "month",
                  axisTick: { show: false },
                  data: points.map((point) =>
                    grain === "month"
                      ? point.key.slice(0, 7)
                      : point.start.slice(5),
                  ),
                  axisLabel: { hideOverlap: true, color: "#62665f" },
                },
                yAxis: {
                  type: "value",
                  min: 0,
                  axisLabel: {
                    color: "#62665f",
                    formatter: (value: number) => axisAmount.format(value),
                  },
                  splitLine: { lineStyle: { color: "#edeee9" } },
                },
                series: grain === "month" ? {
                  name: "实付",
                  type: "bar",
                  data: chartValues,
                  barMaxWidth: 30,
                  itemStyle: { color: outflowColor },
                } : {
                  name: "实付",
                  type: "line",
                  data: chartValues,
                  symbol: "circle",
                  symbolSize: 5,
                  itemStyle: { color: outflowColor },
                  lineStyle: { width: 2, color: outflowColor },
                },
              }}
            />
          ) : (
            <Empty>该期间暂无实付支出</Empty>
          )}
        </section>
        <section className="panel finance-ranking" aria-label="支出排名">
          <div className="finance-chart-header">
            <h2>支出排名</h2>
            <span className="muted">{currency}</span>
          </div>
          <div className="dimension" role="group" aria-label="支出排名维度">
            {(Object.keys(financeDimensions) as FinanceDimension[]).map(
              (value) => (
                <button
                  type="button"
                  key={value}
                  aria-pressed={dimension === value}
                  onClick={() => setDimension(value)}
                >
                  {financeDimensions[value]}
                </button>
              ),
            )}
          </div>
          {ranking.length ? (
            <RankedBars
              kind="cost"
              label={`${financeDimensions[dimension]}的支出排名`}
              maximum={Number(ranking[0].amount)}
              rows={ranking.map(({ key, label, amount, context }) => ({
                key,
                value: Number(amount),
                color: outflowColor,
                title: [label, context, displayAmount(amount, currency)]
                  .filter(Boolean)
                  .join(" · "),
              }))}
              caption={(index) => {
                const { key, label, context, amount } = ranking[index];
                const name =
                  context && (labelCounts.get(label) ?? 0) > 1
                    ? `${label} · ${context}`
                    : label;
                return (
                  <div className="barcaption">
                    <button
                      className="textlink finance-ranking-row"
                      aria-label={name}
                      onClick={() => selectRank(key, name)}
                    >
                      <span>{name}</span>
                      <b>{displayAmount(amount, currency)}</b>
                    </button>
                  </div>
                );
              }}
            />
          ) : (
            <Empty>该期间暂无实付支出</Empty>
          )}
        </section>
      </div>
    </>
  );
}
