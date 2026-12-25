import type { ReactNode } from "react";

type Props = {
  children: ReactNode;
  className?: string;
};

export function AdminTable({ children, className = "" }: Props) {
  return (
    <div className={`admin-table-wrap ${className}`}>
      <table className="admin-table">{children}</table>
    </div>
  );
}

export function AdminTableHead({ children }: { children: ReactNode }) {
  return <thead className="admin-table-head">{children}</thead>;
}

export function AdminTableBody({ children }: { children: ReactNode }) {
  return <tbody className="admin-table-body">{children}</tbody>;
}

export function AdminTableRow({
  children,
  className = "",
  highlight,
}: {
  children: ReactNode;
  className?: string;
  highlight?: boolean;
}) {
  return (
    <tr
      className={`admin-table-row ${highlight ? "admin-order-row-new" : ""} ${className}`}
    >
      {children}
    </tr>
  );
}

export function AdminTh({
  children,
  className = "",
  align = "start",
}: {
  children: ReactNode;
  className?: string;
  align?: "start" | "end" | "center";
}) {
  const alignClass =
    align === "end" ? "text-end" : align === "center" ? "text-center" : "text-start";
  return (
    <th scope="col" className={`admin-th ${alignClass} ${className}`}>
      {children}
    </th>
  );
}

export function AdminTd({
  children,
  className = "",
  align = "start",
  mono,
}: {
  children: ReactNode;
  className?: string;
  align?: "start" | "end" | "center";
  mono?: boolean;
}) {
  const alignClass =
    align === "end" ? "text-end" : align === "center" ? "text-center" : "text-start";
  return (
    <td className={`admin-td ${alignClass} ${mono ? "font-mono tabular-nums" : ""} ${className}`}>
      {children}
    </td>
  );
}

/**
 * A column header that sorts the table (redesign 2026-12-25). Use from a client
 * component: `dir` is the current order of this column, null when another
 * column sorts.
 */
export function AdminSortTh({
  children,
  dir,
  onSort,
  align = "start",
  className = "",
}: {
  children: ReactNode;
  dir: "asc" | "desc" | null;
  onSort: () => void;
  align?: "start" | "end" | "center";
  className?: string;
}) {
  const alignClass = align === "end" ? "justify-end" : align === "center" ? "justify-center" : "justify-start";
  return (
    <th scope="col" aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"} className={`admin-th ${className}`}>
      <button
        type="button"
        onClick={onSort}
        className={`inline-flex w-full items-center gap-1 ${alignClass} rounded-md transition-colors hover:text-ink ${dir ? "text-ink" : ""}`}
      >
        {children}
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={dir ? "opacity-100" : "opacity-30"}>
          {dir === "asc" ? <path d="m6 15 6-6 6 6" /> : dir === "desc" ? <path d="m6 9 6 6 6-6" /> : <path d="m7 10 5-5 5 5M7 14l5 5 5-5" />}
        </svg>
      </button>
    </th>
  );
}
