import { useLinkedScope } from "./LinkedFilters";
import React, { useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  Activity,
  CalendarRange,
  KeyRound,
  Percent,
  RefreshCw,
} from "lucide-react";
import { Chart, RankedBars } from "./Charts";
import { ReportPanel, ReportTabs, reportTabId, type ReportTab } from "./ReportTabs";
import { reportGrain, reportRange, validReportRange } from "./reportDates";
import { Select } from "./AccountPages";
import { usePageData } from "./FinancePages";
import { productName } from "./inventory";
import type {
  TokenDimension,
  TokenFilters,
  TokenGrain,
  TokenUsagePoint,
  TokenUsageQuery,
  TokenUsageReport,
} from "./types";
import { Empty, Field, Pagination, SymbolBox, Tag, teamDate } from "./ui";
import "./tokenUsage.css";

const dimensions = {
  person: "人员",
  device: "设备",
  account: "账号",
  provider: "厂商",
  product: "产品",
} as const;
const dimensionKeys = Object.keys(dimensions) as TokenDimension[];
const presets = {
  recent7: "最近 7 天",
  recent30: "最近 30 天",
  month: "本月",
  previous: "上月",
  custom: "自定义",
} as const;
type Preset = keyof typeof presets;
type Choice = { id: string; label: string };
const statuses = {
  complete: "已采集",
  partial: "部分数据",
  missing: "未采集",
} as const;
const emptyFilters: TokenFilters = {
  person: "",
  device: "",
  account: "",
  provider: "",
  product: "",
};
const formatNumber = new Intl.NumberFormat("zh-CN");
const formatAxis = new Intl.NumberFormat("zh-CN", {
  notation: "compact",
  maximumFractionDigits: 2,
});
const tokens = (value: string) => formatNumber.format(BigInt(value));
const summaryTokens = (value: bigint) =>
  value >= 10_000_000n ? formatAxis.format(value) : formatNumber.format(value);

function startFilters(shortcut?: string): TokenFilters {
  const parts = /^([a-z]+):(.+)$/.exec(shortcut || "");
  return parts && dimensionKeys.includes(parts[1] as TokenDimension)
    ? { ...emptyFilters, [parts[1]]: parts[2] }
    : emptyFilters;
}

function caption(point: TokenUsagePoint) {
  return point.start === point.end
    ? point.start
    : `${point.start} 至 ${point.end}`;
}

function UsageTrend({
  points,
  grain,
  bucket,
  select,
}: {
  points: TokenUsagePoint[];
  grain: TokenGrain;
  bucket: string;
  select: (key: string) => void;
}) {
  const values = points.map((point) => ({
    value: point.tokens === null ? null : Number(point.tokens),
    symbol: point.status === "partial" ? "emptyCircle" : "circle",
    symbolSize: point.key === bucket ? 9 : 6,
    itemStyle: {
      color:
        point.key === bucket
          ? "#3d561c"
          : point.status === "partial"
            ? "#a4b67d"
            : "#6f8c42",
    },
  }));
  return (
    <section className="panel usageplot" aria-label="Token 用量趋势">
      <div className="usagepanelheading">
        <h2>用量趋势</h2>
        <span className="muted">北京时间</span>
      </div>
      {points.some((point) => point.tokens !== null) ? (
        <>
          <Chart
            className="usagetrendchart"
            mergeUpdates
            selectPoint={(index) => {
              if (points[index]) select(points[index].key);
            }}
            option={{
              animation: false,
              grid: { top: 20, right: 17, left: 56, bottom: 31 },
              tooltip: {
                trigger: "axis",
                renderMode: "richText",
                confine: true,
                formatter: (event) => {
                  const first = Array.isArray(event) ? event[0] : event;
                  const point = points[first?.dataIndex];
                  return point
                    ? `${caption(point)}\n${point.tokens === null ? statuses.missing : `${tokens(point.tokens)} Token · ${statuses[point.status]}`}`
                    : "";
                },
              },
              xAxis: {
                type: "category",
                data: points.map((point) =>
                  grain === "month"
                    ? point.key.slice(0, 7)
                    : point.start.slice(5),
                ),
                axisTick: { show: false },
                axisLine: { lineStyle: { color: "#e5e6e2" } },
                axisLabel: { color: "#62665f", hideOverlap: true },
              },
              yAxis: {
                type: "value",
                min: 0,
                minInterval: 1,
                axisLabel: {
                  color: "#62665f",
                  formatter: (value: number) => formatAxis.format(value),
                },
                splitLine: { lineStyle: { color: "#edeee9" } },
              },
              series: [
                grain === "month"
                  ? { type: "bar", data: values, barMaxWidth: 32 }
                  : {
                      type: "line",
                      data: values,
                      connectNulls: false,
                      showSymbol: true,
                      lineStyle: { color: "#6f8c42", width: 2 },
                    },
              ],
            }}
          />
          <small className="muted usagelegend">
            浅色表示部分数据，空白表示未采集
          </small>
        </>
      ) : (
        <Empty>这段时间尚无可显示的用量</Empty>
      )}
    </section>
  );
}

function UsageRanking({
  data,
  group,
  changeGroup,
  filter,
}: {
  data: TokenUsageReport["ranking"];
  group: TokenDimension;
  changeGroup: (group: TokenDimension) => void;
  filter: (key: string) => void;
}) {
  const known = data.filter((row) => row.key !== "unassigned");
  const compact = group === "provider" || group === "product";
  const shown = compact ? known.slice(0, 10) : known;
  const other = known
    .slice(10)
    .reduce((sum, row) => sum + BigInt(row.tokens), 0n);
  if (compact && known.length > 10)
    shown.push({
      key: "other",
      label: `其他 ${known.length - 10} 项`,
      tokens: other.toString(),
      detail: "",
    });
  const unknown = data.find((row) => row.key === "unassigned");
  if (unknown) shown.push(unknown);
  return (
    <section className="panel usageranking">
      <div className="usagepanelheading">
        <h2>用量排名</h2>
      </div>
      <div className="dimension" role="group" aria-label="排名维度">
        {dimensionKeys.map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={group === key}
            onClick={() => changeGroup(key)}
          >
            按{dimensions[key]}
          </button>
        ))}
      </div>
      {shown.length ? (
        <RankedBars
          label="Token 用量排名"
          kind="tokens"
          maximum={Math.max(1, ...shown.map((row) => Number(row.tokens)))}
          rows={shown.map((row) => ({
            key: row.key,
            value: Number(row.tokens),
            color: row.key === "unassigned" ? "#a1a39a" : "#7d68aa",
            title: `${row.label} ${row.detail} · ${tokens(row.tokens)}`,
          }))}
          caption={(index) => {
            const row = shown[index];
            return (
              <div className="barcaption">
                {row.key === "other" ? (
                  <span>{row.label}</span>
                ) : (
                  <button
                    type="button"
                    className="textlink"
                    title={[row.label, row.detail].filter(Boolean).join(" · ")}
                    onClick={() => filter(row.key)}
                  >
                    {row.label}
                  </button>
                )}
                <b>{tokens(row.tokens)}</b>
              </div>
            );
          }}
        />
      ) : (
        <Empty>暂无排名数据</Empty>
      )}
    </section>
  );
}

function UsageDetails({
  data,
  query,
  change,
}: {
  data: TokenUsageReport;
  query: TokenUsageQuery;
  change: (fields: Partial<TokenUsageQuery>) => void;
}) {
  const pages = Math.ceil(data.detailCount / data.pageSize);
  const point = data.trend.find((item) => item.key === query.bucket);
  return (
    <section className="panel usagedetails">
      <div className="usagepanelheading">
        <h2>用量明细 <small>{data.detailCount} 条</small></h2>
        <div className="usagecontrols">
          {point && (
            <>
              <span>{caption(point)}</span>
              <button type="button" className="textlink" onClick={() => change({ bucket: "", page: 1 })}>
                查看全部明细
              </button>
            </>
          )}
          <Select
            label="排序"
            aria-label="排序"
            value={query.sort}
            onChange={(event) =>
              change({
                sort: event.target.value as TokenUsageQuery["sort"],
                page: 1,
              })
            }
          >
            <option value="date">日期从近到远</option>
            <option value="tokens">Token 从高到低</option>
          </Select>
        </div>
      </div>
      {data.details.length ? (
        <div className="directorytable scroll">
          <table aria-label="Token 用量明细">
            <thead>
              <tr>
                {[
                  "日期",
                  "人员",
                  "设备",
                  "账号",
                  "厂商",
                  "产品",
                  "Token",
                  "采集状态",
                ].map((label) => (
                  <th key={label} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.details.map((row, i) => (
                <tr key={`${query.page}/${i}`}>
                  <td>{row.day}</td>
                  <td>
                    {row.person || "未归属人员"}
                    {row.employee && <small>{row.employee}</small>}
                  </td>
                  <td>{row.device || "未归属设备"}</td>
                  <td>{row.login || "未归属账号"}</td>
                  <td>{row.provider}</td>
                  <td>{productName(row.provider)}</td>
                  <td className="usagetokencell">{tokens(row.tokens)}</td>
                  <td>
                    <Tag tone={row.covered ? "green" : "amber"}>
                      {row.remainder ? "官方用量差额" : row.official ? "官方日用量" : row.covered ? "已采集" : "部分数据"}
                    </Tag>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty>
          {point?.status === "complete" && point.tokens === "0"
            ? "该时段已采集，Token 用量为 0"
            : point?.status === "missing"
              ? "该时段未采集"
              : "暂无匹配的用量明细"}
        </Empty>
      )}
      <Pagination label="用量明细分页" page={query.page} pages={pages} change={page => change({ page })} />
    </section>
  );
}

export default function TokenUsagePage({
  shortcut,
}: {
  shortcut?: string;
}) {
  const linked = useLinkedScope();
  const today = teamDate();
  const [tab, setTab] = useState<ReportTab>("board");
  const [rankDimension, setRankDimension] = useState<TokenDimension>("person");
  const tabBase = useId();
  const month = /^month:(\d{4}-\d{2})$/.exec(shortcut || "")?.[1];
  const [preset, setPreset] = useState<Preset>(
    month ? "custom" : "month",
  );
  const [localQuery, setQuery] = useState<Omit<TokenUsageQuery, "grain">>(() => ({
    ...startFilters(shortcut),
    ...month ? { start: month + "-01", end: new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10) } : reportRange(preset, today),
    group: "person",
    sort: "date",
    bucket: "",
    page: 1,
  }));
  useEffect(() => {
    // A drilldown opens the object or month named by its source.
    if (shortcut) linked.clear();
  }, [shortcut]);
  const inheritedVendor = linked.vendors.get(linked.values.provider) || "";
  const query = useMemo(() => ({
    ...localQuery,
    grain: reportGrain(localQuery),
    person: localQuery.person || linked.values.person,
    account: localQuery.account || linked.values.account,
    provider: localQuery.provider || inheritedVendor,
  }), [localQuery, linked.values.person, linked.values.account, inheritedVendor]);
  const [custom, setCustom] = useState(() => ({
    start: query.start,
    end: query.end,
  }));
  const [selectedChoices, setSelectedChoices] = useState<
    Partial<Record<TokenDimension, Choice[]>>
  >({});
  // Commit the response and the parameters that describe it together.
  const read = useCallback(async () => ({ query, report: await window.team.tokenUsage(query) }), [query]);
  const { data, error, refresh } = usePageData(read);
  const optionsError = linked.error;
  const report = data?.report;
  const displayed = data?.query ?? query;
  const rankRows = report?.rankings[rankDimension];
  const ranking = rankDimension === "product"
    ? rankRows?.map((row) => ({ ...row, label: productName(row.label), detail: row.label }))
    : rankRows;

  useEffect(() => {
    const timer = setInterval(() => {
      void refresh();
    }, 30_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const choices = useMemo(() => {
    const accounts = new Map<string, Choice>();
    for (const [id, row] of linked.identities) {
      accounts.set(id, { id, label: row.login + " · " + row.vendor });
    }
    const providers = [...linked.vendors].map(([label, id]) => ({ id, label }));
    return {
      person: [
        ...linked.people.map((p) => ({
          id: String(p.id),
          label: `${p.name} · ${p.no}`,
        })),
        { id: "unassigned", label: "未归属人员" },
      ],
      device: [...linked.devices.map((d) => ({
        id: String(d.id),
        label: `${d.label} · ${d.asset || `设备 ${d.id}`}`,
      })), { id: "unassigned", label: "未归属设备" }],
      account: [
        ...accounts.values(),
        { id: "unassigned", label: "未归属账号" },
      ],
      provider: providers,
      product: providers.map((vendor) => ({
        id: vendor.id,
        label: productName(vendor.label),
      })),
    };
  }, [linked.people, linked.devices, linked.vendors, linked.identities]);

  function update(fields: Partial<TokenUsageQuery>) {
    setQuery((current) => ({ ...current, ...fields }));
  }
  function showDetails(key: string) {
    if (displayed !== query) return;
    update({ bucket: key, page: 1 });
    setTab("details");
    document.getElementById(reportTabId(tabBase, "details"))?.focus();
  }
  function scope(dimension: TokenDimension, value: string) {
    const fields: Partial<TokenUsageQuery> = { [dimension]: value, bucket: "", page: 1 };
    if (dimension === "provider") {
      const vendor = choices.provider.find(p => p.id === value)?.label || "";
      linked.set("provider", vendor);
      fields.provider = vendor ? "" : value;
      if (value && query.product && query.product !== value) fields.product = "";
      if (value && localQuery.account && linked.identities.get(localQuery.account)?.vendor !== vendor) fields.account = "";
    } else if (dimension === "person" || dimension === "account") {
      linked.set(dimension, value === "unassigned" ? "" : value);
      fields[dimension] = value === "unassigned" ? value : "";
    } else if (dimension === "product" && value && query.provider && value !== query.provider) {
      linked.set("provider", "");
      fields.provider = "";
    }
    update(fields);
  }
  function choosePreset(value: Preset) {
    setPreset(value);
    if (value === "custom") setCustom({ start: query.start, end: query.end });
    else update({ ...reportRange(value, today), bucket: "", page: 1 });
  }
  const invalidRange = !validReportRange(custom, today);
  const anyFilter = dimensionKeys.some((key) => query[key] !== "");
  const total = BigInt(report?.total ?? "0");
  const rate =
    total > 0n && report
      ? Number((BigInt(report.attributed) * 1000n + total / 2n) / total) / 10 +
        "%"
      : "—";
  const days = BigInt(report?.observedDays ?? 0);
  const average = days > 0n ? (total + days / 2n) / days : 0n;
  return (
    <div className="tokenusage">
      <section className="panel usagefilters" aria-label="用量筛选">
        <div className="usagefiltertop">
          <div className="dimension" role="group" aria-label="日期范围">
            {(Object.keys(presets) as Preset[]).map((key) => (
              <button
                type="button"
                key={key}
                aria-pressed={preset === key}
                onClick={() => choosePreset(key)}
              >
                {presets[key]}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="secondary iconbtn"
            aria-label="刷新用量"
            title="刷新用量"
            onClick={() => void refresh()}
          >
            <RefreshCw size={16} />
          </button>
        </div>
        {preset === "custom" && (
          <form
            className="usagecustom"
            onSubmit={(event) => {
              event.preventDefault();
              if (!invalidRange) update({ ...custom, bucket: "", page: 1 });
            }}
          >
            <Field
              type="date"
              label="开始日期"
              value={custom.start}
              max={today}
              required
              onChange={(event) =>
                setCustom({ ...custom, start: event.target.value })
              }
            />
            <Field
              type="date"
              label="结束日期"
              value={custom.end}
              max={today}
              min={custom.start}
              required
              onChange={(event) =>
                setCustom({ ...custom, end: event.target.value })
              }
            />
            <button type="submit" disabled={invalidRange}>
              应用日期
            </button>
            {invalidRange && <span className="muted">最多选择 366 天</span>}
          </form>
        )}
        <div className="usagefilterchoices">
          {dimensionKeys.map((key) => {
            const list = new Map(
              [...choices[key], ...(selectedChoices[key] ?? [])].map((item) => [
                item.id,
                item,
              ]),
            );
            if (key === "account" && query.provider) {
              for (const id of list.keys()) {
                const account = linked.identities.get(id);
                if (account && linked.vendors.get(account.vendor) !== query.provider) list.delete(id);
              }
            }
            if (query[key] && !list.has(query[key]))
              list.set(query[key], {
                id: query[key],
                label: "已选" + dimensions[key],
              });
            return (
              <Select
                key={key}
                label={dimensions[key]}
                aria-label={dimensions[key]}
                value={query[key]}
                onChange={(event) => scope(key, event.target.value)}
              >
                <option value="">全部{dimensions[key]}</option>
                {[...list.values()].map((item) => (
                  <option value={item.id} key={item.id}>
                    {item.label}
                  </option>
                ))}
              </Select>
            );
          })}
          {anyFilter && (
            <button
              type="button"
              className="textlink"
              onClick={() => { linked.clear(); update({ ...emptyFilters, bucket: "", page: 1 }); }}
            >
              清除筛选
            </button>
          )}
        </div>
        <small className="muted">
          {displayed.start} 至 {displayed.end} · 同一账号同一天优先采用官方用量，缺少官方数据时采用本机采集记录
        </small>
      </section>
      {optionsError && (
        <p className="error" role="alert">
          筛选选项读取失败，{optionsError}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <ReportTabs base={tabBase} label="Token 用量视图" active={tab} select={setTab} />
      <ReportPanel base={tabBase} tab="board" active={tab}>
        {tab === "board" && report && (
          <>
            <section className="summarycards" aria-label="Token 用量概览">
              {[
                {
                  title: "已采集 Token",
                  value: summaryTokens(total),
                  exact: days > 0n ? formatNumber.format(total) : undefined,
                  icon: Activity,
                },
                {
                  title: "有记录日均",
                  value: days > 0n ? summaryTokens(average) : "—",
                  exact: days > 0n ? formatNumber.format(average) : undefined,
                  icon: CalendarRange,
                },
                {
                  title: "有用量的账号",
                  value: formatNumber.format(report.accounts),
                  icon: KeyRound,
                },
                { title: "账号归属率", value: rate, icon: Percent },
              ].map((metric) => (
                <div className="panel summarycard" key={metric.title}>
                  <div className="summarylabel">
                    <SymbolBox icon={metric.icon} />
                    <h2>{metric.title}</h2>
                  </div>
                  <strong title={metric.exact} aria-label={metric.exact}>
                    {metric.value}
                  </strong>
                </div>
              ))}
            </section>
            <div className="usagecharts">
              <UsageTrend
                points={report.trend}
                grain={displayed.grain}
                bucket={displayed.bucket}
                select={showDetails}
              />
              <UsageRanking
                data={ranking ?? []}
                group={rankDimension}
                changeGroup={setRankDimension}
                filter={(key) => {
                  const row = ranking?.find((item) => item.key === key);
                  if (!row || displayed !== query) return;
                  const id =
                    rankDimension === "account" && key !== "unassigned"
                      ? JSON.stringify(JSON.parse(key))
                      : key;
                  const dimension = rankDimension;
                  setSelectedChoices((current) => ({
                    ...current,
                    [dimension]: [
                      ...(current[dimension] ?? []).filter(
                        (item) => item.id !== id,
                      ),
                      {
                        id,
                        label: [row.label, row.detail]
                          .filter(Boolean)
                          .join(" · "),
                      },
                    ],
                  }));
                  scope(dimension, id);
                }}
              />
            </div>
          </>
        )}
      </ReportPanel>
      <ReportPanel base={tabBase} tab="details" active={tab}>
        {tab === "details" && report && (
          <UsageDetails
            data={report}
            query={displayed}
            change={update}
          />
        )}
      </ReportPanel>
      {!report && !error && <Empty>正在读取 Token 用量…</Empty>}
    </div>
  );
}
