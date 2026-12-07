import React, { useState } from "react";
import { Select } from "./AccountPages";
import { usePageData } from "./FinancePages";
import type { OnboardingProduct } from "./types";
import { Empty, message } from "./ui";

const readDefaults = () => window.team.onboardingDefaults();

function DefaultAccountsForm({ products }: { products: OnboardingProduct[] }) {
  const [plans, setPlans] = useState(() => products.map((item) => item.plan ?? ""));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  return (
    <form
      aria-label="入职默认开通账号"
      className="accountform"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        try {
          await window.team.saveOnboardingDefaults(products.flatMap((item, index) =>
            plans[index] ? [{ toolId: item.toolId, plan: plans[index] }] : [],
          ));
          setSaved(true);
        } catch (e) {
          setError(message(e));
        } finally {
          setBusy(false);
        }
      }}
    >
      <section className="panel">
        <h2>入职默认开通账号</h2>
        <p className="muted">新增员工时，所选套餐会加入「待办事项 → 待开账号」。</p>
        <div className="entrygrid">
          {products.map((item, index) => (
            <Select
              key={item.toolId}
              label={`${item.provider} · ${item.product}`}
              aria-label={`${item.product} 默认套餐`}
              value={plans[index]}
              disabled={busy}
              onChange={(event) => {
                const plan = event.target.value;
                setPlans((previous) => previous.map((value, at) => at === index ? plan : value));
                setSaved(false);
              }}
            >
              <option value="">不默认开通</option>
              {plans[index] && !item.plans.includes(plans[index]) && (
                <option value={plans[index]} disabled>{plans[index]}（请重新选择）</option>
              )}
              {item.plans.map((plan) => <option key={plan}>{plan}</option>)}
            </Select>
          ))}
        </div>
      </section>
      {error && <p role="alert" className="error">{error}</p>}
      {saved && <p role="status" className="notice">已保存默认开通项</p>}
      <div className="entryactions">
        <button disabled={busy}>{busy ? "正在保存…" : "保存设置"}</button>
      </div>
    </form>
  );
}

function ExportSettings() {
  const [busy, setBusy] = useState(false);
  const [savedPath, setSavedPath] = useState("");
  const [error, setError] = useState("");
  async function save() {
    setBusy(true);
    setError("");
    setSavedPath("");
    try {
      const result = await window.team.exportCSV();
      if (result) setSavedPath(result);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return <section className="panel" aria-label="数据导出">
    <h2>数据导出</h2>
    <p className="muted">导出全部人员、设备、账号、订阅、财务、用量、交接和操作日志。每类数据一份 CSV，打包为一个 ZIP 文件。</p>
    <button type="button" disabled={busy} onClick={save}>{busy ? "正在导出…" : "导出 CSV"}</button>
    {savedPath && <p role="status" className="notice">已保存到 {savedPath}</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </section>;
}

function DefaultSettings() {
  const { data, error, refresh } = usePageData(readDefaults);
  if (error) {
    return (
      <>
        <p role="alert" className="error">{error}</p>
        <button className="secondary" onClick={() => void refresh()}>重试</button>
      </>
    );
  }
  return data ? <DefaultAccountsForm products={data} /> : <Empty>正在读取设置…</Empty>;
}

export function OnboardingSettings() {
  return <div className="accountform"><DefaultSettings /><ExportSettings /></div>;
}
