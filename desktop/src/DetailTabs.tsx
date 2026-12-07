import React, { useId } from "react";

export function DetailTabs<T extends string>({ label, labels, tabs, selected, select }: {
  label: string;
  labels: Record<T, string>;
  tabs: { id: T; content: React.ReactNode }[];
  selected?: T;
  select: (tab: T) => void;
}) {
  const base = useId();
  const active = tabs.find((tab) => tab.id === selected)?.id ?? tabs[0].id;
  const tabID = (id: T) => base + "-tab-" + id;
  const panelID = (id: T) => base + "-panel-" + id;
  return (
    <div className="detailtabs">
      <div className="detailtablist" role="tablist" aria-label={label} onKeyDown={(event) => {
        const index = tabs.findIndex((tab) => tabID(tab.id) === (event.target as HTMLElement).id);
        if (index < 0) return;
        let next: number;
        switch (event.key) {
          case "ArrowRight": next = (index + 1) % tabs.length; break;
          case "ArrowLeft": next = (index - 1 + tabs.length) % tabs.length; break;
          case "Home": next = 0; break;
          case "End": next = tabs.length - 1; break;
          default: return;
        }
        event.preventDefault();
        select(tabs[next].id);
        event.currentTarget.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
      }}>
        {tabs.map(({ id }) => (
          <button key={id} type="button" role="tab" id={tabID(id)} aria-controls={panelID(id)}
            aria-selected={active === id} tabIndex={active === id ? 0 : -1} onClick={() => select(id)}>
            {labels[id]}
          </button>
        ))}
      </div>
      {tabs.map(({ id, content }) => (
        <div key={id} className="detailtabpanel" id={panelID(id)} role="tabpanel"
          aria-labelledby={tabID(id)} tabIndex={0} hidden={active !== id}>
          {active === id && content}
        </div>
      ))}
    </div>
  );
}
