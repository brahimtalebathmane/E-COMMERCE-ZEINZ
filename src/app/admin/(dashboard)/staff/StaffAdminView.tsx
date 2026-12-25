"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { adminAr as a } from "@/locales/admin-ar";
import {
  PERMISSION_CATALOG,
  type PermissionKey,
} from "@/lib/auth/permissions";
import {
  createStaffAction,
  updateStaffAction,
  suspendStaffAction,
  type StaffRow,
} from "./actions";
import { CheckIcon, PlusIcon } from "@/components/admin/AdminIcons";
import {
  AdminActionMenu,
  AdminBadge,
  AdminButton,
  AdminEmptyState,
  AdminPageHeader,
} from "@/components/admin/ui";

function initials(name: string): string {
  const parts = name.trim().split(/[\s@._-]+/).filter(Boolean);
  return (parts[0]?.[0] ?? "؟").toUpperCase() + (parts[1]?.[0] ?? "").toUpperCase();
}

function StaffAvatar({ name, active }: { name: string; active: boolean }) {
  return (
    <span
      aria-hidden
      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
        active ? "bg-brand-soft text-brand" : "bg-fill text-muted"
      }`}
    >
      {initials(name)}
    </span>
  );
}

type Props = {
  initialStaff: StaffRow[];
};

type FormState = {
  email: string;
  password: string;
  displayName: string;
  permissions: PermissionKey[];
  isActive: boolean;
};

const EMPTY_FORM: FormState = {
  email: "",
  password: "",
  displayName: "",
  permissions: [],
  isActive: true,
};

function PermissionToggles({
  selected,
  onChange,
  disabled,
}: {
  selected: PermissionKey[];
  onChange: (next: PermissionKey[]) => void;
  disabled?: boolean;
}) {
  function toggle(key: PermissionKey) {
    if (disabled) return;
    onChange(
      selected.includes(key)
        ? selected.filter((p) => p !== key)
        : [...selected, key],
    );
  }

  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {PERMISSION_CATALOG.map((perm) => {
        const checked = selected.includes(perm.key);
        return (
          <label
            key={perm.key}
            className={`flex min-h-[56px] cursor-pointer items-start gap-3 rounded-xl border px-3 py-3 transition ${
              checked
                ? "border-[var(--accent)] bg-brand-soft"
                : "border-transparent bg-fill hover:bg-fill-strong"
            } ${disabled ? "pointer-events-none opacity-60" : ""}`}
          >
            <input
              type="checkbox"
              className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--accent)]"
              checked={checked}
              disabled={disabled}
              onChange={() => toggle(perm.key)}
            />
            <span className="min-w-0">
              <span className="block text-sm font-semibold">{perm.labelAr}</span>
              <span className="mt-0.5 block text-xs leading-snug text-muted">{perm.descriptionAr}</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}

function PermissionLegend() {
  return (
    <details className="group rounded-xl bg-fill px-3 py-2.5 lg:open:pb-3" open>
      <summary className="admin-eyebrow flex cursor-pointer list-none items-center justify-between">
        {a.staff.permissionLegendTitle}
        <span aria-hidden className="text-muted transition group-open:rotate-180">⌄</span>
      </summary>
      <ul className="mt-2 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
        {PERMISSION_CATALOG.map((perm) => (
          <li key={perm.key} className="text-xs leading-snug text-ink">
            <span className="font-semibold text-brand">{perm.shortAr}</span>
            <span className="text-muted"> — </span>
            <span>{perm.labelAr}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function PermissionMatrix({ permissions }: { permissions: PermissionKey[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {PERMISSION_CATALOG.map((perm) => {
        const granted = permissions.includes(perm.key);
        return (
          <span
            key={perm.key}
            title={perm.labelAr}
            aria-label={`${perm.labelAr}: ${granted ? a.staff.permissionGranted : a.staff.permissionDenied}`}
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-semibold ${
              granted
                ? "border-transparent bg-[var(--hue-emerald-bg)] text-success"
                : "border-transparent bg-fill text-[var(--muted)]/60"
            }`}
          >
            {granted ? <CheckIcon size={12} /> : null}
            {perm.shortAr}
          </span>
        );
      })}
    </div>
  );
}

export function StaffAdminView({ initialStaff }: Props) {
  const [staff, setStaff] = useState(initialStaff);
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  // Lock background scroll and allow Escape-to-close while the modal is open.
  useEffect(() => {
    if (!formOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") closeForm();
    }
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [formOpen]);

  const editingRow = useMemo(
    () => staff.find((s) => s.id === editingId) ?? null,
    [staff, editingId],
  );

  function openCreate() {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setError(null);
    setFormOpen(true);
  }

  function openEdit(row: StaffRow) {
    setEditingId(row.id);
    setForm({
      email: row.email ?? "",
      password: "",
      displayName: row.displayName ?? "",
      permissions: row.permissions,
      isActive: row.isActive,
    });
    setError(null);
    setFormOpen(true);
  }

  function closeForm() {
    setFormOpen(false);
    setEditingId(null);
    setForm(EMPTY_FORM);
    setError(null);
  }

  function onSubmit() {
    startTransition(async () => {
      setError(null);
      if (editingId) {
        const result = await updateStaffAction({
          id: editingId,
          displayName: form.displayName,
          permissions: form.permissions,
          isActive: form.isActive,
          password: form.password || undefined,
        });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        setStaff((prev) =>
          prev.map((row) =>
            row.id === editingId
              ? {
                  ...row,
                  displayName: form.displayName || null,
                  permissions: form.permissions,
                  isActive: form.isActive,
                }
              : row,
          ),
        );
      } else {
        const result = await createStaffAction({
          email: form.email,
          password: form.password,
          displayName: form.displayName,
          permissions: form.permissions,
        });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        window.location.reload();
        return;
      }
      closeForm();
    });
  }

  function onToggleSuspend(row: StaffRow) {
    startTransition(async () => {
      setError(null);
      const result = await suspendStaffAction(row.id, row.isActive);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setStaff((prev) =>
        prev.map((s) => (s.id === row.id ? { ...s, isActive: !row.isActive } : s)),
      );
    });
  }

  return (
    <div>
      <AdminPageHeader
        title={a.staff.title}
        subtitle={a.staff.subtitle}
        actions={
          <AdminButton onClick={openCreate}>
            <PlusIcon size={18} />
            {a.staff.addEmployee}
          </AdminButton>
        }
      />

      {error ? (
        <p className="admin-alert-error" role="alert">
          {error}
        </p>
      ) : null}

      {staff.length === 0 ? (
        <div className="mt-6">
          <AdminEmptyState title={a.staff.empty} />
        </div>
      ) : (
        <>
          <div className="mt-6">
            <PermissionLegend />
          </div>

          {/* Desktop / laptop: dense data table with at-a-glance permission matrix */}
          <div className="admin-card mt-4 hidden overflow-hidden lg:block">
            <table className="w-full table-fixed border-collapse text-sm">
              <thead className="bg-fill text-[11px] font-semibold uppercase tracking-wide text-muted">
                <tr>
                  <th className="w-[26%] px-4 py-3 text-start">{a.staff.colEmployee}</th>
                  {PERMISSION_CATALOG.map((perm) => (
                    <th
                      key={perm.key}
                      className="px-1 py-3 text-center"
                      title={perm.descriptionAr}
                      scope="col"
                    >
                      <span className="block">{perm.shortAr}</span>
                      <span className="mt-0.5 block text-[9px] font-normal normal-case tracking-normal text-muted">
                        {perm.labelAr}
                      </span>
                    </th>
                  ))}
                  <th className="w-[10%] px-3 py-3 text-center">{a.staff.colStatus}</th>
                  <th className="w-[16%] px-4 py-3 text-end">{a.staff.colActions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {staff.map((row) => (
                  <tr key={row.id} className="transition-colors hover:bg-fill">
                    <td className="px-4 py-3 align-middle">
                      <div className="flex min-w-0 items-center gap-3">
                        <StaffAvatar name={row.displayName || row.email || "?"} active={row.isActive} />
                        <div className="min-w-0">
                          <p className="truncate font-semibold text-ink">
                            {row.displayName || row.email || a.staff.unnamed}
                          </p>
                          {row.email ? (
                            <p className="mt-0.5 truncate text-xs text-muted" dir="ltr">
                              {row.email}
                            </p>
                          ) : null}
                        </div>
                      </div>
                    </td>
                    {PERMISSION_CATALOG.map((perm) => {
                      const granted = row.permissions.includes(perm.key);
                      return (
                        <td key={perm.key} className="px-1 py-3 text-center align-middle">
                          <span
                            aria-label={`${perm.labelAr}: ${granted ? a.staff.permissionGranted : a.staff.permissionDenied}`}
                            className={`inline-flex h-7 w-7 items-center justify-center rounded-lg border ${
                              granted
                                ? "border-transparent bg-[var(--hue-emerald-bg)] text-success"
                                : "border-line bg-fill text-[var(--muted)]/40"
                            }`}
                          >
                            {granted ? <CheckIcon size={14} /> : <span className="text-xs">—</span>}
                          </span>
                        </td>
                      );
                    })}
                    <td className="px-3 py-3 text-center align-middle">
                      <AdminBadge hue={row.isActive ? "emerald" : "red"} size="sm">
                        {row.isActive ? a.staff.active : a.staff.suspended}
                      </AdminBadge>
                    </td>
                    <td className="px-4 py-3 align-middle">
                      <div className="flex items-center justify-end gap-1">
                        <AdminButton type="button" variant="sm-ghost" onClick={() => openEdit(row)}>
                          {a.staff.edit}
                        </AdminButton>
                        <AdminActionMenu
                          title={row.displayName || row.email || a.staff.unnamed}
                          items={[
                            {
                              label: row.isActive ? a.staff.suspend : a.staff.reactivate,
                              tone: row.isActive ? "danger" : undefined,
                              disabled: pending,
                              onSelect: () => onToggleSuspend(row),
                              confirm: row.isActive
                                ? {
                                    title: a.staff.suspend,
                                    message: row.displayName || row.email || a.staff.unnamed,
                                    confirmLabel: a.staff.suspend,
                                  }
                                : undefined,
                            },
                          ]}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile / tablet: touch-friendly stackable cards */}
          <div className="mt-4 space-y-3 lg:hidden">
            {staff.map((row) => (
              <article key={row.id} className="admin-card p-4 sm:p-5">
                <div className="flex items-start gap-3">
                  <StaffAvatar name={row.displayName || row.email || "?"} active={row.isActive} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <h2 className="min-w-0 flex-1 truncate text-[15px] font-bold">
                        {row.displayName || row.email || a.staff.unnamed}
                      </h2>
                      <AdminBadge hue={row.isActive ? "emerald" : "red"} size="sm">
                        {row.isActive ? a.staff.active : a.staff.suspended}
                      </AdminBadge>
                    </div>
                    {row.email ? (
                      <p className="mt-0.5 truncate text-[13px] text-muted" dir="ltr">
                        {row.email}
                      </p>
                    ) : null}
                  </div>
                </div>

                <div className="mt-3">
                  <p className="admin-eyebrow mb-1.5">{a.staff.permissionsTitle}</p>
                  {row.permissions.length === 0 ? (
                    <span className="text-xs text-muted">{a.staff.noPermissions}</span>
                  ) : (
                    <PermissionMatrix permissions={row.permissions} />
                  )}
                </div>

                <div className="mt-4 flex items-center gap-2">
                  <AdminButton
                    type="button"
                    variant="secondary"
                    onClick={() => openEdit(row)}
                    className="flex-1"
                  >
                    {a.staff.edit}
                  </AdminButton>
                  <AdminActionMenu
                    title={row.displayName || row.email || a.staff.unnamed}
                    items={[
                      {
                        label: row.isActive ? a.staff.suspend : a.staff.reactivate,
                        tone: row.isActive ? "danger" : undefined,
                        disabled: pending,
                        onSelect: () => onToggleSuspend(row),
                        confirm: row.isActive
                          ? {
                              title: a.staff.suspend,
                              message: row.displayName || row.email || a.staff.unnamed,
                              confirmLabel: a.staff.suspend,
                            }
                          : undefined,
                      },
                    ]}
                  />
                </div>
              </article>
            ))}
          </div>
        </>
      )}

      {formOpen && mounted
        ? createPortal(
        <div
          className="admin-shell fixed inset-0 z-[100] flex items-end justify-center p-0 sm:items-center sm:p-4"
          dir="rtl"
          lang="ar"
        >
          <button
            type="button"
            aria-label={a.staff.closeForm}
            className="admin-overlay absolute inset-0 bg-[var(--overlay)] md:backdrop-blur-[2px]"
            onClick={closeForm}
          />
          <div
            role="dialog"
            aria-modal="true"
            className="relative z-10 flex max-h-[min(92dvh,900px)] w-full max-w-2xl flex-col admin-sheet-panel rounded-t-[24px] bg-[var(--admin-elevated)] shadow-[var(--admin-shadow-lg)] sm:max-h-[90vh] sm:rounded-2xl"
          >
            <div className="border-b border-line px-4 py-4 sm:px-6">
              <div className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-fill-strong sm:hidden" aria-hidden />
              <h2 className="text-lg font-bold">
                {editingRow ? a.staff.editEmployee : a.staff.newEmployee}
              </h2>
            </div>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6">
              {!editingId ? (
                <div>
                  <label className="mb-1.5 block text-sm font-medium">{a.login.email}</label>
                  <input
                    type="email"
                    dir="ltr"
                    autoComplete="off"
                    className="admin-input"
                    value={form.email}
                    onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                  />
                </div>
              ) : null}
              <div>
                <label className="mb-1.5 block text-sm font-medium">{a.staff.displayName}</label>
                <input
                  type="text"
                  className="admin-input"
                  value={form.displayName}
                  onChange={(e) => setForm((f) => ({ ...f, displayName: e.target.value }))}
                />
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-medium">
                  {editingId ? a.staff.newPasswordOptional : a.login.password}
                </label>
                <input
                  type="password"
                  dir="ltr"
                  autoComplete="new-password"
                  className="admin-input"
                  value={form.password}
                  onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
                />
              </div>
              {editingId ? (
                <label className="flex min-h-[48px] cursor-pointer flex-row-reverse items-center justify-between gap-3 rounded-xl bg-fill px-3.5 py-2">
                  <input
                    type="checkbox"
                    role="switch"
                    className="admin-switch"
                    checked={form.isActive}
                    onChange={(e) => setForm((f) => ({ ...f, isActive: e.target.checked }))}
                  />
                  <span className="text-sm font-medium">{a.staff.accountActive}</span>
                </label>
              ) : null}
              <div>
                <p className="mb-2 text-sm font-semibold">{a.staff.permissionsTitle}</p>
                <PermissionToggles
                  selected={form.permissions}
                  onChange={(permissions) => setForm((f) => ({ ...f, permissions }))}
                />
              </div>
            </div>
            <div className="flex flex-col-reverse gap-2 border-t border-line px-4 py-4 sm:flex-row sm:justify-end sm:px-6">
              <AdminButton type="button" variant="secondary" onClick={closeForm}>
                {a.staff.cancel}
              </AdminButton>
              <button
                type="button"
                disabled={pending}
                onClick={onSubmit}
                className="admin-btn-primary min-h-[44px] disabled:opacity-60"
              >
                {pending ? a.common.loading : editingId ? a.staff.save : a.staff.create}
              </button>
            </div>
          </div>
        </div>,
          document.body,
        )
        : null}
    </div>
  );
}
