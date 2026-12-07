import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  Building2,
  Coins,
  Info,
  KeyRound,
} from "lucide-react";
import type { InventoryRow, MetricGroup, Overview } from "./types";
import { accountIdentityKey, accountKey, productName, provider, type Section } from "./inventory";
import { Empty, message, SymbolBox, teamDate } from "./ui";
import { Chart, RankedBars } from "./Charts";

const dimensionLabels = {
  employee: "按人员",
  provider: "按厂商",
  product: "按产品",
  account: "按账号",
} as const;
type Dimension = keyof typeof dimensionLabels;
type Amounts = Map<string, { sum: number; missing: boolean; known: boolean }>;
function addAmount(
  values: Amounts,
  currency: string,
  amount: number | null,
  incomplete: boolean,
) {
  const prev = values.get(currency) || { sum: 0, missing: false, known: false };
  values.set(currency, {
    sum: prev.sum + (amount ?? 0),
    known: prev.known || amount !== null,
    missing: prev.missing || incomplete,
  });
}
function amounts(values: Amounts) {
  return [...values]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([currency, v]) =>
        (v.known
          ? new Intl.NumberFormat("zh-CN", {
              style: "currency",
              currency,
              currencyDisplay: "code",
              maximumFractionDigits: 2,
            }).format(v.sum)
          : currency) + (v.missing ? " 待补金额" : ""),
    )
    .join(" / ");
}
type MetricLine = {
  label: string;
  detail: string;
  id?: string;
  money: Amounts;
  tokens: bigint | null;
};
function linesFor(
  dimension: Dimension,
  data: Pick<Overview, "costs" | "usage">,
  accounts: Map<string, { login: string; provider: string }>,
  inventory: InventoryRow[],
) {
  const groups = new Map<string, MetricLine>();
  const employees = new Set(inventory.map((r) => r.EmployeeNo));
  function line(k: string, label: string, detail: string, id?: string) {
    let v = groups.get(k);
    if (!v) {
      v = { label, detail, id, money: new Map(), tokens: null };
      groups.set(k, v);
    }
    return v;
  }
  function resolve(r: MetricGroup) {
    if (dimension === "provider")
      return line(r.provider || "", r.provider || "未归属厂商", "");
    if (dimension === "product") {
      const vendor = r.provider || "";
      return line(vendor, productName(vendor) || "未归属产品", vendor);
    }
    if (dimension === "employee" && r.sharedPeople) return line("group:shared", "共享费用", "整笔计算");
    if (dimension === "account" && r.sharedAccounts) return line("group:shared", "多账号共用", "");
    if (dimension === "employee")
      return r.employee
        ? line(
            r.employee,
            r.name || r.employee,
            r.employee,
            employees.has(r.employee) ? r.employee : undefined,
          )
        : line("", "未归属员工", "使用人待确认");
    if (r.login && r.provider) {
      const k = accountIdentityKey(r.provider, r.login);
      return line(k, r.login, r.provider, accounts.has(k) ? k : undefined);
    }
    return line("", "未归属账号", "空席或账号待确认");
  }
  if (dimension === "account")
    for (const [k, a] of accounts) line(k, a.login, a.provider, k);
  else if (dimension === "employee")
    for (const r of inventory)
      if (r.EmployeeNo) line(r.EmployeeNo, r.Name, r.EmployeeNo, r.EmployeeNo);
  for (const r of data.costs)
    addAmount(resolve(r).money, r.currency, r.amount, r.incomplete);
  for (const r of data.usage) {
    const v = resolve(r);
    v.tokens = (v.tokens ?? 0n) + BigInt(r.tokens);
  }
  return [...groups.values()];
}
const pieColors = [
  "#769a43",
  "#5289a5",
  "#c8834b",
  "#9272ad",
  "#358e82",
  "#bd6879",
];
const percent = new Intl.NumberFormat("zh-CN", {
  style: "percent",
  maximumFractionDigits: 1,
});

const providerLogos = new Map([
  ["OpenAI", new URL("./assets/providers/openai.svg", import.meta.url).href],
  [
    "Anthropic",
    new URL("./assets/providers/anthropic.svg", import.meta.url).href,
  ],
  [
    "Google",
    new URL("./assets/providers/google-color.svg", import.meta.url).href,
  ],
  ["Cursor", new URL("./assets/providers/cursor.svg", import.meta.url).href],
]);

const pieLayout = {
  type: "pie" as const,
  radius: "84%",
  label: { fontSize: 12 },
  labelLine: { length: 10, length2: 12 },
};

function ProviderPie({ distribution }: { distribution: [string, number][] }) {
  const total = distribution.reduce((sum, [, count]) => sum + count, 0);
  if (!total) return <Empty>暂无账号</Empty>;
  const slices = distribution.map(([name, count], index) => ({
    name,
    count,
    color: pieColors[index] ?? `hsl(${(index * 137.5) % 360} 40% 48%)`,
    share: percent.format(count / total),
  }));
  return (
    <div className="providerchart">
      <Chart
        className="providerpie"
        option={{
          animation: false,
          tooltip: {
            trigger: "item",
            renderMode: "richText",
            confine: true,
            formatter: "{b} · {c} 个 · {d}%",
          },
          series: [
            {
              ...pieLayout,
              label: {
                ...pieLayout.label,
                position: "outside",
                bleedMargin: 4,
              },
              avoidLabelOverlap: true,
              emphasis: { scale: false },
              data: slices.map(({ name, count, color }) => ({
                name,
                value: count,
                itemStyle: { color },
                label: { color },
                labelLine: { lineStyle: { color } },
              })),
            },
          ],
          media: [
            {
              query: { maxWidth: 240 },
              option: {
                series: [
                  {
                    type: "pie",
                    radius: "52%",
                    label: { fontSize: 11 },
                    labelLine: { length: 5, length2: 6 },
                  },
                ],
              },
            },
            {
              query: { minWidth: 241, maxWidth: 320 },
              option: {
                series: [
                  {
                    type: "pie",
                    radius: "62%",
                    label: { fontSize: 11 },
                    labelLine: { length: 6, length2: 8 },
                  },
                ],
              },
            },
            { option: { series: [pieLayout] } },
          ],
        }}
      />
      <RankedBars
        kind="provider"
        label="各服务商账号数及占比柱状图"
        maximum={total}
        rows={slices.map(({ name, count, color, share }) => ({
          key: name,
          value: count,
          color,
          title: `${name} · ${count} 个 · ${share}`,
        }))}
        caption={(index) => {
          const { name, count, color, share } = slices[index];
          return (
            <div className="providercaption">
              <span
                className="piedot"
                style={{ backgroundColor: color }}
                aria-hidden="true"
              />
              <span className="providerbrand">
                {providerLogos.has(name) && (
                  <img
                    src={providerLogos.get(name)}
                    alt=""
                    width="20"
                    height="20"
                  />
                )}
                <strong>{name}</strong>
              </span>
              <span>{count} 个</span>
              <b>{share}</b>
            </div>
          );
        }}
      />
    </div>
  );
}
type BarDatum = {
  key: string;
  label: string;
  context?: string;
  value: number | null;
  text: string;
  onClick?: () => void;
};
function Bars({ rows, kind }: { rows: BarDatum[]; kind: "cost" | "tokens" }) {
  const ranked = [...rows].sort(
    (a, b) =>
      (b.value ?? -1) - (a.value ?? -1) || a.label.localeCompare(b.label),
  );
  return (
    <RankedBars
      kind={kind}
      label={kind === "cost" ? "成本分布" : "Token 分布"}
      maximum={ranked[0]?.value || 1}
      rows={ranked.map((row) => ({
        key: row.key,
        value: row.value,
        color: kind === "cost" ? "#ce8743" : "#8a70b5",
        title: [row.label, row.context, row.text].filter(Boolean).join(" · "),
      }))}
      caption={(index) => {
        const row = ranked[index];
        return (
          <div className="barcaption">
            {row.onClick ? (
              <button className="textlink" onClick={row.onClick}>
                {row.label}
              </button>
            ) : (
              <span>{row.label}</span>
            )}
            <b>{row.text}</b>
          </div>
        );
      }}
    />
  );
}
function DimensionPicker({
  label,
  value,
  onChange,
}: {
  label: string;
  value: Dimension;
  onChange: (dimension: Dimension) => void;
}) {
  return (
    <div className="dimension" role="group" aria-label={label}>
      {(Object.keys(dimensionLabels) as Dimension[]).map((dimension) => (
        <button
          key={dimension}
          aria-pressed={value === dimension}
          onClick={() => onChange(dimension)}
        >
          {dimensionLabels[dimension]}
        </button>
      ))}
    </div>
  );
}
export default function OverviewPanels({
  inventory,
  open,
  refresh,
}: {
  refresh: React.ReactNode;
  inventory: InventoryRow[];
  open: (s: Section, id?: string) => void;
}) {
  const [data, setData] = useState<Overview>(),
    [month, setMonth] = useState(""),
    [error, setError] = useState(""),
    [costDimension, setCostDimension] = useState<Dimension>("provider"),
    [tokenDimension, setTokenDimension] = useState<Dimension>("provider"),
    [currency, setCurrency] = useState("CNY"),
    [info, setInfo] = useState(false);
  useEffect(() => {
    let live = true;
    window.team
      .overview(month || undefined)
      .then((next) => {
        if (live) {
          setData(next);
          setError("");
        }
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [inventory, month]);
  const accounts = useMemo(() => {
    const out = new Map<string, { login: string; provider: string }>();
    for (const a of data?.accounts || []) out.set(accountIdentityKey(a.provider, a.login), a);
    for (const r of inventory) {
      const k = accountKey(r);
      if (k && !out.has(k))
        out.set(k, { login: r.Login!, provider: provider(r) });
    }
    return out;
  }, [data, inventory]);
  if (!data)
    return error ? (
      <p role="alert" className="error">
        {error}
      </p>
    ) : (
      <Empty>正在读取台账…</Empty>
    );
  const providers = new Map<string, number>();
  for (const a of accounts.values())
    providers.set(a.provider, (providers.get(a.provider) || 0) + 1);
  const distribution = [...providers].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const money: Amounts = new Map();
  for (const r of data.costs)
    addAmount(money, r.currency, r.amount, r.incomplete);
  const currencies = [...money.keys()].sort();
  const selected = money.has(currency) ? currency : currencies[0];
  const total = data.usage.reduce((sum, r) => sum + BigInt(r.tokens), 0n);
  const costDetails = linesFor(
    costDimension,
    { costs: data.costs, usage: [] },
    accounts,
    inventory,
  );
  const officialUsage = tokenDimension === "account" ? data.officialUsage ?? [] : [];
  const officialAccounts = new Set(officialUsage.map((row) => accountIdentityKey(row.provider, row.login)));
  const tokenDetails = linesFor(
    tokenDimension,
    { costs: [], usage: tokenDimension === "account" ? data.usage.filter((row) => row.login) : data.usage },
    accounts,
    inventory,
  );
  function bar(
    v: MetricLine,
    details: MetricLine[],
    section: "账号" | "人员",
  ): Omit<BarDatum, "value" | "text"> {
    const duplicate = details.some(
      (other) => other !== v && other.label === v.label,
    );
    return {
      key: JSON.stringify([v.label, v.detail]),
      label: v.label + (duplicate ? " · " + v.detail : ""),
      context: v.detail,
      onClick: v.id ? () => open(section, v.id) : undefined,
    };
  }
  const costBars = costDetails.filter(v => v.money.has(selected)).map((v) => {
    const entry = v.money.get(selected);
    return {
      ...bar(v, costDetails, costDimension === "account" ? "账号" : "人员"),
      value: entry?.known ? entry.sum : null,
      text: entry?.known
        ? entry.sum.toLocaleString("zh-CN", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          }) + (entry.missing ? " *" : "")
        : entry?.missing
          ? "待补金额"
          : "—",
    };
  });
  const tokenBars = tokenDetails
    .filter((row) => tokenDimension !== "account" || !officialAccounts.has(accountIdentityKey(row.detail, row.label)))
    .map((v) => {
      const info = bar(v, tokenDetails, tokenDimension === "account" ? "账号" : "人员");
      return {
        ...info,
        label: tokenDimension === "account" ? v.label : info.label,
        context: tokenDimension === "account" ? undefined : info.context,
        value: Number(v.tokens ?? 0n),
        text: (v.tokens ?? 0n).toLocaleString("zh-CN"),
      };
    });
  for (const row of officialUsage) {
    const id = accountIdentityKey(row.provider, row.login);
    tokenBars.push({
      key: id,
      label: row.login,
      context: undefined,
      value: Number(row.tokens),
      text: BigInt(row.tokens).toLocaleString("zh-CN"),
      onClick: () => open("账号", id),
    });
  }
  const shared = data.costs.filter(r => r.currency === selected && r.sharedPeople);
  const sharedAmount: Amounts = new Map();
  for (const r of shared) addAmount(sharedAmount, r.currency, r.amount, r.incomplete);
  const currentMonth = teamDate().slice(0, 7);
  const scopedCost = selected
    ? amounts(new Map([[selected, money.get(selected)!]]))
    : "0.00";
  return (
    <div className="overview">
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <section className="summarycards" aria-label="工作台关键指标">
        {[
          { label: "AI 账号总数", icon: KeyRound, value: accounts.size },
          { label: "AI 服务商", icon: Building2, value: providers.size },
          {
            label: data.month === currentMonth ? "本月订阅成本" : "所选月订阅成本",
            icon: Coins,
            value: scopedCost,
            hint: shared.length ? "其中共享费用 " + amounts(sharedAmount) : !selected && "暂无费用记录",
          },
          {
            label: data.month === currentMonth ? "本月 Token 消耗" : "所选月 Token 消耗",
            icon: Activity,
            value: data.usage.length ? total.toLocaleString("zh-CN") : "—",
            hint: !data.usage.length ? "暂无用量上报" : data.officialUsage?.length ? "本机采集" : undefined,
          },
        ].map((s) => (
          <div className="panel summarycard" key={s.label}>
            <div className="summarylabel">
              <SymbolBox icon={s.icon} />
              <h2>{s.label}</h2>
            </div>
            <strong>{s.value}</strong>
            {s.hint && <small>{s.hint}</small>}
          </div>
        ))}
      </section>
      <div className="charttoolbar">
        <input aria-label="统计月份" type="month" max={currentMonth} value={month || data.month} onChange={(e) => setMonth(e.target.value)} />
        <div className="actions">
          <button
            className="iconbtn"
            title="统计口径"
            aria-label="统计口径"
            aria-expanded={info}
            onClick={() => setInfo(!info)}
          >
            <Info size={16} />
          </button>
          {refresh}
        </div>
      </div>
      {info && (
        <p className="chartinfo">
          订阅成本按公司实际付款日或报销日整笔统计。共享账号的支出按整笔列入共享费用。Token
          来自员工端已上报的 CLI 记录。「—」表示暂无记录。
        </p>
      )}
      <div className="overviewcharts">
        <section className="panel providerpanel">
          <h2>服务商分布</h2>
          <ProviderPie distribution={distribution} />
        </section>
        <section className="panel chartpanel costpanel">
          <div className="charttitle">
            <Coins size={17} />
            <h3>订阅成本{currencies.length === 1 && " · " + selected}</h3>
            {currencies.length > 1 && (
              <select
                aria-label="成本币种"
                value={selected}
                onChange={(e) => setCurrency(e.target.value)}
              >
                {currencies.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            )}
            <DimensionPicker
              label="成本统计维度"
              value={costDimension}
              onChange={setCostDimension}
            />
          </div>
          {data.costs.length > 0 && costBars.length > 0 ? (
            <Bars kind="cost" rows={costBars} />
          ) : (
            <Empty>该月无订阅支出</Empty>
          )}
        </section>
        <section className="panel chartpanel tokenpanel">
          <div className="charttitle">
            <Activity size={17} />
            <h3>Token 消耗</h3>
            <button type="button" className="textlink" onClick={() => open("Token 用量", data.month === currentMonth ? "month" : "month:" + data.month)}>查看用量</button>
            <DimensionPicker
              label="Token 统计维度"
              value={tokenDimension}
              onChange={setTokenDimension}
            />
          </div>
          {tokenBars.length > 0 ? (
            <Bars kind="tokens" rows={tokenBars} />
          ) : (
            <Empty>暂无用量上报</Empty>
          )}
        </section>
      </div>
    </div>
  );
}
