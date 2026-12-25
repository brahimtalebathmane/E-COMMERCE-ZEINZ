"use client";

import { useState, useTransition } from "react";
import { adminAr as a } from "@/locales/admin-ar";
import {
  AdminActionMenu,
  AdminBadge,
  AdminButton,
  AdminEmptyState,
  AdminPageHeader,
  AdminSheet,
  AdminSheetActions,
} from "@/components/admin/ui";
import { PlusIcon } from "@/components/admin/AdminIcons";
import {
  createCountryAction,
  updateCountryAction,
  deleteCountryAction,
  type CountryInput,
} from "./actions";
import type { CountryAdminRow } from "@/types";

type Props = { initialCountries: CountryAdminRow[] };

const EMPTY_FORM: CountryInput = {
  name_ar: "",
  name_fr: "",
  iso_code: "",
  currency: "",
  meta_pixel_id_public: "",
  meta_pixel_id_server: "",
  is_active: true,
};

function toFormInput(c: CountryAdminRow): CountryInput {
  return {
    name_ar: c.name_ar,
    name_fr: c.name_fr,
    iso_code: c.iso_code,
    currency: c.currency,
    meta_pixel_id_public: c.meta_pixel_id_public ?? "",
    meta_pixel_id_server: c.meta_pixel_id_server ?? "",
    is_active: c.is_active,
  };
}

export function CountriesAdminView({ initialCountries }: Props) {
  const [countries, setCountries] = useState(initialCountries);
  const [editingId, setEditingId] = useState<string | "new" | null>(null);
  const [form, setForm] = useState<CountryInput>(EMPTY_FORM);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function openCreate() {
    setForm(EMPTY_FORM);
    setError(null);
    setEditingId("new");
  }

  function openEdit(country: CountryAdminRow) {
    setForm(toFormInput(country));
    setError(null);
    setEditingId(country.id);
  }

  function closeForm() {
    setEditingId(null);
    setError(null);
  }

  function submit() {
    setError(null);
    startTransition(async () => {
      const result =
        editingId === "new"
          ? await createCountryAction(form)
          : await updateCountryAction(editingId as string, form);

      if (!result.ok) {
        setError(result.error);
        return;
      }
      // Re-derive list ordering from the server on next navigation; optimistic
      // merge here keeps the UI responsive without a full reload.
      setCountries((prev) => {
        if (editingId === "new") {
          return prev; // real id only known after refetch; simplest is a soft refresh below.
        }
        return prev.map((c) =>
          c.id === editingId
            ? {
                ...c,
                name_ar: form.name_ar.trim(),
                name_fr: form.name_fr.trim(),
                iso_code: form.iso_code.trim().toUpperCase(),
                currency: form.currency.trim().toUpperCase(),
                meta_pixel_id_public: form.meta_pixel_id_public.trim() || null,
                meta_pixel_id_server: form.meta_pixel_id_server.trim() || null,
                is_active: form.is_active,
              }
            : c,
        );
      });
      closeForm();
      if (editingId === "new") {
        window.location.reload();
      }
    });
  }

  function remove(country: CountryAdminRow) {
    startTransition(async () => {
      const result = await deleteCountryAction(country.id);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setCountries((prev) => prev.filter((c) => c.id !== country.id));
    });
  }

  return (
    <div>
      <AdminPageHeader
        title={a.countries.title}
        subtitle={a.countries.subtitle}
        actions={
          <AdminButton onClick={openCreate}>
            <PlusIcon size={16} />
            {a.countries.addCountry}
          </AdminButton>
        }
      />

      {error && editingId === null ? (
        <p className="admin-alert-error mb-4" role="alert">
          {error}
        </p>
      ) : null}

      {countries.length === 0 ? (
        <AdminEmptyState title={a.countries.empty} />
      ) : (
        <div className="admin-card overflow-hidden">
          <ul className="divide-y divide-line">
            {countries.map((c) => (
              <li key={c.id} className="flex items-center gap-3 px-4 py-3.5 md:px-5">
                <span
                  aria-hidden
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-fill text-[13px] font-bold tracking-wide text-ink"
                  dir="ltr"
                >
                  {c.iso_code}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[15px] font-semibold text-ink">{c.name_ar}</p>
                  <p className="mt-0.5 truncate text-[13px] text-muted" dir="ltr">
                    {c.name_fr} · {c.currency}
                  </p>
                </div>
                <AdminBadge hue={c.is_active ? "emerald" : "neutral"} size="sm">
                  {c.is_active ? a.countries.isActive : a.countries.inactive}
                </AdminBadge>
                <AdminButton variant="sm-ghost" onClick={() => openEdit(c)} className="hidden sm:inline-flex">
                  {a.countries.edit}
                </AdminButton>
                <AdminActionMenu
                  title={c.name_ar}
                  items={[
                    { label: a.countries.edit, onSelect: () => openEdit(c) },
                    {
                      label: a.countries.delete,
                      tone: "danger",
                      disabled: pending,
                      onSelect: () => remove(c),
                      confirm: {
                        title: a.countries.delete,
                        message: a.countries.deleteConfirm,
                        confirmLabel: a.countries.delete,
                      },
                    },
                  ]}
                />
              </li>
            ))}
          </ul>
        </div>
      )}

      {editingId !== null ? (
        <AdminSheet
          title={editingId === "new" ? a.countries.newCountry : a.countries.editCountry}
          onClose={closeForm}
          busy={pending}
          footer={
            <AdminSheetActions>
              <AdminButton variant="secondary" onClick={closeForm} disabled={pending}>
                {a.countries.cancel}
              </AdminButton>
              <AdminButton onClick={submit} disabled={pending}>
                {editingId === "new" ? a.countries.create : a.countries.save}
              </AdminButton>
            </AdminSheetActions>
          }
        >
          <div className="space-y-4">

            {error ? (
              <p className="admin-alert-error" role="alert">
                {error}
              </p>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="text-sm font-medium">{a.countries.nameAr}</label>
                <input
                  className="mt-1 admin-input"
                  value={form.name_ar}
                  onChange={(e) => setForm((f) => ({ ...f, name_ar: e.target.value }))}
                />
              </div>
              <div>
                <label className="text-sm font-medium">{a.countries.nameFr}</label>
                <input
                  className="mt-1 admin-input"
                  value={form.name_fr}
                  onChange={(e) => setForm((f) => ({ ...f, name_fr: e.target.value }))}
                  dir="ltr"
                />
              </div>
              <div>
                <label className="text-sm font-medium">{a.countries.isoCode}</label>
                <input
                  className="mt-1 admin-input"
                  value={form.iso_code}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, iso_code: e.target.value.toUpperCase() }))
                  }
                  maxLength={2}
                  placeholder="MR"
                  dir="ltr"
                />
              </div>
              <div>
                <label className="text-sm font-medium">{a.countries.currency}</label>
                <input
                  className="mt-1 admin-input"
                  value={form.currency}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, currency: e.target.value.toUpperCase() }))
                  }
                  maxLength={3}
                  placeholder="MRU"
                  dir="ltr"
                />
              </div>
              <div>
                <label className="text-sm font-medium">{a.countries.metaPixelPublic}</label>
                <input
                  className="mt-1 admin-input"
                  value={form.meta_pixel_id_public}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, meta_pixel_id_public: e.target.value }))
                  }
                  dir="ltr"
                />
              </div>
              <div>
                <label className="text-sm font-medium">{a.countries.metaPixelServer}</label>
                <input
                  className="mt-1 admin-input"
                  value={form.meta_pixel_id_server}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, meta_pixel_id_server: e.target.value }))
                  }
                  dir="ltr"
                />
              </div>
            </div>
            <p className="text-xs text-muted">{a.countries.metaPixelHint}</p>

            <label className="flex min-h-[48px] cursor-pointer flex-row-reverse items-center justify-between gap-3 rounded-xl bg-fill px-3.5 text-sm font-medium">
              <input
                type="checkbox"
                role="switch"
                className="admin-switch"
                checked={form.is_active}
                onChange={(e) => setForm((f) => ({ ...f, is_active: e.target.checked }))}
              />
              {a.countries.isActive}
            </label>

          </div>
        </AdminSheet>
      ) : null}
    </div>
  );
}
