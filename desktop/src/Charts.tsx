import React, { useEffect, useLayoutEffect, useRef } from "react";
import { init, use, type EChartsType, type ComposeOption } from "echarts/core";
import {
  BarChart,
  LineChart,
  PieChart,
  type BarSeriesOption,
  type LineSeriesOption,
  type PieSeriesOption,
} from "echarts/charts";
import {
  GridComponent,
  TooltipComponent,
  type GridComponentOption,
  type TooltipComponentOption,
} from "echarts/components";
import { SVGRenderer } from "echarts/renderers";

use([BarChart, LineChart, PieChart, GridComponent, TooltipComponent, SVGRenderer]);

type ChartOption = ComposeOption<
  | BarSeriesOption
  | LineSeriesOption
  | PieSeriesOption
  | GridComponentOption
  | TooltipComponentOption
>;

export function Chart({
  className,
  option,
  selectPoint,
  mergeUpdates = false,
}: {
  className: string;
  option: ChartOption;
  mergeUpdates?: boolean;
  selectPoint?: (index: number) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<EChartsType>(null);

  useLayoutEffect(() => {
    const element = container.current!;
    const chart = init(element, null, { renderer: "svg" });
    instance.current = chart;
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(element);
    return () => {
      observer.disconnect();
      chart.dispose();
      instance.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    instance.current?.setOption(option, mergeUpdates ? { replaceMerge: ["series"] } : { notMerge: true });
  }, [option, mergeUpdates]);

  useEffect(() => {
    const chart = instance.current;
    if (!chart || !selectPoint) return;
    const click = (event: { componentType: string; dataIndex: number }) => {
      if (event.componentType === "series") selectPoint(event.dataIndex);
    };
    chart.on("click", click);
    return () => { chart.off("click", click); };
  }, [selectPoint]);

  return <div className={className} ref={container} aria-hidden="true" />;
}

export function RankedBars({
  rows,
  kind,
  label,
  maximum,
  caption,
}: {
  rows: { key: string; value: number | null; color: string; title: string }[];
  kind: "provider" | "cost" | "tokens";
  label: string;
  maximum: number;
  caption: (index: number) => React.ReactNode;
}) {
  return (
    <div className={"rankscroll " + kind}>
      <div className="rankplot">
        <Chart
          className="rankcanvas"
          mergeUpdates
          option={{
            animation: false,
            grid: { top: 0, bottom: 0, left: 0, right: 0 },
            xAxis: { type: "value", min: 0, max: maximum, show: false },
            yAxis: {
              type: "category",
              data: rows.map((row) => row.key),
              inverse: true,
              show: false,
            },
            series: [
              {
                type: "bar",
                silent: true,
                barWidth: 10,
                itemStyle: { color: "#f0f0ec", borderRadius: 5 },
                data: rows.map((row) => (row.value === null ? null : maximum)),
              },
              {
                type: "bar",
                silent: true,
                barWidth: 10,
                barGap: "-100%",
                data: rows.map(({ value, color }) => ({
                  value,
                  itemStyle: { color, borderRadius: 5 },
                })),
              },
            ],
          }}
        />
        <ul className={"rankbars " + kind} aria-label={label}>
          {rows.map((row, index) => (
            <li
              key={row.key}
              title={row.title}
              className={row.value === null ? "missing" : undefined}
            >
              {caption(index)}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
