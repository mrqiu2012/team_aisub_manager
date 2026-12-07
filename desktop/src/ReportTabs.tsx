import React from "react";

export type ReportTab = "board" | "details";
export const reportTabId = (base: string, tab: ReportTab) =>
  `${base}-${tab}-tab`;
export const reportPanelId = (base: string, tab: ReportTab) =>
  `${base}-${tab}-panel`;

export function ReportTabs({
  base,
  label,
  active,
  select,
}: {
  base: string;
  label: string;
  active: ReportTab;
  select: (tab: ReportTab) => void;
}) {
  return (
    <div
      className="detailtablist report-tabs"
      role="tablist"
      aria-label={label}
      onKeyDown={(event) => {
        let next: ReportTab;
        switch (event.key) {
          case "ArrowLeft":
          case "ArrowRight":
            next = active === "board" ? "details" : "board";
            break;
          case "Home":
            next = "board";
            break;
          case "End":
            next = "details";
            break;
          default:
            return;
        }
        event.preventDefault();
        select(next);
        document.getElementById(reportTabId(base, next))?.focus();
      }}
    >
      {(["board", "details"] as const).map((tab) => (
        <button
          key={tab}
          type="button"
          role="tab"
          id={reportTabId(base, tab)}
          aria-controls={reportPanelId(base, tab)}
          aria-selected={active === tab}
          tabIndex={active === tab ? 0 : -1}
          onClick={() => select(tab)}
        >
          {tab === "board" ? "数据看板" : "明细"}
        </button>
      ))}
    </div>
  );
}

export function ReportPanel({
  base,
  tab,
  active,
  children,
}: React.PropsWithChildren<{
  base: string;
  tab: ReportTab;
  active: ReportTab;
}>) {
  return (
    <div
      id={reportPanelId(base, tab)}
      role="tabpanel"
      aria-labelledby={reportTabId(base, tab)}
      tabIndex={0}
      hidden={tab !== active}
    >
      {tab === active && children}
    </div>
  );
}
