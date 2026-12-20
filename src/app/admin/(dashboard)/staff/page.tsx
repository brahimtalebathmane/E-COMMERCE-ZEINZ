import { redirect } from "next/navigation";
import { assertOwnerUser } from "@/lib/auth/admin";
import { listStaffAction } from "./actions";
import { StaffAdminView } from "./StaffAdminView";
import { enforceAdminRoute } from "@/lib/auth/route-guard";

export const dynamic = "force-dynamic";

export default async function StaffAdminPage() {
  await enforceAdminRoute();
  try {
    await assertOwnerUser();
  } catch {
    redirect("/admin?error=forbidden");
  }

  const staff = await listStaffAction();
  return <StaffAdminView initialStaff={staff} />;
}
