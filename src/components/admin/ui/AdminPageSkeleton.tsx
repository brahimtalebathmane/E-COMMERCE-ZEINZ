/**
 * Page-shaped loading state (redesign v2): the outline of the page that is
 * coming (title, tiles, rows) instead of a spinner, so the switch between
 * sections feels instant. Hidden for the first 150ms so fast loads never flash.
 */
export function AdminPageSkeleton({
  tiles = 0,
  rows = 6,
  chips = true,
}: {
  /** KPI tiles under the title (0 = none). */
  tiles?: number;
  /** List rows. */
  rows?: number;
  /** A strip of filter chips under the title. */
  chips?: boolean;
}) {
  return (
    <div className="admin-skeleton-page" aria-busy="true" aria-label="جارٍ التحميل…">
      <div className="mb-6 space-y-2.5">
        <div className="admin-skeleton h-7 w-44 md:h-8 md:w-56" />
        <div className="admin-skeleton h-4 w-64 max-w-full opacity-70" />
      </div>
      {chips ? (
        <div className="mb-5 flex gap-2 overflow-hidden">
          {[72, 96, 84, 64].map((w) => (
            <div key={w} className="admin-skeleton h-[38px] shrink-0 !rounded-full" style={{ width: w }} />
          ))}
        </div>
      ) : null}
      {tiles > 0 ? (
        <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {Array.from({ length: tiles }, (_, i) => (
            <div key={i} className="admin-card space-y-3 p-4">
              <div className="admin-skeleton h-3 w-20" />
              <div className="admin-skeleton h-6 w-28" />
            </div>
          ))}
        </div>
      ) : null}
      <div className="admin-card divide-y divide-line overflow-hidden">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex items-center gap-3 px-4 py-4">
            <div className="admin-skeleton h-10 w-10 shrink-0 !rounded-xl" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="admin-skeleton h-4" style={{ width: `${55 + ((i * 17) % 35)}%` }} />
              <div className="admin-skeleton h-3 opacity-70" style={{ width: `${30 + ((i * 23) % 30)}%` }} />
            </div>
            <div className="admin-skeleton hidden h-6 w-16 !rounded-full sm:block" />
          </div>
        ))}
      </div>
    </div>
  );
}
