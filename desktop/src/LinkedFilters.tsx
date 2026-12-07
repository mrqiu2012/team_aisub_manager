import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { ChevronDown } from "lucide-react";
import { buildScope, type Relations } from "./linkedScope";
import type { InventoryRow } from "./types";
import type { Section } from "./inventory";
import { message } from "./ui";

type Kind = "person" | "provider" | "account";
const labels = { person: "人员", provider: "厂商", account: "账号" };
const empty = { person: "", provider: "", account: "" };
const listKinds: Kind[] = ["person", "provider"];
const reportKinds: Kind[] = ["person", "provider", "account"];
const none: Kind[] = [];
const initial = buildScope(null, undefined, []);
const Context = createContext({
  ...initial,
  kinds: none,
  values: empty,
  ready: false,
  error: "",
  set: (_kind: Kind, _value: string) => {},
  clear: () => {},
});
export const useLinkedScope = () => useContext(Context);

export function LinkedFilters({
  inventory,
  section,
  enabled,
  children,
}: React.PropsWithChildren<{
  inventory: InventoryRow[];
  section: Section;
  enabled: boolean;
}>) {
  const kinds =
    section === "账号"
      ? listKinds
      : ["订阅", "财务", "Token 用量"].includes(section)
        ? reportKinds
        : none;
  const [values, setValues] = useState(empty);
  const [relations, setRelations] = useState<Relations>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled || !kinds.length) return;
    let live = true;
    let request = 0;
    async function load() {
      const current = ++request;
      try {
        const [directory, catalog] = await Promise.all([
          window.team.directory(),
          window.team.accountCatalog(),
        ]);
        if (live && current === request) {
          setRelations({ directory, catalog, subscriptions: [] });
          setError("");
        }
      } catch (e) {
        if (live && current === request) setError(message(e));
      }
    }
    void load();
    const timer = setInterval(load, 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [enabled, kinds, section]);
  const scope = useMemo(() => {
    const catalog = buildScope(null, relations, inventory);
    const active = kinds
      .filter((k) => values[k])
      .map((kind) =>
        buildScope({ kind, value: values[kind] }, relations, inventory),
      );
    return {
      ...catalog,
      account: (key: string) => active.every((s) => s.account(key)),
      subscription: (row: Parameters<typeof catalog.subscription>[0]) =>
        active.every((s) => s.subscription(row)),
      expense: (row: Parameters<typeof catalog.expense>[0]) =>
        active.every((s) => s.expense(row)),
    };
  }, [values, kinds, relations, inventory]);
  function set(kind: Kind, value: string) {
    setValues((current) => {
      const next = { ...current, [kind]: value };
      if (
        kind === "provider" &&
        value &&
        current.account &&
        scope.identities.get(current.account)?.vendor !== value
      )
        next.account = "";
      return next;
    });
  }
  return (
    <Context.Provider
      value={{
        ...scope,
        kinds,
        values,
        set,
        clear: () => setValues(empty),
        ready: !!relations,
        error,
      }}
    >
      {children}
    </Context.Provider>
  );
}

export function FilterField({
  label,
  children,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & { label: string }) {
  return (
    <label className="field entity-filter">
      <span>{label}</span>
      <select aria-label={label} {...props}>
        {children}
      </select>
      <ChevronDown size={14} aria-hidden="true" />
    </label>
  );
}

export function EntityFilters({
  children,
  extraActive = false,
  clearExtra,
}: React.PropsWithChildren<{
  extraActive?: boolean;
  clearExtra?: () => void;
}>) {
  const scope = useLinkedScope();
  const options = {
    person: scope.people.map((p) => [String(p.id), p.name + " · " + p.no]),
    provider: [...scope.vendors.keys()].map((v) => [v, v]),
    account: [...scope.identities]
      .filter(
        ([, a]) => !scope.values.provider || a.vendor === scope.values.provider,
      )
      .map(([key, a]) => [
        key,
        scope.values.provider ? a.login : a.login + " · " + a.vendor,
      ]),
  };
  const active = scope.kinds.some((k) => scope.values[k]) || extraActive;
  return (
    <div className="entity-filters" role="group" aria-label="筛选条件">
      {children}
      {scope.kinds.map((kind) => (
        <FilterField
          label={labels[kind]}
          key={kind}
          value={scope.values[kind]}
          disabled={!scope.ready}
          onChange={(e) => scope.set(kind, e.target.value)}
        >
          <option value="">全部{labels[kind]}</option>
          {options[kind].map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </FilterField>
      ))}
      {active && (
        <button
          type="button"
          className="textlink"
          onClick={() => {
            scope.clear();
            clearExtra?.();
          }}
        >
          清除筛选
        </button>
      )}
      {scope.error && (
        <span role="alert" className="error">
          {scope.error}
        </span>
      )}
    </div>
  );
}
