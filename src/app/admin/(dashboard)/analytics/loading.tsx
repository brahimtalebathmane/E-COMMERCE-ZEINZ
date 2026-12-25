import { AdminPageSkeleton } from "@/components/admin/ui";

/** Section fallback: the outline of the page while its data loads. */
export default function SectionLoading() {
  return <AdminPageSkeleton tiles={4} rows={5} />;
}
