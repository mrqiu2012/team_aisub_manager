import { EntityFilters, useLinkedScope } from "./LinkedFilters";
import React, { useEffect, useRef, useState } from "react";
import {
  KeyRound,
  Laptop,
  RefreshCw,
  UsersRound,
} from "lucide-react";
import {
  accountIdentityKey as keyOf,
  accountKey,
  accountSubscriptionShortcut,
  catalogProduct,
  deviceKey,
  employeeKey,
  group,
  matches,
  observedAccountKey,
  productName,
  provider,
  type AccountDetailTab,
  type Screen,
  type Section,
} from "./inventory";
import type {
  AccountCatalog,
  AccountInput,
  AccountPurchase,
  AccountStatusTarget,
  CatalogPerson,
  CatalogTool,
  InventoryRow,
  RegisteredAccount,
} from "./types";
import { Dialog, Empty, Field, PagedList, SearchBox, SymbolBox, Tag, formatAmount, message } from "./ui";
import { DetailTabs } from "./DetailTabs";
import { AccountActivity } from "./AccountActivity";
import { AccountDailyUsage } from "./AccountDailyUsage";
import { RemoteLogout } from "./DeviceLogoutPanel";
import { billingCycles, subscriptionExpiry } from "./subscriptionDates";
import { displayPlanName, needsPlanTier, subscriptionPlans } from "./subscriptionPlans";
import { AccountMembers } from "./TransferPanels";
import { AccountSubscriptionTab, accountSubscriptionState, FinanceDialog, SubscriptionForm } from "./FinancePages";
type Nav = (section: Section, id?: string) => void;
export const modeLabels: Record<string, string> = {
  individual: "个人专用",
  shared_login: "共享登录",
  team_seats: "团队席位",
};
const ownershipLabels: Record<string, string> = {
  unknown: "待明确",
  company: "公司持有",
  personal: "个人持有",
};
export function Select({
  label,
  children,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & { label: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      <select {...props}>{children}</select>
    </label>
  );
}
export function ProviderProductFields({
  tools,
  toolId,
  fixedProvider,
  onChange,
}: {
  tools: CatalogTool[];
  toolId: number;
  fixedProvider?: string;
  onChange: (tool: CatalogTool) => void;
}) {
  const selectedTool = tools.find((tool) => tool.id === toolId);
  const vendor = fixedProvider ?? selectedTool?.provider ?? "";
  const vendors = fixedProvider ? [fixedProvider] : [...new Set(tools.map((tool) => tool.provider))];
  return (
    <>
      <Select
        label="厂商"
        aria-label="厂商"
        value={vendor}
        disabled={!!fixedProvider}
        required
        onChange={(event) => {
          const product = catalogProduct(tools, event.target.value);
          if (product) onChange(product);
        }}
      >
        <option value="" disabled>选择厂商</option>
        {vendors.map((name) => <option key={name}>{name}</option>)}
      </Select>
      <Field label="产品" value={productName(vendor, catalogProduct(tools, vendor)?.name)} readOnly />
    </>
  );
}
function PersonSelect({
  label,
  people,
  value,
  onChange,
  required = false,
  previousName,
}: {
  label: string;
  people: CatalogPerson[];
  value: number;
  onChange: (id: number) => void;
  required?: boolean;
  previousName?: string | null;
}) {
  return (
    <Select
      label={label}
      value={value || ""}
      onChange={(e) => onChange(Number(e.target.value))}
      required={required}
    >
      <option value="">{required ? "请选择员工" : "待补充"}</option>
      {value > 0 && !people.some((person) => person.id === value) && (
        <option value={value}>{previousName || "原登记人员"}</option>
      )}
      {people.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name} · {p.no}
        </option>
      ))}
    </Select>
  );
}
export function PurchaseFields({
  purchase,
  vendor,
  mode,
  update,
  people,
  payerName,
  priceRequired,
  startDate,
}: {
  purchase: AccountPurchase;
  vendor?: string;
  mode: string;
  update: <K extends keyof AccountPurchase>(
    field: K,
    value: AccountPurchase[K],
  ) => void;
  people: CatalogPerson[];
  payerName?: string | null;
  priceRequired: boolean;
  startDate?: { label: string; min?: string; required?: boolean };
}) {
  const [priceDraft, setPriceDraft] = useState<string>();
  const personal = purchase.funding !== "company";
  const personProps = { people };
  const plans = subscriptionPlans(vendor);
  const selectedPlan = plans.find((plan) => plan.name === purchase.plan);
  return (
    <>
      <div className="planfield">
        <Select
          label="套餐档位"
          value={selectedPlan?.name || ""}
          onChange={(e) => update("plan", e.target.value)}
          required
        >
          <option value="" disabled>请选择官方套餐</option>
          <optgroup label="官方现行套餐">
            {plans.filter((plan) => !plan.legacy).map((plan) => (
              <option key={plan.name}>{plan.name}</option>
            ))}
          </optgroup>
          {plans.some((plan) => plan.legacy) && (
            <optgroup label="官方历史套餐">
              {plans.filter((plan) => plan.legacy).map((plan) => (
                <option key={plan.name}>{plan.name}</option>
              ))}
            </optgroup>
          )}
        </Select>
        {selectedPlan?.price && <small className="muted">官网参考价 {selectedPlan.price}</small>}
        {selectedPlan?.allowance && <small className="muted">{selectedPlan.allowance}</small>}
      </div>
      <Field
        label="每期金额"
        type="number"
        min="0"
        step="0.01"
        required={priceRequired}
        value={priceDraft ?? formatAmount(purchase.price, false)}
        onChange={(e) => {
          const { value, validity } = e.currentTarget;
          setPriceDraft(value);
          if (!validity.badInput && (value === "" || validity.valid)) {
            update("price", formatAmount(value, false));
          }
        }}
        onBlur={(e) => {
          const { value, validity } = e.currentTarget;
          if (!validity.badInput && (value === "" || validity.valid)) {
            setPriceDraft(undefined);
          }
        }}
      />
      <Field
        label="币种"
        required
        pattern="[A-Z]{3}"
        maxLength={3}
        value={purchase.currency}
        onChange={(e) => update("currency", e.target.value.toUpperCase())}
      />
      <Select
        label="付款周期"
        value={purchase.cycle}
        onChange={(e) => update("cycle", +e.target.value)}
      >
        {!billingCycles.has(purchase.cycle) && (
          <option value={purchase.cycle}>每 {purchase.cycle} 个月</option>
        )}
        {[...billingCycles].map(([n, l]) => (
          <option key={n} value={n}>
            {l}
          </option>
        ))}
      </Select>
      {mode === "team_seats" && (
        <Field
          label="购买席位数"
          type="number"
          min={1}
          max={10000}
          required
          value={purchase.seats || ""}
          onChange={(e) => update("seats", +e.target.value)}
        />
      )}
      <Select
        label="购买方式"
        value={personal ? "personal" : "company"}
        onChange={(e) => {
          update("funding", e.target.value === "personal" ? "" : "company");
        }}
      >
        <option value="company">公司直接购买</option>
        <option value="personal">个人购买</option>
      </Select>
      {personal && (
        <>
          <PersonSelect
            {...personProps}
            label="付款员工"
            previousName={payerName}
            value={purchase.payer}
            onChange={(id) => update("payer", id)}
            required
          />
          <Select
            label="是否报销"
            required
            value={purchase.funding}
            onChange={(e) => update("funding", e.target.value)}
          >
            <option value="">请选择</option>
            <option value="employee_reimbursed">是，整笔报销</option>
            <option value="employee_self">否，员工自费</option>
          </Select>
        </>
      )}
      <Field
        label={startDate?.label || "购买日期"}
        type="date"
        min={startDate?.min}
        required={startDate?.required}
        value={purchase.purchasedOn}
        onChange={(e) => update("purchasedOn", e.target.value)}
      />
      <Select
        label="自动续费"
        value={
          purchase.autoRenew === null ? "unknown" : String(purchase.autoRenew)
        }
        onChange={(e) =>
          update(
            "autoRenew",
            e.target.value === "unknown" ? null : e.target.value === "true",
          )
        }
      >
        <option value="unknown">待确认</option>
        <option value="true">已开启</option>
        <option value="false">已关闭</option>
      </Select>
      <Field
        label="订阅到期日"
        readOnly
        placeholder="选择购买日期后自动计算"
        value={subscriptionExpiry(purchase.purchasedOn, purchase.cycle)}
      />
    </>
  );
}
function accountInput(tools: CatalogTool[], record?: RegisteredAccount, seed?: { provider: string; login: string }): AccountInput {
  return {
    tool: record?.toolId || catalogProduct(tools, record?.provider || seed?.provider || "OpenAI")?.id || tools[0]?.id || 0,
    login: record?.login || seed?.login || "",
    method: record?.method || "",
    ownership: record?.ownership || "unknown",
    mode: record?.mode || "individual",
    registeredBy: record?.registrantId || 0,
    currentUser: 0,
    purchase: null,
    existingSubscription: 0,
  };
}

function Entry({
  catalog,
  seed,
  record,
  heading = "账号基本信息",
  submit,
  back,
}: {
  catalog: AccountCatalog;
  seed?: { provider: string; login: string };
  record?: RegisteredAccount;
  heading?: string;
  submit: (input: AccountInput) => Promise<void>;
  back: () => void;
}) {
  const tools = record
    ? catalog.tools.filter((entry) => entry.provider === record.provider)
    : catalog.tools;
  const [form, setForm] = useState(() => accountInput(tools, record, seed));
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const change = <K extends keyof AccountInput>(k: K, v: AccountInput[K]) =>
    setForm((s) => ({ ...s, [k]: v }));
  const personProps = { people: catalog.people };
  return (
    <form
      className="accountform"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setError("");
        setBusy(true);
        try {
          await submit(form);
        } catch (e) {
          setError(message(e));
        } finally {
          setBusy(false);
        }
      }}
    >
      <section className="panel">
        <h2>{heading}</h2>
        <div className="entrygrid">
          <ProviderProductFields
            tools={tools}
            toolId={form.tool}
            fixedProvider={record?.provider || seed?.provider}
            onChange={(tool) => change("tool", tool.id)}
          />
          <Field
            label="登录账号"
            placeholder="邮箱或其他登录标识"
            value={form.login}
            onChange={(e) => change("login", e.target.value)}
            maxLength={320}
            required
          />
          <Select
            label="登录方式"
            value={form.method}
            onChange={(e) => change("method", e.target.value)}
          >
            {[
              "",
              "邮箱",
              "Google",
              "Apple",
              "Microsoft",
              "企业 SSO",
              "其他",
            ].map((x) => (
              <option key={x} value={x}>
                {x || "待补充"}
              </option>
            ))}
          </Select>
          <Select
            label="账号归属"
            value={form.ownership}
            onChange={(e) => change("ownership", e.target.value)}
          >
            {Object.entries(ownershipLabels).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
          {!record && (
            <PersonSelect
              {...personProps}
              label="当前使用人"
              value={form.currentUser || 0}
              onChange={(id) => change("currentUser", id)}
            />
          )}
          <PersonSelect
            {...personProps}
            label="注册人"
            previousName={record?.registrant}
            value={form.registeredBy}
            onChange={(id) => change("registeredBy", id)}
          />
        </div>
      </section>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="entryactions">
        <button
          type="button"
          className="secondary"
          onClick={back}
          disabled={busy}
        >
          取消
        </button>
        <button disabled={busy}>{busy ? "正在保存…" : "保存账号"}</button>
      </div>
    </form>
  );
}
function AccountInfo({ item, vendor, login, modify }: {
  item?: RegisteredAccount;
  vendor: string;
  login: string;
  modify?: () => void;
}) {
  const fields = [
    ["厂商", vendor],
    ["产品", productName(vendor)],
    ["登录账号", login],
    ["登录方式", item?.method],
    ["账号归属", ownershipLabels[item?.ownership || "unknown"]],
    ["当前使用人", item?.memberNames.join("、")],
    ["注册人", item?.registrant],
  ];
  if (item?.disabledOn) fields.push(["停用日期", item.disabledOn]);
  return (
    <section className="panel registration">
      <div className="sectionhead">
        <h2>账号基本信息</h2>
        <div className="actions">
          {modify && <button className="secondary" onClick={modify}>编辑账号</button>}
        </div>
      </div>
      <dl>
        {fields.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value || "待补充"}</dd>
            </div>
        ))}
      </dl>
    </section>
  );
}

function AccountModeDialog({ currentMode, close, saveMode }: {
  currentMode: string;
  close: () => void;
  saveMode: (mode: string) => Promise<void>;
}) {
  const [mode, setMode] = useState(currentMode);
  return (
    <FinanceDialog title="使用设置" label="保存使用方式" close={close} save={async () => {
      if (mode !== currentMode) await saveMode(mode);
      close();
    }}>
      <Select label="使用方式" value={mode} onChange={event => setMode(event.target.value)}>
        {Object.entries(modeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </Select>
    </FinanceDialog>
  );
}

const accountTabLabels: Record<AccountDetailTab, string> = {
  info: "基本信息",
  subscription: "订阅",
  people: "使用人",
  devices: "设备使用",
  usage: "Token 用量",
  activity: "账号日志",
};

export function AccountPages({
  screen,
  rows,
  change,
  changeListPage,
  open,
  back,
  saved,
  refreshInventory,
  selectTab,
}: {
  screen: Screen;
  rows: InventoryRow[];
  change: (q: string) => void;
  changeListPage: (page: number) => void;
  open: Nav;
  back: () => void;
  saved: (id: string, tab?: AccountDetailTab) => Promise<void>;
  refreshInventory: () => Promise<void>;
  selectTab: (tab: AccountDetailTab) => void;
}) {
  const linked = useLinkedScope();
  const [catalog, setCatalog] = useState<AccountCatalog>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [statusChange, setStatusChange] = useState<{ target: AccountStatusTarget; reactivate: boolean }>(),
    [changingStatus, setChangingStatus] = useState(false),
    [statusError, setStatusError] = useState("");
  const request = useRef(0);
  const [editing, setEditing] = useState<string>();
  const [modeAccount, setModeAccount] = useState<string>();
  async function reload(showBusy = true) {
    const n = ++request.current;
    if (showBusy) setBusy(true);
    try {
      const c = await window.team.accountCatalog();
      if (n === request.current) {
        setCatalog(c);
        setError("");
      }
    } catch (e) {
      if (n === request.current) setError(message(e));
    } finally {
      if (n === request.current) setBusy(false);
    }
  }
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await reload(false);
      if (!stopped) timer = setTimeout(poll, 5000);
    }
    void poll();
    return () => {
      stopped = true;
      request.current++;
      clearTimeout(timer);
    };
  }, []);
  const observed = group(rows, accountKey),
    records = new Map(
      (catalog?.records || []).map((r) => [keyOf(r.provider, r.login), r]),
    );
  const disabled = new Map<string, RegisteredAccount>();
  for (const record of catalog?.disabledRecords || []) {
    const key = keyOf(record.provider, record.login);
    if (!records.has(key) && !disabled.has(key)) disabled.set(key, record);
  }
  const disabledReports = group(catalog?.disabledReports || [], (row) =>
    row.Login ? keyOf(provider(row), row.Login) : "",
  );
  const refresh = (
    <button className="secondary" disabled={busy} onClick={() => void reload()}>
      <RefreshCw size={15} />
      刷新登记
    </button>
  );
  const feedback = error && (
    <p className="error" role="alert">
      {error} {refresh}
    </p>
  );
  function confirmStatusChange(target: AccountStatusTarget, reactivate = false) {
    setStatusError("");
    setStatusChange({ target, reactivate });
  }
  const verb = statusChange?.reactivate ? "启用" : "停用";
  const statusDialog = statusChange && (
    <Dialog title={verb + "账号"} close={() => !changingStatus && setStatusChange(undefined)}>
      <p>{verb} <strong>{statusChange.target.login}</strong>？{statusChange.reactivate
        ? "账号会恢复为可用状态。已释放的订阅席位和已结束的使用人关系可重新分配。"
        : "账号会标为已停用，关联席位将释放，历史记录仍可查看。订阅可在服务商处取消，设备可在对应客户端退出。"}</p>
      {statusError && <p className="error" role="alert">{statusError}</p>}
      <div className="entryactions">
        <button className="secondary" disabled={changingStatus} onClick={() => setStatusChange(undefined)}>取消</button>
        <button className={statusChange.reactivate ? undefined : "deleteaccount"} disabled={changingStatus} onClick={async () => {
          setChangingStatus(true);
          setStatusError("");
          try {
            const { target, reactivate } = statusChange;
            if (reactivate) await window.team.reactivateAccount(target);
            else await window.team.retireAccount(target);
            await Promise.all([reload(), refreshInventory()]);
            setEditing(undefined);
            setStatusChange(undefined);
          } catch (e) {
            setStatusError(message(e));
          } finally {
            setChangingStatus(false);
          }
        }}>{changingStatus ? `正在${verb}…` : `确认${verb}`}</button>
      </div>
    </Dialog>
  );
  if (!catalog) return <>{feedback || <Empty>正在加载账号台账…</Empty>}</>;
  const activePeople = new Map(catalog.people.map(person => [person.id, person]));
  const activeEmployeeNos = new Set(catalog.people.map(person => person.no));
  const currentMembers = (record: RegisteredAccount) => record.memberIds
    .map(id => activePeople.get(id))
    .filter(person => person !== undefined);
  const confirmedPeople = (reports: InventoryRow[]) => group(reports.filter(row =>
    row.ConfirmedAt && !row.InactiveBinding && !row.PriorCustody && !row.LoginBlocked &&
    activeEmployeeNos.has(row.EmployeeNo)), employeeKey);
  const refreshed = async () => { await Promise.all([reload(), refreshInventory()]); };
  const saveAccount = async (input: AccountInput, record?: RegisteredAccount) => {
    const result = record
      ? await window.team.editAccount(record.id, input, record.subscription || 0)
      : await window.team.createAccount(input);
    await refreshed();
    setEditing(undefined);
    await saved("registered:" + result.id);
  };
  const addingSubscription = !!screen.id?.startsWith(accountSubscriptionShortcut);
  const accountRoute = addingSubscription ? screen.id?.slice(accountSubscriptionShortcut.length) : screen.id;
  const registeredRoute = /^registered:(\d+)$/.exec(accountRoute || "");
  const linkedAccount = registeredRoute && [...catalog.records, ...(catalog.disabledRecords || [])]
    .find(record => record.id === Number(registeredRoute[1]));
  if (registeredRoute && !linkedAccount) return <Empty>当前台账没有该账号。</Empty>;
  const id = linkedAccount ? keyOf(linkedAccount.provider, linkedAccount.login) : accountRoute;
  if (id === "new:") {
    return (
      <>
        {feedback}
        <Entry key={id} catalog={catalog} back={back} submit={saveAccount} />
      </>
    );
  }
  if (id) {
    const inactive = linkedAccount ? (linkedAccount.disabledOn ? linkedAccount : undefined) : disabled.get(id);
    const item = linkedAccount || records.get(id) || inactive,
      rr = inactive
        ? disabledReports.get(id) || []
        : rows.filter((row) => observedAccountKey(row) === id),
      first = rr[0];
    let identity: unknown;
    try {
      identity = JSON.parse(id);
    } catch {
      identity = undefined;
    }
    const historyKey = Array.isArray(identity) && identity.length === 2 &&
      identity.every(part => typeof part === "string" && part.length > 0) ? identity as [string, string] : undefined;
    const summaryRows = inactive
      ? rr
      : rr.filter((row) => !row.InactiveBinding);
    const currentPeople = item && !inactive ? currentMembers(item) : [];
    const userCount = item ? currentPeople.length : confirmedPeople(summaryRows).size;
    if (!item && !first && !historyKey)
      return (
        <>
          {feedback}
          <Empty>当前台账没有该账号。</Empty>
          {refresh}
        </>
      );
    const target = {
      provider: item?.provider || (first ? provider(first) : historyKey![0]),
      login: item?.login || first?.Login || historyKey![1],
    };
    const resolveAccount = async () => item?.id ?? (await window.team.ensureObservedAccount(target)).id;
    if (addingSubscription) {
      const { canAdd, hasSubscription } = accountSubscriptionState(item);
      if (inactive) return <Empty>当前账号已停用。</Empty>;
      if (!item && !first) return <Empty>当前没有检测到该账号。</Empty>;
      if (screen.subscriptionTaskPlan !== undefined && hasSubscription) return <Empty>当前账号已登记订阅。</Empty>;
      if (!canAdd) return <Empty>请先补充当前订阅的到期日，再登记下一期。</Empty>;
      return <SubscriptionForm
        key={screen.id}
        catalog={catalog}
        initialAccount={item?.id ?? 0}
        accountShortcut={hasSubscription}
        detectedAccount={item ? undefined : { ...target, resolve: resolveAccount }}
        subscriptionTaskPlan={screen.subscriptionTaskPlan}
        close={back}
        saved={async () => {
          await refreshed();
          await saved(item ? "registered:" + item.id : id, "subscription");
        }}
      />;
    }
    const usageSummary = [
      {
        label: inactive ? "历史关联员工" : "使用人数",
        value: inactive ? group(summaryRows, employeeKey).size : userCount,
        icon: UsersRound,
      },
      {
        label: inactive ? "历史设备" : "使用设备",
        value: group(summaryRows, deviceKey).size,
        icon: Laptop,
      },
    ];
    const activeTab = screen.accountTab ?? "info";
    const readAccount = async () => {
      if (item) return item;
      const id = await resolveAccount();
      const current = (await window.team.accountCatalog()).records.find(record => record.id === id);
      if (!current) throw Error("账号已停用或不存在");
      return current;
    };
    const editor = editing === id && !inactive && (
      <Entry
        key={screen.id}
        catalog={catalog}
        record={item}
        seed={item ? undefined : target}
        heading="编辑账号"
        back={() => setEditing(undefined)}
        submit={async input => {
          const current = await readAccount();
          await saveAccount({ ...input, mode: current.mode || "individual" }, current);
        }}
      />
    );
    const detectedPlan = summaryRows.find(row => row.Plan)?.Plan;
    const detectedPeople = [...group(summaryRows, employeeKey).values()].map(([row]) => row.Name || row.EmployeeNo);
    const editableMode = !inactive && !item?.subscription && !item?.hasScheduledSubscription && !item?.membersManaged;
    return (
      <>
        {feedback}
        <div className="panel identity accountidentity">
          <SymbolBox large icon={KeyRound} />
          <div>
            <h2>{target.login}</h2>
            <p>
              {target.provider} ·{" "}
              {inactive ? "已停用" : item ? "已登记" : "检测到的登录账号"}
            </p>
          </div>
          <div className="accountidentitymetrics" role="group" aria-label="账号使用统计">
            {usageSummary.map(({ label, value, icon }) => (
              <div key={label} className="accountidentitymetric">
                <SymbolBox icon={icon} />
                <dl><dt>{label}</dt><dd>{value}</dd></dl>
              </div>
            ))}
          </div>
          <button className={inactive ? "secondary accountstatusaction" : "textlink deleteaccount accountstatusaction"}
            onClick={() => confirmStatusChange({ id: item?.id ?? 0, ...target }, !!inactive)}>
            {inactive ? "启用账号" : "停用账号"}
          </button>
        </div>
        <DetailTabs<AccountDetailTab> key={screen.id} label="账号详情" labels={accountTabLabels} selected={activeTab} select={tab => {
          setEditing(undefined);
          selectTab(tab);
        }} tabs={[
          { id: "info", content: editor ||
            <AccountInfo item={item} vendor={target.provider} login={target.login}
              modify={inactive ? undefined : () => setEditing(id)} /> },
          { id: "subscription", content: <AccountSubscriptionTab key={id} account={item}
            detectedAccount={item ? undefined : { ...target, plan: detectedPlan, resolve: resolveAccount }}
            catalog={catalog} open={open} changed={refreshed} /> },
          { id: "people", content: <>
              <AccountMembers key={id} account={item} currentPeople={currentPeople} detectedPeople={detectedPeople}
                login={target.login} people={catalog.people} reports={summaryRows} resolveAccount={resolveAccount} changed={refreshed}
                settings={editableMode ? () => setModeAccount(id) : undefined} />
              {editableMode && modeAccount === id && <AccountModeDialog currentMode={item?.mode || "individual"}
                close={() => setModeAccount(undefined)} saveMode={async mode => {
                  const account = await readAccount();
                  await window.team.editAccount(account.id, { ...accountInput(catalog.tools, account), mode }, account.subscription || 0);
                  await refreshed();
                }} />}
            </> },
          { id: "devices", content: <RemoteLogout target={target} rows={rr} open={open} onUpdate={() => { void refreshInventory(); }} /> },
          { id: "usage", content: item ?
            <AccountDailyUsage key={item.id} id={item.id} openReport={() => open("Token 用量", "account:" + id)} /> :
            <section className="panel">
              <div className="sectionhead"><h2>Token 用量</h2>
                <button className="secondary" onClick={() => open("Token 用量", "account:" + id)}>查看用量分析</button>
              </div>
              <Empty>暂无每日用量汇总。</Empty>
            </section> },
          { id: "activity", content: <AccountActivity key={id} accountId={item?.id || 0} {...target}
            resolveObserved={item ? undefined : resolveAccount} refreshAccount={refreshed} /> },
        ]} />
        {statusDialog}
      </>
    );
  }
  const q = screen.query.trim().toLowerCase();
  const ids = [
    ...new Set([...records.keys(), ...observed.keys(), ...disabled.keys()]),
  ].filter(linked.account).filter((k) => {
    const m = records.get(k) || disabled.get(k);
    return (
      !q ||
      [m?.login, m?.provider, m?.tool, m?.registrant, m?.plan, m?.plan && displayPlanName(m.provider, m.plan), ...(m?.memberNames || [])].some(
        (v) => v?.toLowerCase().includes(q),
      ) ||
      (disabled.has(k) ? disabledReports : observed)
        .get(k)
        ?.some((r) => matches(r, q))
    );
  });
  return (
    <>
      {feedback}
      <div className="directorytools account-tools">
        <EntityFilters extraActive={!!screen.query} clearExtra={() => change("")}>
        <SearchBox label="搜索账号" value={screen.query} change={change} />
        </EntityFilters>
        <span className="muted">共 {ids.length} 个</span>
        {refresh}
      </div>
      {ids.length ? (
        <PagedList items={ids} label="账号列表" page={screen.listPage ?? 1} change={changeListPage}>
          {pageRows => (
            <div
              className="accountlist scroll"
              role="region"
              aria-label="账号列表滚动区域"
              tabIndex={0}
            >
              <table aria-label="账号列表">
                <colgroup>
                  <col className="accountcol-login" />
                  <col className="accountcol-provider" />
                  <col className="accountcol-plan" />
                  <col className="accountcol-price" />
                  <col className="accountcol-date" span={2} />
                  <col className="accountcol-device" />
                  <col className="accountcol-person" />
                  <col className="accountcol-count" />
                  <col className="accountcol-status" />
                  <col className="accountcol-actions" />
                </colgroup>
                <thead>
                  <tr>
                    <th scope="col">登录账号</th>
                    <th scope="col">服务商</th>
                    <th scope="col">当前套餐</th>
                    <th scope="col">本期价格</th>
                    <th scope="col" title="订阅购买日期">
                      订阅时间
                    </th>
                    <th scope="col">到期时间</th>
                    <th scope="col">登录设备</th>
                    <th scope="col">使用人</th>
                    <th scope="col">使用人数</th>
                    <th scope="col">账号状态</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((k) => {
                    const inactive = disabled.get(k);
                    const record = records.get(k) || inactive;
                    const reports =
                      (inactive ? disabledReports : observed).get(k) || [];
                    const first = reports[0];
                    const login = record?.login || first?.Login;
                    const vendor = record?.provider || (first && provider(first));
                    const plan =
                      record?.plan || reports.find((report) => report.Plan)?.Plan;
                    const cycle = record?.cycle
                      ? billingCycles.get(record.cycle) || `每 ${record.cycle} 个月`
                      : "";
                    const devices = group(reports, deviceKey);
                    const members = record && !inactive ? currentMembers(record) : [];
                    const users = inactive ? inactive.memberNames : record ? members.map(person => person.name) :
                      [...group(reports, employeeKey).values()].map(([report]) => report.Name || report.EmployeeNo);
                    const userCount = inactive ? 0 : record ? members.length : confirmedPeople(reports).size;
                    const detail = record ? "registered:" + record.id : k;
                    const { canAdd } = accountSubscriptionState(record);
                    return (
                      <tr key={k} onClick={() => open("账号", detail)}>
                        <td>
                          <button
                            className="textlink accountlistlogin"
                            type="button"
                          >
                            <SymbolBox icon={KeyRound} />
                            <strong>{login}</strong>
                          </button>
                        </td>
                        <td>{vendor || "—"}</td>
                        <td>
                          {plan ? <span>{displayPlanName(vendor, plan)}</span> : <span className="muted">—</span>}
                          {needsPlanTier(vendor, plan) && <small>档位待确认</small>}
                        </td>
                        <td>
                          {record?.price != null ? (
                            <>
                              <span className="accountnumber">
                                {record.currency}{" "}
                                {formatAmount(record.price)}
                              </span>
                              {cycle && (
                                <small>
                                  {record.mode === "team_seats"
                                    ? `${cycle} · 团队订阅`
                                    : cycle}
                                </small>
                              )}
                            </>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td>
                          {record?.purchased ? (
                            <time
                              className="accountnumber"
                              dateTime={record.purchased}
                            >
                              {record.purchased}
                            </time>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td>
                          {record?.expiry ? (
                            <time
                              className="accountnumber"
                              dateTime={record.expiry}
                            >
                              {record.expiry}
                            </time>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td>
                          {devices.size ? (
                            [...devices].map(([id, [report]]) => (
                              <div key={id}>{report.Host || "设备名待上报"}</div>
                            ))
                          ) : (
                            <span className="muted">暂无登录设备</span>
                          )}
                          {inactive && devices.size > 0 && <small>历史设备</small>}
                        </td>
                        <td>
                          {users.length ? (
                            <div title={inactive ? "历史使用人" : record ? "当前使用人" : "检测设备领用人"}>{users.join("、")}</div>
                          ) : (
                            <span className="muted">
                              {reports.length ? "未分配人员" : "待补充"}
                            </span>
                          )}
                        </td>
                        <td className="accountnumber">{userCount}</td>
                        <td>
                          <Tag tone={record && !inactive ? "green" : "neutral"}>
                            {inactive ? "已停用" : record ? "已登记" : "自动检测"}
                          </Tag>
                        </td>
                        <td className="accountactions" onClick={event => event.stopPropagation()}>
                          <button
                            className="textlink"
                            onClick={() => open("账号", detail)}
                          >
                            详情
                          </button>
                          {inactive ? (
                            <button className="textlink" onClick={() => confirmStatusChange({
                              id: inactive.id, provider: inactive.provider, login: inactive.login,
                            }, true)}>启用</button>
                          ) : (
                            <>
                              <button className="textlink"
                                disabled={!canAdd}
                                title={canAdd ? undefined : "请先补充当前订阅的到期日"}
                                onClick={() => open("账号", accountSubscriptionShortcut + detail)}>
                                新增订阅
                              </button>
                              {login && vendor && <button className="textlink deleteaccount"
                                onClick={() => confirmStatusChange({ id: record?.id ?? 0, provider: vendor, login })}>
                                停用
                              </button>}
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PagedList>
      ) : (
        <Empty>
          {q || linked.kinds.some(k => linked.values[k]) ? "没有匹配的账号" : "暂无账号，可从右上角录入第一个账号。"}
        </Empty>
      )}
      {statusDialog}
    </>
  );
}
