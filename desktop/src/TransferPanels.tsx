import React, { useCallback, useState } from "react";
import { Plus } from "lucide-react";
import { modeLabels, Select } from "./AccountPages";
import { FinanceDialog, usePageData } from "./FinancePages";
import { accountIdentityKey, deviceKey, group, type Section } from "./inventory";
import type { AssignmentPeriod, CatalogPerson, DeviceRecord, HandoverPreview, HandoverResult, InventoryRow, PersonRecord, RegisteredAccount } from "./types";
import { Empty, PagedList, message, time } from "./ui";

function History({ periods, empty, label }: { periods: AssignmentPeriod[]; empty: string; label: string }) {
  return periods.length ? (
    <PagedList items={periods} label={label}>
      {pageRows => (
        <ul className="transferhistory">
          {pageRows.map((period) => (
            <li key={period.personId + "/" + period.startedAt}>
              <strong>{period.name}</strong> · {period.no}
              <small>{time(period.startedAt)} 至 {time(period.endedAt)}</small>
            </li>
          ))}
        </ul>
      )}
    </PagedList>
  ) : <Empty>{empty}</Empty>;
}

export function AccountMembers({ account, currentPeople, detectedPeople, login, people, reports, resolveAccount, changed, settings }: {
  account?: RegisteredAccount;
  currentPeople: CatalogPerson[];
  detectedPeople: string[];
  login: string;
  people: CatalogPerson[];
  reports: InventoryRow[];
  resolveAccount: () => Promise<number>;
  changed: () => Promise<void>;
  settings?: () => void;
}) {
  const id = account?.id;
  const memberIds = account?.memberIds.join(",");
  const load = useCallback(() => id ? window.team.accountMembers(id) : Promise.resolve([]), [id, memberIds]);
  const { data, error, refresh } = usePageData(load);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<{ person: CatalogPerson; expected: number[] }>();
  const [saveError, setSaveError] = useState("");
  const [notice, setNotice] = useState("");
  const active = !account?.disabledOn;
  const editable = active;
  const assigned = active ? data?.filter(period => !period.endedAt) ?? [] : [];
  const expected = assigned.map(period => period.personId);
  const roster = new Map(currentPeople.map(person => [person.id, person]));
  for (const { personId, name, no } of assigned) {
    if (people.some(person => person.id === personId) && !roster.has(personId)) roster.set(personId, { id: personId, name, no });
  }
  const available = people.filter(person => !roster.has(person.id));
  const former = data?.filter(period => period.endedAt) ?? [];
  const mode = currentPeople.length > 1 ? "shared_login" : account?.mode;
  const ready = !id || !!data;
  const originalDevices = removing ? [...group(reports.filter(row =>
    row.EmployeeNo === removing.person.no && row.Status === "signed_in" && !row.InactiveBinding), deviceKey).values()] : [];

  async function saveMembers(expected: number[], members: number[], logoutRemoved: boolean, label: string) {
    const { pending, logoutQueued } = await window.team.changeAccountMembers(await resolveAccount(), { expected, members, logoutRemoved });
    await Promise.all([refresh(), changed()]);
    const remaining = pending - logoutQueued;
    setNotice([label,
      logoutQueued > 0 && `已安排 ${logoutQueued} 台设备远程退出。`,
      remaining > 0 && `${remaining} 台设备由管理员清理。`,
    ].filter(Boolean).join(""));
  }

  async function addMember(personId: number) {
    if (!personId || !editable || !ready || saving) return;
    setSaving(true);
    setSaveError("");
    setNotice("");
    try {
      await saveMembers(expected, [...roster.keys(), personId], false, "已添加使用人。");
      setAdding(false);
    } catch (e) {
      setSaveError(message(e));
      await refresh();
    } finally {
      setSaving(false);
    }
  }

  async function removeMember(logoutRemoved: boolean) {
    if (!removing) return;
    const { person, expected } = removing;
    const members = [...roster.keys()].filter(id => id !== person.id);
    await saveMembers(expected, members, logoutRemoved, "已移除使用人。");
    setRemoving(undefined);
  }

  return (
    <section className="panel transferpanel" aria-label="账号使用人">
      <div className="sectionhead">
        <h3>账号使用人</h3>
        <div className="actions">
          {settings && <button className="secondary" onClick={settings}>使用设置</button>}
          {editable && <button className="secondary" disabled={!ready || saving || !available.length} aria-expanded={adding}
            onClick={() => { setAdding(value => !value); setSaveError(""); }}>
            <Plus size={16} /> 添加使用人
          </button>}
        </div>
      </div>
      {mode && <p className="muted">使用方式 · {modeLabels[mode]}</p>}
      {(error || saveError) && <p role="alert" className="error">{saveError || error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      {adding && editable && (
        <div className="memberpicker">
          <Select label="选择员工" aria-label="选择员工" value="" disabled={saving}
            onChange={event => void addMember(Number(event.target.value))}>
            <option value="" disabled>{saving ? "正在添加…" : "请选择员工"}</option>
            {available.map(person => <option key={person.id} value={person.id}>{person.name} · {person.no}</option>)}
          </Select>
          <button className="secondary" disabled={saving} onClick={() => setAdding(false)}>取消</button>
        </div>
      )}
      <PagedList items={[...roster.values()]} label={"使用人名单"}>
        {pageRows => (
          <div className="scroll account-member-table">
            <table aria-label="使用人名单">
              <thead><tr><th scope="col">姓名</th><th scope="col">工号</th><th scope="col">操作</th></tr></thead>
              <tbody>
                {roster.size > 0 ? pageRows.map(person => (
                  <tr key={person.id}>
                    <td>{person.name}{!people.some(entry => entry.id === person.id) && <small>已离职</small>}</td>
                    <td>{person.no}</td>
                    <td>{editable && expected.includes(person.id) ?
                      <button className="textlink deleteaccount" aria-label={`移除 ${person.name}`} disabled={saving}
                        onClick={() => { setNotice(""); setRemoving({ person, expected }); }}>移除</button> : "—"}</td>
                  </tr>
                )) : <tr><td colSpan={3} className="muted">{ready ? "暂无已分配使用人" : "正在读取使用人…"}</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </PagedList>
      {!id && detectedPeople.length > 0 && <p className="muted">检测设备领用人 · {detectedPeople.join("、")}</p>}
      {!!former.length && <>
        <h4>历史使用人</h4>
        <History label="历史使用人" periods={former} empty="暂无历史使用人" />
      </>}
      {removing && editable && (
        <FinanceDialog
          title={originalDevices.length ? "退出原设备上的账号？" : "移除使用人"}
          label={originalDevices.length ? "移除并退出" : "确认移除"}
          close={() => setRemoving(undefined)}
          save={() => removeMember(originalDevices.length > 0)}
          alternateSave={originalDevices.length ? { label: "保留登录并移除", save: () => removeMember(false) } : undefined}
        >
          <p>从 {login} 的使用人名单中移除 <strong>{removing.person.name}</strong>？</p>
          {!!originalDevices.length && (
            <>
              <PagedList items={originalDevices} label={"原设备登录"}>
                {pageRows => (
                  <ul className="transferhistory" aria-label="原设备登录">
                    {pageRows.map(([row]) => <li key={deviceKey(row)}>{row.Host}</li>)}
                  </ul>
                )}
              </PagedList>
              <p className="muted">选择退出后，支持的设备上线时自动退出。保留登录或未能自动退出的记录由管理员在待办事项中跟进。</p>
            </>
          )}
        </FinanceDialog>
      )}
    </section>
  );
}

function DeviceTransferDialog({ device, people, preview, close, saved }: {
  device: DeviceRecord;
  people: PersonRecord[];
  preview: HandoverPreview;
  close: () => void;
  saved: (result: HandoverResult) => Promise<void>;
}) {
  const [recipient, setRecipient] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const active = people.filter((person) => !person.offboarded);
  async function save(loginAction: "logout" | "keep") {
    const result = await window.team.transferDevice(device.id, {
      custodyId: preview.custodyId,
      personId: recipient,
      loginAction,
      expectedLogins: preview.logins,
    });
    await saved(result);
  }
  if (confirming) {
    return (
      <FinanceDialog
        title="退出移交设备上的账号？"
        label="移交并退出"
        close={() => setConfirming(false)}
        save={() => save("logout")}
        alternateSave={{ label: "保留登录并移交", save: () => save("keep") }}
      >
        <p>{device.label} 将移交给 {active.find((person) => person.id === recipient)?.name}。</p>
        {preview.logins.length ? (
          <>
            <p className="muted">保留登录后，以下账号的使用关系将随设备移交，由新领用人重新确认。选择退出后，遗留登录由管理员跟进。</p>
            <PagedList items={preview.logins} label={"保留登录账号"}>
              {pageRows => (
                <ul className="transferhistory">
                  {pageRows.map((login) => (
                    <li key={accountIdentityKey(login.provider, login.login)}>{login.provider} · {login.login}</li>
                  ))}
                </ul>
              )}
            </PagedList>
          </>
        ) : <p className="muted">这台设备暂无已检测到的账号登录。</p>}
      </FinanceDialog>
    );
  }
  return (
    <FinanceDialog title="移交设备" label="确认移交" close={close} save={async () => {
      if (preview.custodyId) setConfirming(true);
      else await save("keep");
    }}>
      <p>{device.label} · 当前领用人 {device.personName || "未分配"}</p>
      <Select label="新领用人" aria-label="新领用人" required value={recipient || ""} onChange={(event) =>
        setRecipient(Number(event.target.value))}>
        <option value="">请选择在职人员</option>
        {active.filter((person) => person.id !== device.personId).map((person) => (
          <option key={person.id} value={person.id}>{person.name} · {person.no}</option>
        ))}
      </Select>
    </FinanceDialog>
  );
}

export function DeviceCustody({ device, people, transferring, close, onUpdate }: {
  device: DeviceRecord;
  people: PersonRecord[];
  transferring: boolean;
  close: () => void;
  onUpdate: () => Promise<void>;
}) {
  const read = useCallback(() => window.team.deviceHandover(device.id), [device.id]);
  const { data, error, refresh } = usePageData(read);
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<HandoverPreview>();
  const [issue, setIssue] = useState("");
  React.useEffect(() => {
    if (!transferring) return;
    let active = true;
    setIssue("");
    void read().then((result) => { if (active) setPreview(result); }, (err) => { if (active) setIssue(err.message); });
    return () => { active = false; setPreview(undefined); };
  }, [read, transferring]);
  return (
    <section className="panel transferpanel" aria-label="设备领用历史">
      <div className="sectionhead"><h3>设备领用历史</h3></div>
      {(error || issue) && <p role="alert" className="error">{error || issue}</p>}
      {issue && <button className="textlink" onClick={() => { close(); setIssue(""); }}>关闭提示</button>}
      {data && <History label="设备领用历史" periods={data.history} empty="暂无领用记录" />}
      {notice && <p role="status">{notice}</p>}
      {transferring && preview && <DeviceTransferDialog device={device} people={people} preview={preview}
        close={close} saved={async ({ pending, logoutQueued, retained }) => {
          await Promise.all([refresh(), onUpdate()]);
          close();
          setNotice([
            "设备已移交。",
            retained > 0 && `已保留 ${retained} 个账号的登录，等待新领用人确认。`,
            logoutQueued > 0 && `已安排 ${logoutQueued} 条远程退出任务。`,
            pending > logoutQueued && `${pending - logoutQueued} 条遗留登录由管理员处理。`,
          ].filter(Boolean).join(""));
        }} />}
    </section>
  );
}

export function PersonAccountPeriods({ personId, open }: { personId: number; open: (section: Section, id?: string) => void }) {
  const read = useCallback(() => window.team.personAccountHistory(personId), [personId]);
  const { data, error } = usePageData(read);
  if (error) return <p role="alert" className="error">{error}</p>;
  if (!data?.length) return null;
  return <section className="panel transferpanel" aria-label="历史分配账号">
    <h3>历史分配账号</h3>
    <PagedList items={data} label={"历史分配账号"}>
      {pageRows => (
        <ul className="transferhistory">{pageRows.map((item) => {
          const key = accountIdentityKey(item.provider, item.login);
          return <li key={key + item.startedAt}>
            <button className="textlink" onClick={() => open("账号", key)}>{item.login}</button>
            <small>{item.provider} · {time(item.startedAt)} 至 {time(item.endedAt)}</small>
          </li>;
        })}</ul>
      )}
    </PagedList>
  </section>;
}
