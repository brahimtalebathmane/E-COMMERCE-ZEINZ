import { AdminPageSkeleton } from "@/components/admin/ui";

/** Section fallback: the outline of the page while its data loads. */
export default function SectionLoading() {
  return <AdminPageSkeleton tiles={0} rows={4} chips={false} />;
}
