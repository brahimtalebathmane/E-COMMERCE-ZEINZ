import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";

type Variant = "primary" | "ghost" | "secondary" | "danger" | "sm-ghost";

const VARIANT_CLASS: Record<Variant, string> = {
  primary: "admin-btn-primary",
  ghost: "admin-btn-ghost",
  secondary: "admin-btn-secondary",
  danger: "admin-btn-danger",
  "sm-ghost":
    "inline-flex min-h-[40px] touch-manipulation items-center justify-center gap-1.5 rounded-xl bg-fill px-3 py-2 text-[13px] font-semibold text-ink transition hover:bg-fill-strong disabled:cursor-not-allowed disabled:opacity-60",
};

type ButtonProps = ComponentProps<"button"> & {
  variant?: Variant;
  children: ReactNode;
};

export function AdminButton({
  variant = "primary",
  className = "",
  children,
  ...props
}: ButtonProps) {
  return (
    <button
      type="button"
      className={`${VARIANT_CLASS[variant]} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
}

type LinkButtonProps = ComponentProps<typeof Link> & {
  variant?: Variant;
  children: ReactNode;
};

export function AdminLinkButton({
  variant = "primary",
  className = "",
  children,
  ...props
}: LinkButtonProps) {
  return (
    <Link className={`${VARIANT_CLASS[variant]} ${className}`} {...props}>
      {children}
    </Link>
  );
}
