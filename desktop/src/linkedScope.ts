import {
  accountIdentityKey,
  accountKey,
  deviceKey,
  provider,
} from "./inventory";
import type {
  AccountCatalog,
  DirectorySnapshot,
  InventoryRow,
  Overview,
  SubscriptionRecord,
  SubscriptionTask,
  WalletEntry,
} from "./types";

export type Focus = {
  kind: "person" | "device" | "account" | "provider";
  value: string;
};
export type Relations = {
  directory: DirectorySnapshot;
  catalog: AccountCatalog;
  subscriptions: SubscriptionRecord[];
};

export function buildScope(
  focus: Focus | null,
  relations: Relations | undefined,
  inventory: InventoryRow[],
) {
  const people = relations?.directory.people ?? [];
  const devices = relations?.directory.devices ?? [];
  const records = [
    ...(relations?.catalog.records ?? []),
    ...(relations?.catalog.disabledRecords ?? []),
  ];
  const live = inventory.filter(
    (r) => !r.PriorCustody && !r.InactiveBinding && !r.LoginBlocked,
  );
  const identities = new Map(
    records.map((a) => [
      accountIdentityKey(a.provider, a.login),
      { vendor: a.provider, login: a.login },
    ]),
  );
  const registered = new Set(identities.keys());
  for (const r of live)
    if (accountKey(r))
      identities.set(accountKey(r), { vendor: provider(r), login: r.Login! });
  const vendors = new Map(
    relations?.catalog.tools.map((t) => [t.provider, String(t.providerId)]),
  );
  const chosenPerson =
    focus?.kind === "person"
      ? people.find((p) => String(p.id) === focus.value)
      : undefined;
  const chosenDevice =
    focus?.kind === "device"
      ? devices.find((d) => String(d.id) === focus.value)
      : undefined;
  const accounts = new Set<string>();
  const personIds = new Set<number>();
  const deviceIds = new Set<string>();
  if (chosenPerson) {
    personIds.add(chosenPerson.id);
    for (const d of devices)
      if (d.personId === chosenPerson.id) deviceIds.add(String(d.id));
    for (const a of records)
      if (a.memberIds.includes(chosenPerson.id))
        accounts.add(accountIdentityKey(a.provider, a.login));
    for (const r of live)
      if (
        r.EmployeeNo === chosenPerson.no &&
        r.ConfirmedAt &&
        accountKey(r) &&
        !registered.has(accountKey(r))
      )
        accounts.add(accountKey(r));
  } else if (chosenDevice) {
    deviceIds.add(String(chosenDevice.id));
    if (chosenDevice.personId) personIds.add(chosenDevice.personId);
    for (const r of live)
      if (deviceKey(r) === focus?.value && accountKey(r))
        accounts.add(accountKey(r));
  } else if (focus?.kind === "account" || focus?.kind === "provider") {
    for (const [key, a] of identities)
      if (
        focus.kind === "account"
          ? key === focus.value
          : a.vendor === focus.value
      )
        accounts.add(key);
    for (const a of records)
      if (accounts.has(accountIdentityKey(a.provider, a.login)))
        for (const id of a.memberIds) personIds.add(id);
    for (const r of live)
      if (accounts.has(accountKey(r))) {
        deviceIds.add(deviceKey(r));
        if (!registered.has(accountKey(r)) && r.ConfirmedAt) {
          const person = people.find((p) => p.no === r.EmployeeNo);
          if (person) personIds.add(person.id);
        }
      }
  }
  const accountIds = new Set(
    records
      .filter((a) => accounts.has(accountIdentityKey(a.provider, a.login)))
      .map((a) => a.id),
  );
  const account = (key: string) => !focus || accounts.has(key);
  const byLogin = (vendor: string | null, login: string | null) =>
    !!vendor && !!login && accounts.has(accountIdentityKey(vendor, login));
  const subscription = (s: SubscriptionRecord) =>
    !focus ||
    (focus.kind === "provider"
      ? s.provider === focus.value
      : (focus.kind === "person" && s.payerId === chosenPerson?.id) ||
        [...s.accounts, ...s.previousAccounts].some((login) =>
          byLogin(s.provider, login),
        ));
  const subscriptionIds = new Set(
    relations?.subscriptions.filter(subscription).map((s) => s.id),
  );
  const expense = (
    e: Pick<WalletEntry, "provider" | "login" | "employee" | "seats">,
  ) => {
    if (!focus) return true;
    if (focus.kind === "provider") return e.provider === focus.value;
    if (focus.kind === "person")
      return (
        !!chosenPerson &&
        (e.employee === chosenPerson.no ||
          !!e.seats?.some((s) =>
            s.people.some((p) => p.id === chosenPerson.id),
          ))
      );
    return (
      byLogin(e.provider, e.login) ||
      !!e.seats?.some((s) => byLogin(e.provider, s.login))
    );
  };
  const usage = (r: Overview["usage"][number]) =>
    !focus ||
    (focus.kind === "person"
      ? !!chosenPerson && r.employee === chosenPerson.no
      : focus.kind === "device"
        ? String(r.deviceId) === focus.value
        : focus.kind === "provider"
          ? r.provider === focus.value
          : byLogin(r.provider, r.login));
  const task = (t: SubscriptionTask) =>
    !focus ||
    (focus.kind === "provider"
      ? t.provider === focus.value
      : (chosenPerson && t.personId === chosenPerson.id) ||
        (chosenDevice && t.deviceId === chosenDevice.id) ||
        (t.accountId !== null && accountIds.has(t.accountId)) ||
        byLogin(t.provider, t.label) ||
        (t.subscriptionId !== null && subscriptionIds.has(t.subscriptionId)) ||
        (t.relatedId !== null && subscriptionIds.has(t.relatedId)));
  const actors = chosenPerson
    ? [chosenPerson.name + " · " + chosenPerson.no]
    : chosenDevice
      ? ["设备 · " + chosenDevice.label]
      : [];
  const targets = [
    ...[...accountIds].map((id) => "账号 #" + id),
    ...[...subscriptionIds].map((id) => "订阅 #" + id),
  ];
  if (chosenPerson) targets.push("人员 #" + chosenPerson.id);
  if (chosenDevice) targets.push("设备 #" + chosenDevice.id);
  return {
    focus,
    people,
    devices,
    identities,
    vendors,
    account,
    expense,
    subscription,
    usage,
    task,
    actors,
    targets,
    person: (id: number) => !focus || personIds.has(id),
    device: (id: number) => !focus || deviceIds.has(String(id)),
    inventory: (r: InventoryRow) =>
      !focus ||
      (focus.kind === "person"
        ? chosenPerson?.no === r.EmployeeNo
        : focus.kind === "device"
          ? deviceKey(r) === focus.value
          : accounts.has(accountKey(r))),
  };
}
