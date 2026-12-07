import React, { useEffect, useId, useRef } from "react";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Check,
  Circle,
  Clock3,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import type { Status } from "./types";
export const teamDate = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(
    new Date(),
  );

const amountDigits = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
const amountDisplay = new Intl.NumberFormat("zh-CN", amountDigits);
const amountInput = new Intl.NumberFormat("zh-CN", { ...amountDigits, useGrouping: false });
export function formatAmount(amount: string, useGrouping = true) {
  return amount === "" ? "" : (useGrouping ? amountDisplay : amountInput).format(Number(amount));
}

export function time(value?: string | null) {
  if (!value) return "—";
  return new Date(value).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}
export function message(e: unknown) {
  return String(e instanceof Error ? e.message : e).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    "",
  );
}
export function DateBar({ children }: React.PropsWithChildren) {
  return (
    <div className="datebar">
      <CalendarDays size={15} />
      {children || new Intl.DateTimeFormat("sv-SE").format(new Date())}
    </div>
  );
}
export function LoginLayout({ title, children }: React.PropsWithChildren<{ title: string }>) {
  const id = useId();
  return (
    <section className="login-group" aria-labelledby={id}>
      <h1 id={id}>{title}</h1>
      {children}
    </section>
  );
}
export function SymbolBox({
  icon: Icon,
  large = false,
}: {
  icon: LucideIcon;
  large?: boolean;
}) {
  return (
    <span className={"symbol" + (large ? " large" : "")}>
      <Icon size={large ? 29 : 18} strokeWidth={1.65} />
    </span>
  );
}
export function Tag({
  children,
  tone = "neutral",
}: React.PropsWithChildren<{ tone?: "green" | "amber" | "neutral" }>) {
  const Icon = tone === "green" ? Check : tone === "amber" ? Clock3 : Circle;
  return (
    <span className={"tag " + tone}>
      <Icon size={13} />
      {children}
    </span>
  );
}
export function PostingTag({ entryId }: { entryId: number | null }) {
  return (
    <Tag tone={entryId ? "green" : "amber"}>
      {entryId ? "已入账" : "未入账"}
    </Tag>
  );
}
export function StatusTag({ status }: { status?: Status | null }) {
  const names = {
    signed_in: "已登录",
    signed_out: "未登录",
    installed: "已安装",
    unavailable: "暂未取得",
    not_found: "未发现工具",
  };
  return (
    <Tag
      tone={
        status === "signed_in"
          ? "green"
          : status === "unavailable"
            ? "amber"
            : "neutral"
      }
    >
      {status ? names[status] : "待上报"}
    </Tag>
  );
}
export function Field({
  label,
  ...input
}: React.InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      <input {...input} />
    </label>
  );
}
export function SearchBox({
  value,
  change,
  label,
}: {
  value: string;
  change: (v: string) => void;
  label: string;
}) {
  return (
    <label className="search">
      <Search size={16} />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => change(e.target.value)}
      />
    </label>
  );
}
export function Dialog({
  title,
  close,
  children,
}: React.PropsWithChildren<{ title: string; close: () => void }>) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="drawer"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === ref.current) {
          const box = ref.current.getBoundingClientRect();
          if (e.clientX < box.left) close();
        }
      }}
    >
      <div className="sectionhead">
        <h2>{title}</h2>
        <button className="iconbtn" aria-label="关闭" onClick={close}>
          <X size={20} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function Empty({ children }: React.PropsWithChildren) {
  return <p className="empty">{children}</p>;
}

export const listPageSize = 20;

function pageNumbers(page: number, pages: number) {
  if (pages <= 11) return Array.from({ length: pages }, (_, i) => i + 1);
  const start = page <= 6 ? 1 : page >= pages - 5 ? pages - 8 : page - 3;
  const end = start === 1 ? 9 : start === pages - 8 ? pages : page + 3;
  const numbers = Array.from({ length: end - start + 1 }, (_, i) => start + i);
  if (start > 1) numbers.unshift(1);
  if (end < pages) numbers.push(pages);
  return numbers;
}

export function Pagination({
  label,
  disabled = false,
  page,
  pages,
  change,
}: {
  label: string;
  disabled?: boolean;
  page: number;
  pages: number;
  change: (n: number) => void;
}) {
  if (pages < 1) return null;
  const numbers = pageNumbers(page, pages);
  return (
    <nav className="pagination" aria-label={label}>
      <button
        type="button"
        aria-label="上一页"
        disabled={disabled || page <= 1}
        onClick={() => change(page - 1)}
      >
        <ChevronLeft size={16} />
      </button>
      {numbers.map((n, i) => (
        <React.Fragment key={n}>
          {i > 0 && n > numbers[i - 1] + 1 && <span aria-hidden="true">…</span>}
          <button
            type="button"
            disabled={disabled}
            aria-label={`第 ${n} 页`}
            aria-current={n === page ? "page" : undefined}
            onClick={() => {
              if (page !== n) change(n);
            }}
          >
            {n}
          </button>
        </React.Fragment>
      ))}
      <button
        type="button"
        aria-label="下一页"
        disabled={disabled || page >= pages}
        onClick={() => change(page + 1)}
      >
        <ChevronRight size={16} />
      </button>
    </nav>
  );
}

export function PagedList<T>({ items, label, page, change, children }: {
  items: readonly T[];
  label: string;
  page?: number;
  change?: (page: number) => void;
  children: (items: readonly T[]) => React.ReactNode;
}) {
  const [localPage, setLocalPage] = React.useState(1);
  const pages = Math.max(1, Math.ceil(items.length / listPageSize));
  const current = Math.min(page ?? localPage, pages);
  const start = (current - 1) * listPageSize;
  return (
    <>
      {children(items.slice(start, start + listPageSize))}
      {items.length > 0 && <Pagination label={label + "分页"} page={current} pages={pages} change={change ?? setLocalPage} />}
    </>
  );
}
