import React, { useEffect, useRef, useState } from "react";
import {
  ChevronRight,
  ContactRound,
  KeyRound,
  Laptop,
  Monitor,
} from "lucide-react";
import { Select } from "./AccountPages";
import { DeviceReports } from "./Ledger";
import { FinanceDialog } from "./FinancePages";
import { DetailTabs } from "./DetailTabs";
import { displayPlanLabel } from "./subscriptionPlans";
import { PersonOperations } from "./PersonOperations";
import { DeviceCustody, PersonAccountPeriods } from "./TransferPanels";
import {
  accountIdentityKey,
  accountKey,
  deviceKey,
  employeeKey,
  group,
  matches,
  platform,
  provider,
  reportKey,
  type PersonDetailTab,
  type Screen,
  type Section,
} from "./inventory";
import type {
  DeviceInput,
  DeviceRecord,
  DirectorySnapshot,
  InventoryRow,
  PersonInput,
  PersonRecord,
  RegisteredAccount,
} from "./types";
import {
  Dialog,
  Empty,
  Field,
  PagedList,
  SearchBox,
  SymbolBox,
  Tag,
  message,
  teamDate,
  time,
} from "./ui";

type Open = (section: Section, id?: string) => void;
type StatusTarget = { person: PersonRecord } | { device: DeviceRecord };
const personKey = (person: PersonRecord) => "person:" + person.id;

function PersonStatus({ person }: { person: PersonRecord }) {
  return (
    <Tag tone={person.offboarded ? "neutral" : "green"}>
      {person.offboarded ? "已离职" : "在职"}
    </Tag>
  );
}

function DeviceStatus({ device }: { device: DeviceRecord }) {
  return (
    <Tag tone={device.retired ? "neutral" : device.bound ? "green" : "amber"}>
      {device.retired
        ? "已停用"
        : device.lastSync && device.bound
          ? "已上报"
          : "待上报"}
    </Tag>
  );
}

function Form({
  children,
  label,
  close,
  save,
  destructive = false,
  onBusy,
}: React.PropsWithChildren<{
  label: string;
  close: () => void;
  save: () => Promise<void>;
  destructive?: boolean;
  onBusy?: (busy: boolean) => void;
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
        onBusy?.(true);
        setError("");
        try {
          await save();
        } catch (e) {
          setError(message(e));
        } finally {
          setBusy(false);
          onBusy?.(false);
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
          className="secondary"
          type="button"
          onClick={close}
          disabled={busy}
        >
          取消
        </button>
        <button
          className={destructive ? "deleteaccount" : undefined}
          disabled={busy}
        >
          {busy ? "正在保存…" : label}
        </button>
      </div>
    </form>
  );
}

function PersonForm({
  record,
  close,
  saved,
}: {
  record?: PersonRecord;
  close: () => void;
  saved: (id: number) => Promise<void>;
}) {
  const [data, setData] = useState<PersonInput>({
    no: record?.no || "",
    name: record?.name || "",
    job: record?.job || "",
    joined: record?.joined || teamDate(),
  });
  return (
    <Form
      label="保存人员"
      close={close}
      save={async () => {
        const result = await window.team.savePerson(record?.id || 0, data);
        await saved(result.id);
      }}
    >
      <section className="panel entrygrid">
        <Field
          label="员工工号"
          value={data.no}
          maxLength={60}
          required
          onChange={(e) => setData({ ...data, no: e.target.value })}
        />
        <Field
          label="员工姓名"
          value={data.name}
          maxLength={100}
          required
          onChange={(e) => setData({ ...data, name: e.target.value })}
        />
        <Field
          label="岗位"
          value={data.job}
          maxLength={100}
          onChange={(e) => setData({ ...data, job: e.target.value })}
        />
        <Field
          label="入职日期"
          type="date"
          value={data.joined}
          max={record?.left || teamDate()}
          required
          onChange={(e) => setData({ ...data, joined: e.target.value })}
        />
      </section>
    </Form>
  );
}

function DeviceForm({
  record,
  people,
  close,
  saved,
}: {
  record?: DeviceRecord;
  people: PersonRecord[];
  close: () => void;
  saved: (id: number) => Promise<void>;
}) {
  const [data, setData] = useState<DeviceInput>({
    expectedPersonId: record ? record.personId || 0 : undefined,
    label: record?.label || "",
    asset: record?.asset || "",
    os: record?.os || "",
    personId: record?.personId || 0,
  });
  const choices = people.filter(
    (person) => !person.offboarded || person.id === record?.personId,
  );
  return (
    <Form
      label="保存设备"
      close={close}
      save={async () => {
        const result = await window.team.saveDevice(record?.id || 0, data);
        await saved(result.id);
      }}
    >
      <section className="panel entrygrid">
        <Field
          label="设备名称"
          value={data.label}
          required
          maxLength={200}
          onChange={(e) => setData({ ...data, label: e.target.value })}
        />
        <Field
          label="资产编号"
          value={data.asset}
          maxLength={100}
          onChange={(e) => setData({ ...data, asset: e.target.value })}
        />
        <Select
          label="操作系统"
          value={data.os}
          onChange={(e) => setData({ ...data, os: e.target.value })}
        >
          <option value="">待补充</option>
          <option value="macos">macOS</option>
          <option value="windows">Windows</option>
        </Select>
        <Select
          label="领用人"
          value={data.personId}
          disabled={!!record?.personId || record?.retired}
          onChange={(e) =>
            setData({ ...data, personId: Number(e.target.value) })
          }
        >
          <option value={0}>未分配</option>
          {choices.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name} · {person.no}
            </option>
          ))}
        </Select>
      </section>
    </Form>
  );
}

function StatusDialog({
  target,
  close,
  saved,
}: {
  target: StatusTarget;
  close: () => void;
  saved: (notice?: string) => Promise<void>;
}) {
  const person = "person" in target ? target.person : undefined;
  const device = "device" in target ? target.device : undefined;
  const [date, setDate] = useState(teamDate),
    [busy, setBusy] = useState(false),
    [confirming, setConfirming] = useState(false);
  const title = person ? "办理离职" : "停用设备";
  if (person && confirming) {
    async function offboard(logoutDevices: boolean) {
      if (!person) return;
      const { logoutQueued = 0, pending = 0 } = await window.team.offboardPerson(person.id, date, logoutDevices);
      await saved([
        "已办理离职。",
        logoutQueued > 0 && `已安排 ${logoutQueued} 条远程退出任务。`,
        pending > logoutQueued && `${pending - logoutQueued} 条登录需在「待办事项 → 待退出账号」手动确认。`,
        logoutDevices && pending === 0 && "暂无可远程退出的已上报账号。",
      ].filter(Boolean).join(""));
    }
    return (
      <FinanceDialog
        title="退出离职员工设备上的账号？"
        label="确认离职并退出"
        close={() => setConfirming(false)}
        save={() => offboard(true)}
        alternateSave={{ label: "仅办理离职", save: () => offboard(false) }}
      >
        <p>退出 {person.name} 当前领用设备上已检测到的账号。</p>
        <p className="muted">仅办理离职会保留现有登录，设备继续同步。选择退出后，离线设备会在任务有效期内上线后执行。</p>
        <p className="muted">自动退出失败或未能核验时，请在「待退出账号」中确认手动退出结果。</p>
        <p className="muted">办理离职后，共用账号会加入改密待办，由管理员登记处理结果。</p>
      </FinanceDialog>
    );
  }
  return (
    <Dialog
      title={title}
      close={() => {
        if (!busy) close();
      }}
    >
      <Form
        label={person ? "确认离职" : "确认停用"}
        close={close}
        destructive
        onBusy={setBusy}
        save={async () => {
          if (person) {
            setConfirming(true);
            return;
          }
          if (device) await window.team.deactivateDevice(device.id);
          await saved();
        }}
      >
        <p>
          <strong>{person?.name || device?.label}</strong>
        </p>
        <p className="muted">
          {person
            ? "办理离职会收回该员工的个人访问权限，设备可以继续同步。"
            : "确认后，该设备将停止同步，历史上报与领用记录会保留。"}
        </p>
        {person && (
          <Field
            label="离职日期"
            type="date"
            required
            value={date}
            min={person.joined}
            max={teamDate()}
            onChange={(event) => setDate(event.target.value)}
          />
        )}
      </Form>
    </Dialog>
  );
}

const personTabLabels: Record<PersonDetailTab, string> = {
  info: "基本信息",
  devices: "设备",
  accounts: "账号",
  history: "使用记录",
  handover: "离职交接",
};

function PersonDetails({
  person,
  people,
  devices,
  registered,
  rows,
  open,
  deactivate,
  selectedTab,
  selectTab,
}: {
  person: PersonRecord;
  people: PersonRecord[];
  devices: DeviceRecord[];
  registered: RegisteredAccount[];
  rows: InventoryRow[];
  open: Open;
  deactivate: () => void;
  selectedTab?: PersonDetailTab;
  selectTab: (tab: PersonDetailTab) => void;
}) {
  const accounts = group(rows, accountKey);
  const confirmedRows = rows.filter((row) => row.ConfirmedAt);
  const tabs: { id: PersonDetailTab; content: React.ReactNode }[] = [
    { id: "info", content: (
      <section className="panel detail persondetailpanel">
        <h3>人员资料</h3>
        <dl className="directoryfacts">
          <dt>工号</dt>
          <dd>{person.no}</dd>
          <dt>岗位</dt>
          <dd>{person.job || "—"}</dd>
          <dt>入职日期</dt>
          <dd>{person.joined}</dd>
          {person.left && (
            <>
              <dt>离职日期</dt>
              <dd>{person.left}</dd>
            </>
          )}
        </dl>
        <div className="actions directoryactions">
          <button
            className="secondary"
            onClick={() => open("人员", "edit:" + person.id)}
          >
            编辑人员
          </button>
          <button className="secondary" onClick={() => open("Token 用量", "person:" + person.id)}>查看 Token 用量</button>
          {!person.offboarded && (
            <>
              <button className="secondary directorydanger" onClick={deactivate}>
                办理离职
              </button>
            </>
          )}
        </div>
      </section>
    ) },
    { id: "devices", content: (
      <section className="panel detail persondetailpanel">
        <h3>使用设备</h3>
        {devices.length ? (
          <PagedList items={devices} label="使用设备">
            {pageRows => pageRows.map((device) => (
                <button
                  key={device.id}
                  className="item"
                  onClick={() => open("设备", String(device.id))}
                >
                  <Laptop size={18} />
                  <strong>{device.label}</strong>
                  <DeviceStatus device={device} />
                  <ChevronRight size={16} />
                </button>
              ))}
          </PagedList>
        ) : (
          <Empty>暂无领用设备</Empty>
        )}
      </section>
    ) },
    { id: "accounts", content: (
      <section className="panel detail persondetailpanel">
        <h3>已分配账号</h3>
        <PagedList items={registered} label="已分配账号">
          {pageRows => <DirectoryAccounts rows={[]} registered={pageRows} open={open} />}
        </PagedList>
        <h3>检测到的账号</h3>
        {accounts.size ? (
          <PagedList items={[...accounts]} label="检测到的账号">
            {pageRows => pageRows.map(([key, [row]]) => (
                <button key={key} className="item" onClick={() => open("账号", key)}>
                  <KeyRound size={17} />
                  <strong>{row.Login}</strong>
                  <span>
                    {provider(row)} · {displayPlanLabel(provider(row), row.Plan, "套餐未知")}
                  </span>
                  <ChevronRight size={16} />
                </button>
              ))}
          </PagedList>
        ) : (
          <Empty>暂无当前登录账号</Empty>
        )}
      </section>
    ) },
    { id: "history", content: (
      <>
        <section className="panel detail persondetailpanel">
          <h3>已确认使用记录</h3>
          {confirmedRows.length ? (
            <PagedList items={confirmedRows} label="已确认使用记录">
              {pageRows => pageRows.map((row) => (
                  <button
                    className="item"
                    key={reportKey(row)}
                    onClick={() => open("设备", deviceKey(row))}
                  >
                    <Monitor size={17} />
                    <strong>
                      {row.Tool} · {row.Host}
                      <small>{row.Login}</small>
                    </strong>
                    <span>
                      {(row.InactiveBinding || row.LoginBlocked) && "历史上报 · "}
                      {time(row.ConfirmedAt)}
                    </span>
                    <ChevronRight size={16} />
                  </button>
                ))}
            </PagedList>
          ) : (
            <Empty>暂无确认使用记录</Empty>
          )}
        </section>
        <PersonAccountPeriods personId={person.id} open={open} />
      </>
    ) },
  ];
  if (person.offboarded) {
    tabs.push({ id: "handover", content: <PersonOperations person={person} people={people} open={open} /> });
  }
  return (
    <>
      <section className="panel identity">
        <SymbolBox large icon={ContactRound} />
        <h2>{person.name}</h2>
        <PersonStatus person={person} />
      </section>
      <DetailTabs label="人员详情" labels={personTabLabels} tabs={tabs} selected={selectedTab} select={selectTab} />
    </>
  );
}

function DeviceDetails({
  device,
  owner,
  people,
  rows,
  open,
  deactivate,
  onUpdate,
}: {
  device: DeviceRecord;
  owner?: PersonRecord;
  people: PersonRecord[];
  rows: InventoryRow[];
  open: Open;
  deactivate: () => void;
  onUpdate: () => Promise<void>;
}) {
  const [transferring, setTransferring] = useState(false);
  return (
    <>
      <div className="identity devicebanner">
        <SymbolBox large icon={Laptop} />
        <div>
          <h1>{device.label}</h1>
          <p>
            {device.os ? platform(device.os) : "系统待补充"} · 最近同步{" "}
            {time(device.lastSync)}
          </p>
        </div>
        <DeviceStatus device={device} />
      </div>
      <div className="actions directoryactions">
        <button
          className="secondary"
          onClick={() => open("设备", "edit:" + device.id)}
        >
          编辑设备
        </button>
        <button className="secondary" onClick={() => open("Token 用量", "device:" + device.id)}>查看 Token 用量</button>
        {!device.retired && <button className="secondary" onClick={() => setTransferring(true)}>移交设备</button>}
        {!device.retired && (
          <button className="secondary directorydanger" onClick={deactivate}>
            停用设备
          </button>
        )}
      </div>
      <div className="detailgrid">
        <DeviceReports rows={rows.filter((row) => !row.PriorCustody)} open={open} />
        <section className="panel">
          <h2>设备归属</h2>
          <dl>
            <dt>领用人</dt>
            <dd>
              {owner ? (
                <button
                  className="textlink"
                  onClick={() => open("人员", personKey(owner))}
                >
                  {owner.name} · {owner.no}
                </button>
              ) : (
                "未分配"
              )}
            </dd>
            <dt>资产编号</dt>
            <dd>{device.asset || "—"}</dd>
            <dt>设备编号</dt>
            <dd>{device.id}</dd>
            <dt>管理客户端版本</dt>
            <dd>{rows[0]?.AgentVersion || "未上报"}</dd>
            {device.retiredOn && (
              <>
                <dt>停用日期</dt>
                <dd>{device.retiredOn}</dd>
              </>
            )}
          </dl>
        </section>
      </div>
      <DeviceCustody device={device} people={people} transferring={transferring} close={() => setTransferring(false)} onUpdate={onUpdate} />
    </>
  );
}

function DirectoryTable<T>({
  label,
  columns,
  items,
  page,
  change,
  children,
}: {
  label: string;
  columns: string[];
  items: readonly T[];
  page: number;
  change: (page: number) => void;
  children: (item: T) => React.ReactNode;
}) {
  return (
    <PagedList items={items} label={label} page={page} change={change}>
      {pageRows => (
        <div
          className="directorytable scroll"
          role="region"
          aria-label={label + "滚动区域"}
          tabIndex={0}
        >
          <table aria-label={label}>
            <thead>
              <tr>
                {columns.map((column) => (
                  <th key={column} scope="col">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>{pageRows.map(children)}</tbody>
          </table>
        </div>
      )}
    </PagedList>
  );
}

function DirectoryAccounts({
  rows,
  registered = [],
  open,
}: {
  rows: InventoryRow[];
  registered?: readonly RegisteredAccount[];
  open: Open;
}) {
  const accounts = new Map(
    [...group(rows, accountKey)].map(([id, [row]]) => [
      id,
      { login: row.Login, provider: provider(row) },
    ]),
  );
  for (const account of registered) {
    accounts.set(accountIdentityKey(account.provider, account.login), account);
  }
  return accounts.size ? (
    <div className="directorylinks directoryaccountlinks">
      {[...accounts].map(([id, account]) => (
        <button
          key={id}
          className="textlink"
          title={account.provider}
          onClick={() => open("账号", id)}
        >
          {account.login}
        </button>
      ))}
    </div>
  ) : (
    "—"
  );
}

function RowActions({
  inspect,
  edit,
  status,
}: {
  inspect: () => void;
  edit: () => void;
  status?: { label: string; run: () => void };
}) {
  return (
    <div className="directoryrowactions">
      <button className="textlink" onClick={inspect}>
        详情
      </button>
      <button className="textlink" onClick={edit}>
        编辑
      </button>
      {status && (
        <button className="textlink deleteaccount" onClick={status.run}>
          {status.label}
        </button>
      )}
    </div>
  );
}

export function Directory({
  screen,
  rows,
  open,
  change,
  changeListPage,
  back,
  saved,
  refreshInventory,
  selectPersonTab,
}: {
  screen: Screen;
  rows: InventoryRow[];
  open: Open;
  change: (value: string) => void;
  changeListPage: (page: number) => void;
  back: () => void;
  saved: (id: string) => void;
  refreshInventory: () => Promise<void>;
  selectPersonTab: (tab: PersonDetailTab) => void;
}) {
  const personnel = screen.section === "人员";
  const [data, setData] = useState<DirectorySnapshot>();
  const [registered, setRegistered] = useState<RegisteredAccount[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [target, setTarget] = useState<StatusTarget>();
  const request = useRef(0);
  async function refresh() {
    const n = ++request.current;
    const [directory, catalog] = await Promise.allSettled([
      window.team.directory(),
      personnel ? window.team.accountCatalog() : undefined,
    ]);
    if (n !== request.current) return;
    if (directory.status === "fulfilled") setData(directory.value);
    if (catalog.status === "fulfilled") {
      setRegistered(catalog.value?.records || []);
    }
    setError(
      directory.status === "rejected"
        ? message(directory.reason)
        : catalog.status === "rejected"
          ? "登记账号读取失败，" + message(catalog.reason)
          : "",
    );
  }
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await refresh();
      if (!stopped) timer = setTimeout(poll, personnel ? 30000 : 3000);
    }
    void poll();
    return () => {
      stopped = true;
      request.current++;
      clearTimeout(timer);
    };
  }, [personnel]);
  const feedback = (
    <>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </>
  );
  if (!data) return <>{error ? feedback : <Empty>正在读取台账…</Empty>}</>;
  const editing = screen.id?.startsWith("edit:");
  const creating = screen.id?.startsWith("new:");
  const personRows = group(rows, employeeKey);
  const deviceRows = group(rows, deviceKey);
  const query = screen.query.trim().toLowerCase();
  const people = data.people.filter(
    (person) =>
      !query ||
      [person.no, person.name, person.job].some((value) =>
        value?.toLowerCase().includes(query),
      ) ||
      personRows.get(person.no)?.some((row) => matches(row, query)),
  );
  const devices = data.devices.filter(
    (device) =>
      !query ||
      [
        device.label,
        device.asset,
        device.personNo,
        device.personName,
        device.os,
      ].some((value) => value?.toLowerCase().includes(query)) ||
      deviceRows.get(String(device.id))?.some((row) => matches(row, query)),
  );
  async function save(id: number) {
    await Promise.all([refresh(), refreshInventory()]);
    saved(personnel ? "person:" + id : String(id));
  }
  if (creating || editing) {
    const editID = Number(screen.id?.slice(5));
    const person = data.people.find((item) => item.id === editID);
    const device = data.devices.find((item) => item.id === editID);
    if (editing && !(personnel ? person : device))
      return <Empty>未找到要编辑的记录。</Empty>;
    return (
      <>
        {feedback}
        {personnel ? (
          <PersonForm
            key={screen.id}
            record={person}
            close={back}
            saved={save}
          />
        ) : (
          <DeviceForm
            key={screen.id}
            record={device}
            people={data.people}
            close={back}
            saved={save}
          />
        )}
      </>
    );
  }
  const person =
    screen.id && personnel
      ? data.people.find(
          (item) => personKey(item) === screen.id || item.no === screen.id,
        )
      : undefined;
  const device = data.devices.find((item) => String(item.id) === screen.id);
  if (screen.id && !(personnel ? person : device))
    return <Empty>未找到该记录。</Empty>;
  const search = (
    <div className="directorytools">
      <SearchBox
        label={personnel ? "搜索姓名或工号" : "搜索设备"}
        value={screen.query}
        change={change}
      />
      <span className="muted">
        {personnel
          ? "共 " + people.length + " 人"
          : "共 " + devices.length + " 台"}
      </span>
      <button
        className="secondary"
        onClick={() => void Promise.all([refresh(), refreshInventory()])}
      >
        刷新
      </button>
    </div>
  );
  return (
    <>
      {feedback}
      {personnel ? (
        person ? (
          <PersonDetails
            key={person.id}
            person={person}
            people={data.people}
            registered={registered.filter(item => item.memberIds.includes(person.id))}
            devices={data.devices.filter(item => item.personId === person.id)}
            rows={personRows.get(person.no) || []}
            open={open}
            deactivate={() => setTarget({ person })}
            selectedTab={screen.personTab}
            selectTab={selectPersonTab}
          />
        ) : (
          <>
            {search}
            {people.length ? (
              <DirectoryTable
                label="人员列表"
                items={people}
                page={screen.listPage ?? 1}
                change={changeListPage}
                columns={[
                  "姓名",
                  "工号",
                  "岗位",
                  "入职日期",
                  "领用设备",
                  "关联账号",
                  "状态",
                  "操作",
                ]}
              >
                {(item) => {
                  const inspect = () => open("人员", personKey(item));
                  const heldDevices = data.devices.filter(
                    (device) => device.personId === item.id,
                  );
                  const ownedAccounts = registered.filter(
                    (account) =>
                    account.memberIds.includes(item.id),
                  );
                  return (
                    <tr key={item.id}>
                      <td>
                        <button className="textlink" onClick={inspect}>
                          {item.name}
                        </button>
                      </td>
                      <td>{item.no}</td>
                      <td>{item.job || "—"}</td>
                      <td>
                        <time dateTime={item.joined}>{item.joined}</time>
                      </td>
                      <td>
                        {heldDevices.length ? (
                          <div className="directorylinks">
                            {heldDevices.map((device) => (
                              <button
                                key={device.id}
                                className="textlink"
                                onClick={() => open("设备", String(device.id))}
                              >
                                {device.label}
                              </button>
                            ))}
                          </div>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>
                        <DirectoryAccounts
                          rows={personRows.get(item.no) || []}
                          registered={ownedAccounts}
                          open={open}
                        />
                      </td>
                      <td>
                        <PersonStatus person={item} />
                      </td>
                      <td>
                        <RowActions
                          inspect={inspect}
                          edit={() => open("人员", "edit:" + item.id)}
                          status={
                            item.offboarded
                              ? undefined
                              : {
                                  label: "离职",
                                  run: () => setTarget({ person: item }),
                                }
                          }
                        />
                      </td>
                    </tr>
                  );
                }}
              </DirectoryTable>
            ) : (
              <Empty>{query ? "没有匹配的人员" : "暂无人员"}</Empty>
            )}
          </>
        )
      ) : device ? (
        <DeviceDetails
          key={device.id}
          device={device}
          owner={data.people.find((item) => item.id === device.personId)}
          people={data.people}
          rows={deviceRows.get(String(device.id)) || []}
          open={open}
          deactivate={() => setTarget({ device })}
          onUpdate={async () => { await Promise.all([refresh(), refreshInventory()]); }}
        />
      ) : (
        <>
          {search}
          {devices.length ? (
            <DirectoryTable
              label="设备列表"
              items={devices}
              page={screen.listPage ?? 1}
              change={changeListPage}
              columns={[
                "设备名称",
                "资产编号",
                "操作系统",
                "领用人",
                "登录账号",
                "最近同步",
                "状态",
                "操作",
              ]}
            >
              {(item) => {
                const inspect = () => open("设备", String(item.id));
                const owner = data.people.find(
                  (person) => person.id === item.personId,
                );
                return (
                  <tr key={item.id}>
                    <td>
                      <button className="textlink" onClick={inspect}>
                        {item.label}
                      </button>
                    </td>
                    <td>{item.asset || "—"}</td>
                    <td>{item.os ? platform(item.os) : "—"}</td>
                    <td>
                      {owner ? (
                        <button
                          className="textlink"
                          onClick={() => open("人员", personKey(owner))}
                        >
                          {owner.name}
                        </button>
                      ) : (
                        "未分配"
                      )}
                    </td>
                    <td>
                      <DirectoryAccounts
                        rows={deviceRows.get(String(item.id)) || []}
                        open={open}
                      />
                    </td>
                    <td>{item.lastSync ? time(item.lastSync) : "—"}</td>
                    <td>
                      <DeviceStatus device={item} />
                    </td>
                    <td>
                      <RowActions
                        inspect={inspect}
                        edit={() => open("设备", "edit:" + item.id)}
                        status={
                          item.retired
                            ? undefined
                            : {
                                label: "停用",
                                run: () => setTarget({ device: item }),
                              }
                        }
                      />
                    </td>
                  </tr>
                );
              }}
            </DirectoryTable>
          ) : (
            <Empty>{query ? "没有匹配的设备" : "暂无设备"}</Empty>
          )}
        </>
      )}
      {target && (
        <StatusDialog
          target={target}
          close={() => setTarget(undefined)}
          saved={async (result) => {
            await Promise.all([refresh(), refreshInventory()]);
            setTarget(undefined);
            setNotice(result || "");
          }}
        />
      )}
    </>
  );
}
