import { EntityFilters, FilterField, useLinkedScope } from "./LinkedFilters";
import React, { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { ProviderProductFields, PurchaseFields, Select } from "./AccountPages";
import { displayPlanLabel, displayPlanName, findOfficialPlan, needsPlanTier } from "./subscriptionPlans";
import { ReportPanel, ReportTabs, reportTabId, type ReportTab } from "./ReportTabs";
import { reportGrain, reportRange, validReportRange, type ReportRange } from "./reportDates";
import { financeAmount, financeDimensions, financeUnits, rankExpenses, type FinanceDimension } from "./financeRanking";
import type { FinanceGrain } from "./FinanceBoard";
import { catalogProduct, type Screen, type Section } from "./inventory";
import type {
  AccountCatalog,
  AccountPurchase,
  RegisteredAccount,
  PostingInput,
  RenewalStatus,
  SubscriptionInput,
  SubscriptionRecord,
  WalletEntry,
} from "./types";
import { Dialog, Empty, Field, PagedList, formatAmount, message, PostingTag, Tag, teamDate } from "./ui";
import "./financeBoard.css";

type Open = (section: Section, id?: string) => void;
const funding = {
  company: "公司直付",
  employee_reimbursed: "个人购买 · 整笔报销",
  employee_self: "员工自费",
};
type Funding = keyof typeof funding;
type ExpenseEntry = WalletEntry & { kind: Funding };
type AlternateSave = { label: string; save: () => Promise<void> };
type DetectedSubscriptionAccount = {
  provider: string;
  login: string;
  plan?: string | null;
  resolve: () => Promise<number>;
};
const money = (amount: string | null, currency: string | null) =>
  amount === null
    ? "—"
    : `${currency || ""} ${formatAmount(amount)}`.trim();
const accountID = (provider: string, login: string) =>
  JSON.stringify([provider, login.trim().toLowerCase()]);

export function usePageData<T>(read: () => Promise<T>, enabled = true) {
  const [data, setData] = useState<T>(),
    [error, setError] = useState("");
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++request.current;
    try {
      const next = await read();
      if (request.current === current) {
        setData(next);
        setError("");
      }
    } catch (e) {
      if (request.current === current) setError(message(e));
    }
  }, [read]);
  useEffect(() => {
    if (!enabled) {
      setData(undefined);
      setError("");
      return;
    }
    void refresh();
    return () => {
      request.current++;
    };
  }, [refresh, enabled]);
  return { data, error, refresh };
}
const readSubscriptions = () => window.team.subscriptions();
const readCatalog = () => window.team.accountCatalog();
const readWallet = () => window.team.wallet();
const FinanceBoard = lazy(() => import("./FinanceBoard"));

function FinanceForm({
  label,
  close,
  children,
  save,
  alternateSave,
  onSaving,
}: React.PropsWithChildren<{
  label: string;
  close: () => void;
  save: () => Promise<void>;
  alternateSave?: AlternateSave;
  onSaving?: (saving: boolean) => void;
}>) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <form
      className="accountform"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        onSaving?.(true);
        setError("");
        try {
          const submitter = (event.nativeEvent as SubmitEvent).submitter;
          await (submitter instanceof HTMLButtonElement && submitter.value === "alternate" && alternateSave
            ? alternateSave.save()
            : save());
        } catch (e) {
          setError(message(e));
        } finally {
          setBusy(false);
          onSaving?.(false);
        }
      }}
    >
      {children}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="entryactions">
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={close}
        >
          取消
        </button>
        {alternateSave && (
          <button type="submit" value="alternate" className="secondary" disabled={busy}>{alternateSave.label}</button>
        )}
        <button disabled={busy}>{busy ? "正在保存…" : label}</button>
      </div>
    </form>
  );
}

export function FinanceDialog({
  title,
  label,
  close,
  save,
  alternateSave,
  children,
}: React.PropsWithChildren<{
  title: string;
  label: string;
  close: () => void;
  save: () => Promise<void>;
  alternateSave?: AlternateSave;
}>) {
  const [saving, setSaving] = useState(false);
  return (
    <Dialog
      title={title}
      close={() => {
        if (!saving) close();
      }}
    >
      <FinanceForm label={label} close={close} save={save} alternateSave={alternateSave} onSaving={setSaving}>
        {children}
      </FinanceForm>
    </Dialog>
  );
}

export function SubscriptionForm({
  catalog,
  record,
  initialAccount,
  accountShortcut,
  detectedAccount,
  subscriptionTaskPlan,
  close,
  saved,
}: {
  catalog: AccountCatalog;
  record?: SubscriptionRecord;
  initialAccount: number;
  accountShortcut: boolean;
  detectedAccount?: DetectedSubscriptionAccount;
  subscriptionTaskPlan?: string | null;
  close: () => void;
  saved: (id: number) => Promise<void>;
}) {
  const account = catalog.records.find((entry) => entry.id === initialAccount);
  const fixedProvider = record?.provider || account?.provider || detectedAccount?.provider;
  const tools = fixedProvider
    ? catalog.tools.filter((tool) => tool.provider === fixedProvider)
    : catalog.tools;
  const [operation] = useState(() => crypto.randomUUID());
  const [tool, setTool] = useState(
    record?.toolId ||
      catalogProduct(tools, fixedProvider || tools[0]?.provider || "")?.id ||
      0,
  );
  const [selectedAccount, setSelectedAccount] = useState(0);
  const linked = account?.id ?? selectedAccount;
  const today = teamDate();
  const previous = accountShortcut ? account : undefined;
  const renewalStart = previous?.renewalStart;
  const defaultStart = renewalStart && renewalStart > today ? renewalStart : today;
  const vendor = tools.find((item) => item.id === tool)?.provider;
  const [purchase, setPurchase] = useState<AccountPurchase>({
    plan: findOfficialPlan(vendor, record?.plan || previous?.plan || subscriptionTaskPlan)?.name ?? "",
    price: record ? (record.price ?? "") : formatAmount(previous?.price ?? "", false),
    currency: record?.currency || previous?.currency || "CNY",
    funding: record?.funding || previous?.funding || "company",
    payer: record?.payerId || previous?.payerId || 0,
    cycle: record?.cycle || previous?.cycle || 1,
    seats: record?.seats || previous?.seats || 1,
    purchasedOn: record?.purchased || (accountShortcut ? defaultStart : ""),
    autoRenew: record?.autorenew ?? previous?.autorenew ?? null,
  });
  const candidates = catalog.records.filter(
    (item) =>
      item.provider === vendor &&
      !item.hasScheduledSubscription &&
      (!item.subscription || (!!item.expiry && item.expiry <= teamDate())),
  );
  const linkedAccount = account ?? candidates.find((item) => item.id === linked);
  const teamPlan = findOfficialPlan(vendor, purchase.plan)?.teamSeats;
  const mode = record?.mode || linkedAccount?.mode || (teamPlan ? "team_seats" : "individual");
  const [confirmPosting, setConfirmPosting] = useState(false);
  async function saveSubscription(posting?: PostingInput) {
    const input: SubscriptionInput = {
      posting,
      operation,
      tool,
      mode,
      accountId: record ? 0 : detectedAccount ? await detectedAccount.resolve() : linked,
      accountShortcut,
      purchase: {
        ...purchase,
        seats: mode === "team_seats" ? purchase.seats : 1,
        payer: purchase.funding === "company" ? 0 : purchase.payer,
      },
    };
    const result = record
      ? await window.team.editSubscription(record.id, input)
      : await window.team.createSubscription(input);
    await saved(result.id);
  }
  return (
    <>
      <FinanceForm
        close={close}
        label={record ? "保存订阅" : "保存并入账"}
        alternateSave={record ? undefined : { label: "保存为未入账", save: () => saveSubscription() }}
        save={async () => {
          if (record) return saveSubscription();
          if (!purchase.purchasedOn) throw Error("入账前请填写购买日期或订阅开始日期");
          setConfirmPosting(true);
        }}
      >
        <section className="panel">
          <div className="entrygrid">
            <ProviderProductFields
              tools={tools}
              toolId={tool}
              fixedProvider={fixedProvider}
              onChange={(nextTool) => {
                if (nextTool.provider !== vendor) {
                  setPurchase((previous) => ({ ...previous, plan: "", seats: 1 }));
                  setSelectedAccount(0);
                }
                setTool(nextTool.id);
              }}
            />
            {!record && (
              <Select
                label="关联账号"
                value={linked}
                disabled={!!account || !!detectedAccount}
                onChange={(event) => setSelectedAccount(Number(event.target.value))}
              >
                <option value={0}>{detectedAccount?.login ?? "稍后关联"}</option>
                {candidates.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.login}
                  </option>
                ))}
                {linked > 0 &&
                  !candidates.some((item) => item.id === linked) &&
                  account && <option value={linked}>{account.login}</option>}
              </Select>
            )}
            <PurchaseFields
              key={vendor}
              purchase={purchase}
              vendor={vendor}
              mode={mode}
              update={(field, value) =>
                setPurchase((previous) => ({ ...previous, [field]: value }))
              }
              people={catalog.people}
              payerName={
                catalog.people.find((item) => item.id === (record?.payerId || previous?.payerId))?.name
              }
              priceRequired={!record}
              startDate={accountShortcut ? { label: "订阅开始日期", min: renewalStart || undefined, required: true } : undefined}
            />
          </div>
          {accountShortcut && (
            <p className="muted">
              {renewalStart
                ? `下一期可从 ${renewalStart} 开始，原订阅记录会保留。`
                : "实付日期可在入账时登记。"}
            </p>
          )}
        </section>
      </FinanceForm>
      {confirmPosting && (
        <PostingDialog
          record={{ label: purchase.plan, price: purchase.price, currency: purchase.currency, funding: purchase.funding, purchased: purchase.purchasedOn }}
          close={() => setConfirmPosting(false)}
          submit={saveSubscription}
        />
      )}
    </>
  );
}

type PostingSummary = Pick<SubscriptionRecord, "label" | "price" | "currency" | "funding" | "purchased">;

function PostingDialog({
  record,
  close,
  submit,
}: {
  record: PostingSummary;
  close: () => void;
  submit: (posting: PostingInput) => Promise<void>;
}) {
  const today = teamDate();
  const [paidOn, setPaidOn] = useState(
      record.purchased && record.purchased <= today ? record.purchased : today,
    ),
    [reimbursedOn, setReimbursedOn] = useState(today),
    [note, setNote] = useState("");
  const reimbursed = record.funding === "employee_reimbursed";
  return (
    <FinanceDialog
      title="订阅入账"
      label="确认入账"
      close={close}
      save={() => submit({ paidOn, reimbursedOn: reimbursed ? reimbursedOn : "", note })}
    >
      <p>
        <strong>{record.label}</strong> · {money(record.price, record.currency)}
      </p>
      <p className="muted">
        {record.funding === "employee_self"
          ? "记为员工自费，财务余额保持不变。"
          : reimbursed
            ? "按全额报销日期记入财务支出。"
            : "按实际付款日期记入财务支出。"}
      </p>
      <Field
        label="实际付款日期"
        type="date"
        max={today}
        value={paidOn}
        required
        onChange={(event) => setPaidOn(event.target.value)}
      />
      {reimbursed && (
        <Field
          label="实际报销日期"
          type="date"
          min={paidOn}
          max={today}
          required
          value={reimbursedOn}
          onChange={(event) => setReimbursedOn(event.target.value)}
        />
      )}
      <Field
        label="备注"
        value={note}
        maxLength={300}
        onChange={(event) => setNote(event.target.value)}
      />
    </FinanceDialog>
  );
}

function AttachDialog({
  record,
  catalog,
  close,
  saved,
}: {
  record: SubscriptionRecord;
  catalog: AccountCatalog;
  close: () => void;
  saved: () => Promise<void>;
}) {
  const [accountId, setAccountId] = useState("");
  const eligible = catalog.records.filter(
    (item) =>
      item.provider === record.provider &&
      !item.hasScheduledSubscription &&
      (!item.subscription || (!!item.expiry && item.expiry <= teamDate())) &&
      item.subscription !== record.id,
  );
  return (
    <Dialog title="关联账号" close={close}>
      {eligible.length ? (
        <FinanceForm
          label="确认关联"
          close={close}
          save={async () => {
            await window.team.attachSubscription(record.id, Number(accountId));
            await saved();
          }}
        >
          <Select
            label="登录账号"
            required
            value={accountId}
            onChange={(event) => setAccountId(event.target.value)}
          >
            <option value="">选择同服务商账号</option>
            {eligible.map((item) => (
              <option key={item.id} value={item.id}>
                {item.login}
              </option>
            ))}
          </Select>
        </FinanceForm>
      ) : (
        <Empty>暂无可关联的同服务商账号。可以先在「账号」页录入。</Empty>
      )}
    </Dialog>
  );
}

const renewalStatus = (value: boolean | null): RenewalStatus =>
  value === null ? "unknown" : value ? "on" : "off";
const renewalLabels = { on: "已开启", off: "已关闭", unknown: "待确认" };

function RenewalDialog({
  record,
  close,
  saved,
}: {
  record: SubscriptionRecord;
  close: () => void;
  saved: () => Promise<void>;
}) {
  const [status, setStatus] = useState(renewalStatus(record.autorenew));
  return (
    <FinanceDialog
      title="登记续费状态"
      label="保存状态"
      close={close}
      save={async () => {
        await window.team.recordRenewal(record.id, status);
        await saved();
      }}
    >
      <p>
        <strong>{record.label}</strong> · {record.provider}
      </p>
      <p className="muted">请先在服务商处核对或变更自动续费，再登记结果。</p>
      <Select
        label="自动续费"
        value={status}
        onChange={(event) => setStatus(event.target.value as RenewalStatus)}
      >
        {Object.entries(renewalLabels).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </Select>
    </FinanceDialog>
  );
}

export function accountSubscriptionState(account?: RegisteredAccount) {
  const active = !account?.disabledOn;
  const hasSubscription = !!account?.subscription || !!account?.hasScheduledSubscription;
  const canAdd = active && (!hasSubscription || !!(account?.renewalStart || account?.expiry));
  return { active, hasSubscription, canAdd };
}

export function AccountSubscriptionTab({ account, detectedAccount, catalog, open, changed }: {
  account?: RegisteredAccount;
  detectedAccount?: DetectedSubscriptionAccount;
  catalog: AccountCatalog;
  open: Open;
  changed: () => Promise<void>;
}) {
  const id = account?.id;
  const read = useCallback(() => id ? window.team.subscriptions(id) : Promise.resolve([]), [id]);
  const { data, error, refresh } = usePageData(read);
  const [action, setAction] = useState<
    { kind: "create" } | { kind: "edit" | "post"; record: SubscriptionRecord }
  >();
  const close = () => setAction(undefined);
  async function saved() {
    await Promise.all([refresh(), changed()]);
    close();
  }
  const { active, hasSubscription, canAdd } = accountSubscriptionState(account);
  const createLabel = hasSubscription ? "新增订阅" : "登记订阅";
  if (action?.kind === "create" || action?.kind === "edit") {
    return (
      <section className="accountsubscriptionform">
        <h2>{action.kind === "edit" ? "编辑订阅" : createLabel}</h2>
        <SubscriptionForm
          catalog={catalog}
          record={action.kind === "edit" ? action.record : undefined}
          initialAccount={id ?? 0}
          detectedAccount={detectedAccount}
          accountShortcut={action.kind === "create" && hasSubscription}
          close={close}
          saved={saved}
        />
      </section>
    );
  }
  const order = (record: SubscriptionRecord) => active && record.id === account?.subscription ? 0 : record.scheduled ? 1 : 2;
  const subscriptions = [...(data ?? [])].sort((a, b) => order(a) - order(b));

  return (
    <>
      <section className="panel accountsubscriptions" aria-label="关联订阅">
        <div className="sectionhead">
          <h2>关联订阅</h2>
          {canAdd && <button className="secondary" onClick={() => setAction({ kind: "create" })}>
            {createLabel}
          </button>}
        </div>
        {error && <p role="alert" className="error">{error} <button className="textlink" onClick={refresh}>重试</button></p>}
        {!error && !data?.length && <Empty>{data || !id ? "暂无关联订阅" : "正在读取订阅…"}</Empty>}
        {detectedAccount?.plan && <p className="muted">检测套餐 · {displayPlanLabel(detectedAccount.provider, detectedAccount.plan)}</p>}
        {active && hasSubscription && !canAdd &&
          <p className="muted">请先补充当前订阅的到期日，再登记下一期。</p>}
        <PagedList items={subscriptions} label="关联订阅">
          {pageRows => pageRows.map(record => {
          const current = active && record.id === account?.subscription;
          const plan = findOfficialPlan(record.provider, record.plan);
          const editable = active && (current || record.scheduled);
          const fields: (readonly [string, React.ReactNode])[] = [
            [current ? "当前套餐" : "套餐", <>{displayPlanName(record.provider, record.plan)}{needsPlanTier(record.provider, record.plan) && " · 档位待确认"}</>],
            ["本期价格", money(record.price, record.currency)],
            ["付款周期", record.cycle ? `${record.cycle} 个月` : null],
            ["购买与报销", funding[record.funding as Funding]],
            ...(record.payer ? [["付款员工", record.payer] as const] : []),
            ["购买日期", record.purchased],
            ["订阅到期日", record.expiry],
            ["自动续费", renewalLabels[renewalStatus(record.autorenew)]],
            ["入账状态", <PostingTag entryId={record.entryId} />],
          ];
          return (
            <article className="registration accountsubscription" key={record.id}>
              <div className="sectionhead">
                <div className="financeactions">
                  <h3>{record.label}</h3>
                  <Tag tone={current ? "green" : "neutral"}>{current ? "当前关联" : record.scheduled ? "待生效" : "历史订阅"}</Tag>
                </div>
                <div className="financeactions">
                  {record.entryId ? <button className="textlink" onClick={() => open("财务", String(record.entryId))}>查看流水</button> :
                    active && <button className="secondary" onClick={() => setAction({ kind: "post", record })}>入账</button>}
                  {editable && !record.locked &&
                    <button className="secondary" onClick={() => setAction({ kind: "edit", record })}>编辑订阅</button>}
                </div>
              </div>
              <dl>
                {fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value || "—"}</dd></div>)}
                {plan?.allowance && <div><dt>套餐用量</dt><dd>{plan.allowance}</dd></div>}
              </dl>
            </article>
          );
          })}
        </PagedList>
      </section>
      {action?.kind === "post" && <PostingDialog record={action.record} close={close} submit={async input => { await window.team.postSubscription(action.record.id, input); await saved(); }} />}
    </>
  );
}

export function SubscriptionsPage({
  screen,
  changeListPage,
  open,
  back,
  saved,
}: {
  screen: Screen;
  changeListPage: (page: number) => void;
  open: Open;
  back: () => void;
  saved: (id: number) => void;
}) {
  const linked = useLinkedScope();
  const { data, error, refresh } = usePageData(readSubscriptions);
  const [postState, setPostState] = useState("");
  const visible = data?.filter(s => linked.subscription(s) &&
    (!postState || (s.entryId ? "posted" : "unposted") === postState)) ?? [];
  const catalog = usePageData(readCatalog);
  const [posting, setPosting] = useState<SubscriptionRecord>();
  const [attaching, setAttaching] = useState<SubscriptionRecord>();
  const [renewing, setRenewing] = useState<SubscriptionRecord>();
  const record = data?.find((item) => item.id === Number(screen.id));
  const officialPlan = record && findOfficialPlan(record.provider, record.plan);
  const editing = screen.id?.startsWith("edit:");
  const creating = screen.id?.startsWith("new:");
  const accountShortcut = screen.id?.startsWith("new:account:") ?? false;
  const initialAccount = creating ? Number(screen.id?.slice(accountShortcut ? "new:account:".length : 4)) || 0 : 0;
  const editingRecord = editing
    ? data?.find((item) => item.id === Number(screen.id?.slice(5)))
    : undefined;
  async function reload() {
    await Promise.all([refresh(), catalog.refresh()]);
  }
  const feedback = (error || catalog.error) && (
    <p className="error" role="alert">
      {error || catalog.error}
    </p>
  );
  if (creating || editing) {
    return (
      <>
        {feedback}
        {!data || !catalog.data ? (
          <Empty>正在读取订阅…</Empty>
        ) : editing && (!editingRecord || editingRecord.locked) ? (
          <Empty>当前订阅已锁定或不存在。</Empty>
        ) : initialAccount && !catalog.data.records.some((entry) => entry.id === initialAccount) ? (
          <Empty>当前账号已停用或不存在。</Empty>
        ) : (
          <SubscriptionForm
            key={screen.id}
            record={editingRecord}
            catalog={catalog.data}
            initialAccount={initialAccount}
            accountShortcut={accountShortcut}
            close={back}
            saved={async (id) => {
              await reload();
              saved(id);
            }}
          />
        )}
      </>
    );
  }
  const controls = (item: SubscriptionRecord) => (
    <div className="financeactions">
      {!screen.id && (
        <button
          className="secondary"
          onClick={() => open("订阅", String(item.id))}
        >
          查看详情
        </button>
      )}
      {!item.entryId && (
        <button className="secondary" onClick={() => setPosting(item)}>
          入账
        </button>
      )}
      {!item.locked && (
        <button
          className="textlink"
          onClick={() => open("订阅", "edit:" + item.id)}
        >
          编辑
        </button>
      )}
      {(!item.expiry || item.expiry > teamDate()) &&
        (item.seats ?? 0) > item.accounts.length && (
          <button className="textlink" onClick={() => setAttaching(item)}>
            关联账号
          </button>
        )}
    </div>
  );
  return (
    <>
      {feedback}
      {!screen.id && <EntityFilters extraActive={!!postState} clearExtra={() => setPostState("")}>
        <FilterField label="入账状态" value={postState} onChange={e => setPostState(e.target.value)}>
          <option value="">全部状态</option>
          <option value="unposted">未入账</option>
          <option value="posted">已入账</option>
        </FilterField>
      </EntityFilters>}
      {!data ? (
        <Empty>正在读取订阅…</Empty>
      ) : record ? (
        <section className="panel subscriptiondetail">
          <div className="sectionhead">
            <h2>{record.label}</h2>
            <div className="financeactions">
              {record.scheduled && <Tag>待生效</Tag>}
              <PostingTag entryId={record.entryId} />
            </div>
          </div>
          <dl>
            <dt>服务商</dt>
            <dd>{record.provider}</dd>
            <dt>套餐档位</dt>
            <dd>
              {displayPlanName(record.provider, record.plan)}
              {needsPlanTier(record.provider, record.plan) && " · 档位待确认"}
              {officialPlan?.legacy && " · 历史套餐"}
            </dd>
            {officialPlan?.price && (
              <>
                <dt>官网参考价</dt>
                <dd>{officialPlan.price}</dd>
              </>
            )}
            {officialPlan?.allowance && (
              <>
                <dt>套餐用量</dt>
                <dd>{officialPlan.allowance}</dd>
              </>
            )}
            <dt>购买价格</dt>
            <dd>{money(record.price, record.currency)}</dd>
            <dt>付款方式</dt>
            <dd>{record.funding ? funding[record.funding as Funding] : "—"}</dd>
            <dt>订阅时间</dt>
            <dd>{record.purchased || "—"}</dd>
            <dt>到期时间</dt>
            <dd>{record.expiry || "—"}</dd>
            <dt>自动续费</dt>
            <dd className="financeactions">
              <span>{renewalLabels[renewalStatus(record.autorenew)]}</span>
              <button className="textlink" onClick={() => setRenewing(record)}>
                登记续费状态
              </button>
            </dd>
            <dt>关联账号</dt>
            <dd className="financeactions">
              {record.accounts.length
                ? record.accounts.map((login) => (
                    <button
                      className="textlink"
                      key={login}
                      onClick={() =>
                        open("账号", accountID(record.provider, login))
                      }
                    >
                      {login}
                    </button>
                  ))
                : "暂无关联账号"}
            </dd>
            {record.previousAccounts.length > 0 && (
              <>
                <dt>曾关联账号</dt>
                <dd>{record.previousAccounts.join("、")}</dd>
              </>
            )}
          </dl>
          {controls(record)}
        </section>
      ) : screen.id ? (
        <Empty>当前订阅不存在。</Empty>
      ) : visible.length ? (
        <PagedList items={visible} label="订阅记录" page={screen.listPage ?? 1} change={changeListPage}>
          {pageRows => (
            <div className="finance-table scroll">
              <table aria-label="订阅记录">
                <thead>
                  <tr>
                    {[
                      "订阅",
                      "关联账号",
                      "购买价格",
                      "订阅时间",
                      "到期时间",
                      "入账状态",
                      "操作",
                    ].map((label) => (
                      <th key={label} scope="col">
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <button
                          className="textlink"
                          onClick={() => open("订阅", String(item.id))}
                        >
                          {item.label}
                        </button>
                        <small>{item.provider}</small>
                      </td>
                      <td>
                        {item.accounts.length ? item.accounts.join("、") : "—"}
                      </td>
                      <td>{money(item.price, item.currency)}</td>
                      <td>{item.purchased || "—"}</td>
                      <td>{item.expiry || "—"}</td>
                      <td><PostingTag entryId={item.entryId} /></td>
                      <td>{controls(item)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </PagedList>
      ) : (
        <Empty>{data.length ? "没有匹配的订阅" : "暂无订阅，可先登记一份。"}</Empty>
      )}
      {posting && (
        <PostingDialog
          record={posting}
          close={() => setPosting(undefined)}
          submit={async input => {
            await window.team.postSubscription(posting.id, input);
            await reload();
            setPosting(undefined);
          }}
        />
      )}
      {attaching && catalog.data && (
        <AttachDialog
          record={attaching}
          catalog={catalog.data}
          close={() => setAttaching(undefined)}
          saved={async () => {
            await reload();
            setAttaching(undefined);
          }}
        />
      )}
      {renewing && (
        <RenewalDialog
          record={renewing}
          close={() => setRenewing(undefined)}
          saved={async () => {
            await refresh();
            setRenewing(undefined);
          }}
        />
      )}
    </>
  );
}

const noteWords = new Intl.Segmenter("zh-CN", { granularity: "word" });

function ledgerNote(note: string) {
  const lines = note.trim().split(/\r\n|[\r\n]/);
  if (lines.length === 2) return lines.join("\n");
  const text = lines.join(" ");
  if (text.length <= 24) return text;
  const middle = text.length / 2;
  let split = 0;
  for (const { index } of noteWords.segment(text)) {
    if (Math.abs(index - middle) < Math.abs(split - middle)) split = index;
  }
  return split ? text.slice(0, split).trimEnd() + "\n" + text.slice(split).trimStart() : text;
}

function FinanceLedger({
  entries,
  selected,
  open,
  showAll,
  rank,
}: {
  entries: ExpenseEntry[];
  selected: number;
  open: Open;
  showAll: () => void;
  rank?: { currency: string };
}) {
  const rankTotal =
    rank &&
    entries.reduce((sum, row) => sum - financeUnits(row.delta), 0n);
  return (
    <section className="panel" aria-label="财务账本">
      <div className="sectionhead finance-detail-head">
        <h2>财务记录</h2>
        {rank && rankTotal !== undefined && (
          <span className="finance-rank-total">
            归属支出合计{" "}
            <strong>{financeAmount(rankTotal, rank.currency)}</strong>
          </span>
        )}
        {selected !== 0 && (
          <button className="secondary" onClick={showAll}>
            全部流水
          </button>
        )}
      </div>
      {entries.length ? (
        <PagedList items={entries} label="财务流水">
          {pageRows => (
            <div
              className="scroll finance-ledger"
              role="region"
              aria-label="财务流水滚动区域"
              tabIndex={0}
            >
              <table aria-label="财务流水">
                <colgroup>
                  <col className="ledger-date" />
                  <col className="ledger-kind" />
                  <col />
                  <col className="ledger-account" />
                  <col className="ledger-provider" />
                  <col className="ledger-money" />
                  <col />
                </colgroup>
                <thead>
                  <tr>
                    {[
                      "入账日期",
                      "类型",
                      "订阅",
                      "账号",
                      "AI 厂商",
                      "支出金额",
                      "备注",
                    ].map((label) => (
                      <th key={label} scope="col">
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((row) => (
                    <tr key={row.id}>
                      <td className="ledgernumber">{row.bookedOn}</td>
                      <td>{funding[row.kind]}</td>
                      <td>
                        {row.subscriptionId ? (
                          <button
                            className="textlink"
                            onClick={() => open("订阅", String(row.subscriptionId))}
                          >
                            {row.subscription || row.plan || "查看订阅"}
                          </button>
                        ) : (
                          row.subscription || row.plan || "—"
                        )}
                        {row.sharedPeople && <small>共享费用（整笔计算）</small>}
                      </td>
                      <td className="ledgeraccounts">
                        {row.accounts?.length
                          ? row.accounts.map((login) => (
                              <div key={login}>{login}</div>
                            ))
                          : "—"}
                      </td>
                      <td>{row.provider || "—"}</td>
                      <td className="ledgernumber">
                        {financeAmount(
                          -financeUnits(row.delta),
                          row.currency,
                        )}
                      </td>
                      <td className="ledger-note">{row.note ? ledgerNote(row.note) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </PagedList>
      ) : (
        <Empty>
          {selected ? "未找到该笔财务记录。" : "当前条件下暂无财务流水。"}
        </Empty>
      )}
    </section>
  );
}

const financePresets = {
  month: "本月",
  previous: "上月",
  recent30: "最近 30 天",
  year: "今年",
  all: "全部日期",
  custom: "自定义",
} as const;
type FinancePreset = keyof typeof financePresets;

export function FinancePage({
  screen,
  open,
}: {
  screen: Screen;
  open: Open;
}) {
  const linked = useLinkedScope();
  const { data, error, refresh } = usePageData(readWallet);
  const selected = /^\d+$/.test(screen.id ?? "") ? Number(screen.id) : 0;
  const detailLink = selected > 0 || screen.id === "entries";
  const [tab, setTab] = useState<ReportTab>(detailLink ? "details" : "board");
  const tabBase = useId();
  useEffect(() => {
    if (detailLink) setTab("details");
  }, [detailLink, screen.id]);

  const today = teamDate();
  const [preset, setPreset] = useState<FinancePreset>(
    screen.id === "entries" ? "all" : "month",
  );
  const [custom, setCustom] = useState<ReportRange>(() =>
    reportRange("month", today),
  );
  const [applied, setApplied] = useState(custom);
  const [currencyChoice, setCurrencyChoice] = useState("");
  const [period, setPeriod] = useState<ReportRange>();
  const [kind, setKind] = useState<Funding | "">("");
  const [dimension, setDimension] = useState<FinanceDimension>("provider");
  const [selectedRank, setSelectedRank] = useState<{
    key: string;
    label: string;
  }>();
  const expenseEntries = useMemo(
    () => (data?.entries ?? []).filter((row): row is ExpenseEntry => row.kind !== "deposit" && linked.expense(row)),
    [data, linked],
  );
  const currencies = [...new Set(expenseEntries.map((row) => row.currency))].sort();
  const defaultCurrency = currencies.includes("CNY")
    ? "CNY"
    : currencies[0] || "CNY";
  const currency =
    currencyChoice === "" || currencyChoice === "all"
      ? defaultCurrency
      : currencyChoice;
  const range =
    preset === "custom"
      ? applied
      : preset === "all"
        ? { start: expenseEntries.at(-1)?.bookedOn ?? today, end: today }
        : reportRange(preset, today);
  const chartGrain: FinanceGrain =
    preset === "year" || preset === "all" ? "month" : reportGrain(range);
  const dateEntries = useMemo(
    () =>
      expenseEntries.filter(
        (row) => row.bookedOn >= range.start && row.bookedOn <= range.end,
      ),
    [expenseEntries, range.start, range.end],
  );
  const filteredEntries = dateEntries.filter(row => !kind || row.kind === kind);
  const scopedEntries = filteredEntries.filter(row => row.currency === currency);
  const ranking = useMemo(
    () => rankExpenses(scopedEntries, dimension),
    [scopedEntries, dimension],
  );
  const rankEntries = selectedRank
    ? ranking.find((group) => group.key === selectedRank.key)?.entries
    : undefined;
  const detailScope = currencyChoice === "all" ? filteredEntries : scopedEntries;
  const entries = selected
    ? (data?.entries ?? []).filter((row): row is ExpenseEntry => row.kind !== "deposit" && row.id === selected)
    : detailScope.filter(
        (row) =>
          (!period ||
            (row.bookedOn >= period.start && row.bookedOn <= period.end)) &&
          (!selectedRank || rankEntries?.has(row.id)),
      );

  function clearDetails() {
    setPeriod(undefined);
    setSelectedRank(undefined);
  }
  useEffect(() => {
    clearDetails();
  }, [linked.values]);

  function choosePreset(value: FinancePreset) {
    if (value === "custom") {
      setCustom(range);
      setApplied(range);
    }
    setPreset(value);
    clearDetails();
  }
  function showAll() {
    linked.clear();
    setKind("");
    choosePreset("all");
    setCurrencyChoice("all");
    open("财务", "entries");
  }
  function drill() {
    if (selected) open("财务", "entries");
    setCurrencyChoice(currency);
    setTab("details");
    document.getElementById(reportTabId(tabBase, "details"))?.focus();
  }
  return (
    <div className="finance-report">
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {!(selected && tab === "details") && (
        <section className="panel finance-filter" aria-label="财务筛选">
          <div className="finance-filter-row">
            <div className="dimension" role="group" aria-label="财务日期范围">
              {(Object.keys(financePresets) as FinancePreset[]).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={preset === value}
                  onClick={() => choosePreset(value)}
                >
                  {financePresets[value]}
                </button>
              ))}
            </div>
            <div className="finance-controls">
              <Select
                label="币种"
                aria-label="财务币种"
                value={
                  tab === "details" && currencyChoice === "all"
                    ? "all"
                    : currency
                }
                onChange={(event) => {
                  setCurrencyChoice(event.target.value);
                  clearDetails();
                }}
              >
                {tab === "details" && <option value="all">全部币种</option>}
                {(currencies.length ? currencies : ["CNY"]).map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </Select>
              <button
                className="secondary iconbtn"
                type="button"
                aria-label="刷新财务"
                title="刷新财务"
                onClick={() => void refresh()}
              >
                <RefreshCw size={16} />
              </button>
            </div>
          </div>
          {preset === "custom" && (
            <form
              className="finance-custom"
              onSubmit={(event) => {
                event.preventDefault();
                if (validReportRange(custom, today)) {
                  setApplied(custom);
                  clearDetails();
                }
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
                min={custom.start}
                max={today}
                required
                onChange={(event) =>
                  setCustom({ ...custom, end: event.target.value })
                }
              />
              <button disabled={!validReportRange(custom, today)}>
                应用日期
              </button>
            </form>
          )}
          <EntityFilters extraActive={!!kind} clearExtra={() => { setKind(""); clearDetails(); }}>
            <FilterField label="流水类型" value={kind} onChange={e => {
              setKind(e.target.value as Funding | "");
              clearDetails();
            }}>
              <option value="">全部类型</option>
              {Object.entries(funding).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </FilterField>
          </EntityFilters>
          <small className="muted">
            {range.start} 至 {range.end} · 按入账日期统计公司支出
          </small>
        </section>
      )}
      <ReportTabs
        base={tabBase}
        label="财务视图"
        active={tab}
        select={setTab}
      />
      <ReportPanel base={tabBase} tab="board" active={tab}>
        {data && tab === "board" && (
          <Suspense fallback={<Empty>正在打开财务看板…</Empty>}>
            <FinanceBoard
              entries={scopedEntries}
              currency={currency}
              range={range}
              grain={chartGrain}
              ranking={ranking}
              dimension={dimension}
              setDimension={(next) => {
                setDimension(next);
                setSelectedRank(undefined);
              }}
              selectPeriod={(next) => {
                clearDetails();
                setPeriod(next);
                drill();
              }}
              selectRank={(key, label) => {
                clearDetails();
                setSelectedRank({ key, label });
                drill();
              }}
            />
          </Suspense>
        )}
      </ReportPanel>
      <ReportPanel base={tabBase} tab="details" active={tab}>
        {data && tab === "details" && (
          <>
            {!selected && (
              <div className="finance-controls finance-detail-filters">
                {period && (
                  <button
                    className="secondary"
                    onClick={() => setPeriod(undefined)}
                  >
                    {period.start === period.end
                      ? period.start
                      : `${period.start} 至 ${period.end}`}{" "}
                    ×
                  </button>
                )}
                {selectedRank && (
                  <button
                    className="secondary finance-rank-filter"
                    aria-label="清除支出排名筛选"
                    title={selectedRank.label}
                    onClick={() => setSelectedRank(undefined)}
                  >
                    {financeDimensions[dimension]} · {selectedRank.label} ×
                  </button>
                )}
              </div>
            )}
            <FinanceLedger
              key={JSON.stringify([selected, range.start, range.end, currencyChoice, period, linked.values, kind,
                selectedRank ? dimension : "", selectedRank?.key])}
              entries={entries}
              selected={selected}
              open={open}
              showAll={showAll}
              rank={
                !selected && selectedRank
                  ? { currency }
                  : undefined
              }
            />
          </>
        )}
      </ReportPanel>
      {!data && !error && <Empty>正在读取财务数据…</Empty>}
    </div>
  );
}
