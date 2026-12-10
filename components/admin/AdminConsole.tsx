"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatRupees, formatRupeesFromPaise, rupeesToPaise } from "@/lib/format";
import { AlertIcon, CheckIcon, ShieldIcon } from "@/components/shell/Icons";
import { Badge } from "@/components/ui/Badge";
import { Card, SectionHeader } from "@/components/ui/Card";
import { KpiCard } from "@/components/ui/KpiCard";
import { WhatsAppLinkerPanel } from "@/components/ops/WhatsAppLinkerPanel";
import { AdminUpiPanel } from "@/components/admin/AdminUpiPanel";
import type {
  AdminOverviewDto,
  AdminPayoutAccountDto,
  AdminPayoutDto,
  AdminServiceDto,
  AdminSocietyDto,
  AdminWorkerDto,
} from "@/lib/api/handlers/admin";
import type { PlatformSettingsDto } from "@/lib/platform-settings-types";
import type { AppRole, KycStatus, SkillLevel } from "@/types/database";

type AdminTab =
  | "site"
  | "upi"
  | "whatsapp"
  | "catalog"
  | "workers"
  | "users"
  | "societies"
  | "ledger";

type ServiceDraft = {
  name: string;
  required_level: SkillLevel;
  visit_fee: string;
  base_rate: string;
  is_active: boolean;
};

type SocietyDraft = {
  name: string;
  address: string;
  admin_user_id: string;
  commission_bps: string;
};

function kycBadgeVariant(status: KycStatus): "success" | "warning" | "danger" {
  switch (status) {
    case "verified":
      return "success";
    case "pending":
      return "warning";
    case "rejected":
      return "danger";
  }
}

function roleBadgeVariant(role: AppRole): "obsidian" | "brand" | "success" | "neutral" {
  switch (role) {
    case "super_admin":
      return "obsidian";
    case "society_admin":
      return "brand";
    case "worker":
      return "success";
    case "customer":
      return "neutral";
  }
}

function buildServiceDrafts(services: AdminServiceDto[]): Record<string, ServiceDraft> {
  const out: Record<string, ServiceDraft> = {};
  for (const svc of services) {
    out[svc.id] = {
      name: svc.name,
      required_level: svc.required_level,
      visit_fee: String(svc.visit_fee),
      base_rate: String(svc.base_rate),
      is_active: svc.is_active,
    };
  }
  return out;
}

function buildSocietyDrafts(societies: AdminSocietyDto[]): Record<string, SocietyDraft> {
  const out: Record<string, SocietyDraft> = {};
  for (const soc of societies) {
    out[soc.id] = {
      name: soc.name,
      address: soc.address,
      admin_user_id: soc.admin_user_id,
      commission_bps: String(soc.commission_bps),
    };
  }
  return out;
}

export function AdminConsole({
  initialOverview,
  currentAdminId,
}: {
  initialOverview: AdminOverviewDto;
  currentAdminId: string;
}) {
  const router = useRouter();
  const [overview, setOverview] = useState<AdminOverviewDto>(initialOverview);
  const [activeTab, setActiveTab] = useState<AdminTab>("site");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // 1. Site & Config state
  const [settingsDraft, setSettingsDraft] = useState<PlatformSettingsDto>(
    initialOverview.settings
  );

  // 2. Catalog state
  const [newSkillName, setNewSkillName] = useState("");
  const [newServiceSkillId, setNewServiceSkillId] = useState(
    initialOverview.skills[0]?.id ?? ""
  );
  const [newServiceName, setNewServiceName] = useState("");
  const [newServiceLevel, setNewServiceLevel] = useState<SkillLevel>("standard");
  const [newServiceVisitFee, setNewServiceVisitFee] = useState("99");
  const [newServiceBaseRate, setNewServiceBaseRate] = useState("499");
  const [serviceDrafts, setServiceDrafts] = useState<Record<string, ServiceDraft>>(() =>
    buildServiceDrafts(initialOverview.services)
  );

  // 3. Workers & KYC state
  const [workerSearch, setWorkerSearch] = useState("");
  const [workerKycFilter, setWorkerKycFilter] = useState<"all" | KycStatus>("all");
  const [aadhaarByWorker, setAadhaarByWorker] = useState<Record<string, string>>({});
  const [skillPickByWorker, setSkillPickByWorker] = useState<Record<string, string>>({});
  const [levelPickByWorker, setLevelPickByWorker] = useState<Record<string, SkillLevel>>({});

  // 4. Users & Roles state
  const [userSearch, setUserSearch] = useState("");
  const [userRoleFilter, setUserRoleFilter] = useState<"all" | AppRole>("all");
  const [roleDraftByUser, setRoleDraftByUser] = useState<Record<string, AppRole>>({});

  // 5. Societies & Flats state
  const [newSocName, setNewSocName] = useState("");
  const [newSocAddress, setNewSocAddress] = useState("");
  const [newSocLat, setNewSocLat] = useState("26.9124");
  const [newSocLng, setNewSocLng] = useState("75.7873");
  const [newSocAdminId, setNewSocAdminId] = useState(
    initialOverview.users[0]?.id ?? ""
  );
  const [newSocCommissionBps, setNewSocCommissionBps] = useState(
    String(initialOverview.settings.default_society_commission_bps)
  );
  const [societyDrafts, setSocietyDrafts] = useState<Record<string, SocietyDraft>>(() =>
    buildSocietyDrafts(initialOverview.societies)
  );
  const [newFlatBlockBySoc, setNewFlatBlockBySoc] = useState<Record<string, string>>({});
  const [newFlatNumberBySoc, setNewFlatNumberBySoc] = useState<Record<string, string>>({});

  // 6. Payout Accounts & Manual Settlement state
  const [fundAccountByAcct, setFundAccountByAcct] = useState<Record<string, string>>({});
  const [utrByPayout, setUtrByPayout] = useState<Record<string, string>>({});

  const bpsSum =
    settingsDraft.worker_share_bps +
    settingsDraft.warranty_hold_bps +
    settingsDraft.platform_fee_bps;

  const filteredWorkers = useMemo(() => {
    const q = workerSearch.trim().toLowerCase();
    return overview.workers.filter((w) => {
      if (workerKycFilter !== "all" && w.kyc_status !== workerKycFilter) {
        return false;
      }
      if (!q) return true;
      return (
        w.full_name.toLowerCase().includes(q) ||
        w.masked_phone.toLowerCase().includes(q)
      );
    });
  }, [overview.workers, workerSearch, workerKycFilter]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    return overview.users.filter((u) => {
      if (userRoleFilter !== "all" && u.role !== userRoleFilter) {
        return false;
      }
      if (!q) return true;
      return (
        u.full_name.toLowerCase().includes(q) ||
        u.masked_phone.toLowerCase().includes(q)
      );
    });
  }, [overview.users, userSearch, userRoleFilter]);

  async function refreshOverview() {
    const res = await fetch("/api/admin/overview", {
      method: "GET",
      cache: "no-store",
    });
    if (!res.ok) {
      throw new Error("Could not refresh company admin overview");
    }
    const next = (await res.json()) as AdminOverviewDto;
    setOverview(next);
    setSettingsDraft(next.settings);
    setServiceDrafts(buildServiceDrafts(next.services));
    setSocietyDrafts(buildSocietyDrafts(next.societies));
    if (!newServiceSkillId && next.skills[0]?.id) {
      setNewServiceSkillId(next.skills[0].id);
    }
    if (!newSocAdminId && next.users[0]?.id) {
      setNewSocAdminId(next.users[0].id);
    }
  }

  async function handleRefreshClick() {
    if (busyKey) return;
    setBusyKey("refresh");
    setErrorMsg(null);
    try {
      await refreshOverview();
      setSuccessMsg("Admin workspace refreshed.");
    } catch {
      setErrorMsg("Failed to refresh admin data.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (busyKey) return;

    if (bpsSum !== 10_000) {
      setErrorMsg(
        `Fee split BPS must sum to 10,000 (currently ${bpsSum.toLocaleString("en-IN")}).`
      );
      return;
    }
    if (settingsDraft.default_society_commission_bps > settingsDraft.platform_fee_bps) {
      setErrorMsg(
        "Default society commission BPS cannot exceed platform fee BPS."
      );
      return;
    }

    setBusyKey("settings");
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const payload = {
        app_name: settingsDraft.app_name.trim(),
        tagline: settingsDraft.tagline.trim(),
        city_name: settingsDraft.city_name.trim(),
        hero_badge_text: settingsDraft.hero_badge_text.trim(),
        hero_title: settingsDraft.hero_title.trim(),
        hero_subtitle: settingsDraft.hero_subtitle.trim(),
        announcement_banner:
          settingsDraft.announcement_banner && settingsDraft.announcement_banner.trim().length > 0
            ? settingsDraft.announcement_banner.trim()
            : null,
        maintenance_mode: settingsDraft.maintenance_mode,
        bookings_enabled: settingsDraft.bookings_enabled,
        drives_enabled: settingsDraft.drives_enabled,
        poll_interval_ms: settingsDraft.poll_interval_ms,
        dispatch_config: settingsDraft.dispatch_config,
        worker_share_bps: settingsDraft.worker_share_bps,
        warranty_hold_bps: settingsDraft.warranty_hold_bps,
        platform_fee_bps: settingsDraft.platform_fee_bps,
        default_society_commission_bps: settingsDraft.default_society_commission_bps,
        warranty_hours: settingsDraft.warranty_hours,
        wa_otp_template:
          settingsDraft.wa_otp_template &&
          settingsDraft.wa_otp_template.trim().length > 0
            ? settingsDraft.wa_otp_template.trim()
            : null,
      };

      const res = await fetch("/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await res.json()) as PlatformSettingsDto & {
        error?: { message?: string };
      };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Failed to update webapp settings.");
        return;
      }

      await refreshOverview();
      router.refresh();
      setSuccessMsg("Webapp settings saved and applied live across the platform.");
    } catch {
      setErrorMsg("Network error while saving webapp settings.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateSkill(e: React.FormEvent) {
    e.preventDefault();
    if (busyKey) return;
    const clean = newSkillName.trim();
    if (!clean) {
      setErrorMsg("Enter a skill name first.");
      return;
    }

    setBusyKey("create-skill");
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch("/api/admin/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: clean }),
      });
      const body = (await res.json()) as {
        id?: string;
        name?: string;
        error?: { message?: string };
      };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Could not create skill.");
        return;
      }
      setNewSkillName("");
      if (body.id) setNewServiceSkillId(body.id);
      await refreshOverview();
      setSuccessMsg(`Skill "${body.name ?? clean}" added.`);
    } catch {
      setErrorMsg("Network error while adding skill.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateService(e: React.FormEvent) {
    e.preventDefault();
    if (busyKey) return;
    const visitFee = Number(newServiceVisitFee);
    const baseRate = Number(newServiceBaseRate);
    if (!newServiceSkillId || !newServiceName.trim() || visitFee <= 0 || baseRate <= 0) {
      setErrorMsg("Select a skill and enter valid service name, visit fee, and base rate.");
      return;
    }

    setBusyKey("create-service");
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch("/api/admin/services", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          skill_id: newServiceSkillId,
          name: newServiceName.trim(),
          required_level: newServiceLevel,
          visit_fee: visitFee,
          base_rate: baseRate,
          is_active: true,
        }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Could not create service.");
        return;
      }
      setNewServiceName("");
      await refreshOverview();
      setSuccessMsg("Service added to live rate card.");
    } catch {
      setErrorMsg("Network error while creating service.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveService(serviceId: string) {
    if (busyKey) return;
    const draft = serviceDrafts[serviceId];
    if (!draft) return;

    const visitFee = Number(draft.visit_fee);
    const baseRate = Number(draft.base_rate);
    if (!draft.name.trim() || visitFee <= 0 || baseRate <= 0) {
      setErrorMsg("Service name, visit fee, and base rate must be valid.");
      return;
    }

    setBusyKey(`svc-${serviceId}`);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(`/api/admin/services/${serviceId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: draft.name.trim(),
          required_level: draft.required_level,
          visit_fee: visitFee,
          base_rate: baseRate,
          is_active: draft.is_active,
        }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Could not update service.");
        return;
      }
      await refreshOverview();
      setSuccessMsg(`Updated service "${draft.name.trim()}".`);
    } catch {
      setErrorMsg("Network error while updating service.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleWorkerKyc(
    worker: AdminWorkerDto,
    kycStatus: KycStatus
  ) {
    if (busyKey) return;
    const aadhaarInput = aadhaarByWorker[worker.user_id]?.trim();
    if (aadhaarInput && !/^[0-9]{4}$/.test(aadhaarInput)) {
      setErrorMsg("Aadhaar last 4 digits must be exactly 4 numbers.");
      return;
    }

    setBusyKey(`kyc-${worker.user_id}`);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(`/api/admin/workers/${worker.user_id}/kyc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kyc_status: kycStatus,
          ...(aadhaarInput ? { aadhaar_last4: aadhaarInput } : {}),
        }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Could not update worker KYC status.");
        return;
      }
      await refreshOverview();
      setSuccessMsg(`Updated ${worker.full_name} KYC to ${kycStatus}.`);
    } catch {
      setErrorMsg("Network error while updating worker KYC.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleAssignWorkerSkill(workerId: string) {
    if (busyKey) return;
    const skillId = skillPickByWorker[workerId] ?? overview.skills[0]?.id ?? "";
    const level = levelPickByWorker[workerId] ?? "standard";
    if (!skillId) {
      setErrorMsg("Create at least one skill before assigning worker skills.");
      return;
    }

    setBusyKey(`wskill-${workerId}`);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(`/api/admin/workers/${workerId}/skills`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skill_id: skillId, skill_level: level }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Could not assign worker skill.");
        return;
      }
      await refreshOverview();
      setSuccessMsg("Worker skill level updated.");
    } catch {
      setErrorMsg("Network error while assigning worker skill.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemoveWorkerSkill(workerId: string, skillId: string) {
    if (busyKey) return;
    setBusyKey(`wskill-del-${workerId}-${skillId}`);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(`/api/admin/workers/${workerId}/skills`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skill_id: skillId, remove: true }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Could not remove worker skill.");
        return;
      }
      await refreshOverview();
      setSuccessMsg("Worker skill removed.");
    } catch {
      setErrorMsg("Network error while removing worker skill.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUpdateUserRole(userId: string) {
    if (busyKey) return;
    const targetUser = overview.users.find((u) => u.id === userId);
    if (!targetUser) return;
    const nextRole = roleDraftByUser[userId] ?? targetUser.role;

    setBusyKey(`role-${userId}`);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(`/api/admin/users/${userId}/role`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: nextRole }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Could not update user role.");
        return;
      }
      await refreshOverview();
      setSuccessMsg(`Updated ${targetUser.full_name} role to ${nextRole}.`);
    } catch {
      setErrorMsg("Network error while updating user role.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateSociety(e: React.FormEvent) {
    e.preventDefault();
    if (busyKey) return;
    const lat = Number(newSocLat);
    const lng = Number(newSocLng);
    const commBps = Number(newSocCommissionBps);
    if (!newSocName.trim() || !newSocAddress.trim() || !newSocAdminId) {
      setErrorMsg("Provide society name, address, and assigned society admin.");
      return;
    }

    setBusyKey("create-society");
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch("/api/admin/societies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newSocName.trim(),
          address: newSocAddress.trim(),
          location: { lat, lng },
          admin_user_id: newSocAdminId,
          commission_bps: commBps,
        }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Could not create society.");
        return;
      }
      setNewSocName("");
      setNewSocAddress("");
      await refreshOverview();
      setSuccessMsg("Society created.");
    } catch {
      setErrorMsg("Network error while creating society.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveSociety(societyId: string) {
    if (busyKey) return;
    const draft = societyDrafts[societyId];
    if (!draft) return;

    setBusyKey(`soc-${societyId}`);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(`/api/admin/societies/${societyId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: draft.name.trim(),
          address: draft.address.trim(),
          admin_user_id: draft.admin_user_id,
          commission_bps: Number(draft.commission_bps),
        }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Could not update society.");
        return;
      }
      await refreshOverview();
      setSuccessMsg(`Updated society "${draft.name.trim()}".`);
    } catch {
      setErrorMsg("Network error while updating society.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleAddFlat(societyId: string) {
    if (busyKey) return;
    const block = (newFlatBlockBySoc[societyId] ?? "").trim();
    const flatNumber = (newFlatNumberBySoc[societyId] ?? "").trim();
    if (!block || !flatNumber) {
      setErrorMsg("Enter both block and flat number.");
      return;
    }

    setBusyKey(`flat-${societyId}`);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(`/api/admin/societies/${societyId}/flats`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ block, flat_number: flatNumber }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Could not add flat.");
        return;
      }
      setNewFlatBlockBySoc((prev) => ({ ...prev, [societyId]: "" }));
      setNewFlatNumberBySoc((prev) => ({ ...prev, [societyId]: "" }));
      await refreshOverview();
      setSuccessMsg(`Added flat ${block}-${flatNumber}.`);
    } catch {
      setErrorMsg("Network error while adding flat.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveOtpTemplate(e: React.FormEvent) {
    e.preventDefault();
    if (busyKey) return;
    setBusyKey("otp-template");
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const cleanTpl =
        settingsDraft.wa_otp_template &&
        settingsDraft.wa_otp_template.trim().length > 0
          ? settingsDraft.wa_otp_template.trim()
          : null;
      const res = await fetch("/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wa_otp_template: cleanTpl }),
      });
      const body = (await res.json()) as PlatformSettingsDto & {
        error?: { message?: string };
      };
      if (!res.ok) {
        setErrorMsg(body.error?.message ?? "Failed to update OTP template.");
        return;
      }
      await refreshOverview();
      router.refresh();
      setSuccessMsg(
        cleanTpl
          ? "Custom WhatsApp OTP template saved."
          : "Reset WhatsApp OTP message to default template."
      );
    } catch {
      setErrorMsg("Network error while saving WhatsApp OTP template.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleVerifyPayoutAccount(
    acct: AdminPayoutAccountDto,
    isVerified: boolean
  ) {
    if (busyKey) return;
    setBusyKey(`payout-acct-${acct.id}`);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const fundRef = (fundAccountByAcct[acct.id] ?? "").trim();
      const res = await fetch(`/api/admin/payout-accounts/${acct.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          is_verified: isVerified,
          ...(fundRef ? { provider_fund_account_id: fundRef } : {}),
        }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(
          body.error?.message ?? "Could not update payout account status."
        );
        return;
      }
      setFundAccountByAcct((prev) => {
        const next = { ...prev };
        delete next[acct.id];
        return next;
      });
      await refreshOverview();
      router.refresh();
      setSuccessMsg(
        isVerified
          ? `Verified payout account for ${acct.full_name}.`
          : `Marked payout account unverified for ${acct.full_name}.`
      );
    } catch {
      setErrorMsg("Network error while verifying payout account.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleMarkPayoutPaid(po: AdminPayoutDto) {
    if (busyKey) return;
    const utr = (utrByPayout[po.id] ?? "").trim();
    if (!utr) {
      setErrorMsg("Enter a valid 10-24 character UTR reference first.");
      return;
    }
    setBusyKey(`manual-payout-${po.id}`);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch(`/api/admin/payouts/${po.id}/mark-paid`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ utr_number: utr }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) {
        setErrorMsg(
          body.error?.message ?? "Could not settle payout with UTR."
        );
        return;
      }
      setUtrByPayout((prev) => {
        const next = { ...prev };
        delete next[po.id];
        return next;
      });
      await refreshOverview();
      router.refresh();
      setSuccessMsg(
        `Settled payout for ${po.recipient_name} (UTR ${utr}).`
      );
    } catch {
      setErrorMsg("Network error while recording manual payout UTR.");
    } finally {
      setBusyKey(null);
    }
  }

  const tabs: Array<{ id: AdminTab; label: string }> = [
    { id: "site", label: "Site & Config" },
    { id: "upi", label: "UPI & QR Pricing" },
    { id: "whatsapp", label: "WhatsApp OTP" },
    { id: "catalog", label: `Catalog (${overview.services.length})` },
    { id: "workers", label: `Workers (${overview.workers.length})` },
    { id: "users", label: `Users (${overview.users.length})` },
    { id: "societies", label: `Societies (${overview.societies.length})` },
    { id: "ledger", label: "Operations & Ledger" },
  ];

  const { summary } = overview;

  return (
    <div className="flex flex-col gap-lg">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-md">
        <div className="flex flex-col gap-xs min-w-0">
          <div className="flex flex-wrap items-center gap-sm">
            <Badge variant="obsidian" icon={<ShieldIcon aria-hidden="true" />}>
              super_admin
            </Badge>
            <Badge
              variant={overview.settings.maintenance_mode ? "warning" : "success"}
            >
              {overview.settings.maintenance_mode
                ? "Maintenance Mode ON"
                : "Platform Live"}
            </Badge>
          </div>
          <h1 className="text-h1 md:text-h1-lg font-bold text-primary">
            Company Admin Control Center
          </h1>
          <p className="text-body-md text-secondary">
            Change live webapp branding, feature toggles, dispatch &amp; fee splits, service catalog, worker KYC, user roles, and societies.
          </p>
        </div>

        <div className="flex flex-wrap gap-sm shrink-0">
          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() => void handleRefreshClick()}
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle transition-colors"
          >
            {busyKey === "refresh" ? "Refreshing..." : "Refresh"}
          </button>
          <Link
            href="/ops"
            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-tertiary text-on-tertiary text-label-lg font-semibold hover:bg-tertiary-container transition-colors"
          >
            Open Ops Console
          </Link>
        </div>
      </div>

      {/* KPI Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-md">
        <KpiCard
          label="Users & Workers"
          value={summary.total_users.toLocaleString("en-IN")}
          hint={`${summary.total_workers} workers · ${summary.pending_kyc_workers} KYC pending`}
        />
        <KpiCard
          label="Active Services"
          value={summary.active_services.toLocaleString("en-IN")}
          hint={`${summary.total_societies} societies configured`}
          accent="brand"
        />
        <KpiCard
          label="Paid Volume"
          value={formatRupeesFromPaise(rupeesToPaise(summary.paid_volume_rupees))}
          hint={`${summary.total_jobs} total jobs`}
          accent="success"
        />
        <KpiCard
          label="Ops & Payouts"
          value={(
            summary.open_claims_count +
            summary.open_disputes_count +
            summary.open_incidents_count
          ).toLocaleString("en-IN")}
          hint={`${summary.queued_payouts_count} queued payouts`}
          accent={
            summary.open_incidents_count > 0 || summary.pending_kyc_workers > 0
              ? "warning"
              : "default"
          }
        />
      </div>

      {/* Feedback banners */}
      {errorMsg ? (
        <div
          role="alert"
          className="rounded-md bg-danger-container text-on-danger-container border border-danger p-md text-body-sm font-semibold flex items-center gap-xs"
        >
          <AlertIcon aria-hidden="true" className="shrink-0" />
          <span>{errorMsg}</span>
        </div>
      ) : null}
      {successMsg ? (
        <div
          role="status"
          className="rounded-md bg-success-container text-on-success-container border border-success p-md text-body-sm font-semibold flex items-center gap-xs"
        >
          <CheckIcon aria-hidden="true" className="shrink-0" />
          <span>{successMsg}</span>
        </div>
      ) : null}

      {/* Tabs */}
      <div
        role="tablist"
        aria-label="Company Admin Sections"
        className="flex flex-wrap gap-sm"
      >
        {tabs.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => {
                setActiveTab(tab.id);
                setErrorMsg(null);
              }}
              className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md border text-label-lg font-semibold transition-colors ${
                active
                  ? "bg-primary text-on-primary border-primary"
                  : "bg-surface text-primary border-border hover:bg-subtle"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* ==================== TAB 1: SITE & CONFIG ==================== */}
      {activeTab === "site" ? (
        <form onSubmit={(e) => void handleSaveSettings(e)} className="flex flex-col gap-lg">
          <Card className="flex flex-col gap-md">
            <SectionHeader
              eyebrow="Live Storefront & Copy"
              title="Webapp Branding & Home Page"
              description="Changes immediately update the top bar, city badge, home hero, and global announcement banner."
            />

            <div className="grid grid-cols-1 md:grid-cols-3 gap-md">
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-app-name" className="text-label-sm font-semibold text-primary">
                  App Name
                </label>
                <input
                  id="admin-app-name"
                  type="text"
                  required
                  value={settingsDraft.app_name}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({ ...prev, app_name: e.target.value }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                />
              </div>
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-city-name" className="text-label-sm font-semibold text-primary">
                  Operating City
                </label>
                <input
                  id="admin-city-name"
                  type="text"
                  required
                  value={settingsDraft.city_name}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({ ...prev, city_name: e.target.value }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                />
              </div>
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-tagline" className="text-label-sm font-semibold text-primary">
                  Tagline
                </label>
                <input
                  id="admin-tagline"
                  type="text"
                  required
                  value={settingsDraft.tagline}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({ ...prev, tagline: e.target.value }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-md">
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-hero-badge" className="text-label-sm font-semibold text-primary">
                  Hero Badge Text
                </label>
                <input
                  id="admin-hero-badge"
                  type="text"
                  required
                  value={settingsDraft.hero_badge_text}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      hero_badge_text: e.target.value,
                    }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                />
              </div>
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-announcement" className="text-label-sm font-semibold text-primary">
                  Global Announcement Banner (optional)
                </label>
                <input
                  id="admin-announcement"
                  type="text"
                  placeholder="Leave blank to hide banner"
                  value={settingsDraft.announcement_banner ?? ""}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      announcement_banner: e.target.value || null,
                    }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                />
              </div>
            </div>

            <div className="flex flex-col gap-xs">
              <label htmlFor="admin-hero-title" className="text-label-sm font-semibold text-primary">
                Hero Headline
              </label>
              <input
                id="admin-hero-title"
                type="text"
                required
                value={settingsDraft.hero_title}
                onChange={(e) =>
                  setSettingsDraft((prev) => ({ ...prev, hero_title: e.target.value }))
                }
                className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
              />
            </div>

            <div className="flex flex-col gap-xs">
              <label htmlFor="admin-hero-subtitle" className="text-label-sm font-semibold text-primary">
                Hero Subtitle
              </label>
              <textarea
                id="admin-hero-subtitle"
                rows={3}
                required
                value={settingsDraft.hero_subtitle}
                onChange={(e) =>
                  setSettingsDraft((prev) => ({
                    ...prev,
                    hero_subtitle: e.target.value,
                  }))
                }
                className="p-md rounded-md bg-surface border border-border text-body-md text-primary"
              />
            </div>
          </Card>

          <Card className="flex flex-col gap-md">
            <SectionHeader
              eyebrow="Feature Switches"
              title="Operations & Polling Controls"
              description="Gate new bookings or drives instantly, toggle maintenance mode, and tune client polling cadence."
            />

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-md">
              <label className="min-h-tap-min p-md rounded-md bg-subtle border border-border flex items-center justify-between gap-sm cursor-pointer">
                <span className="text-body-sm font-semibold text-primary">
                  Maintenance Mode
                </span>
                <input
                  type="checkbox"
                  checked={settingsDraft.maintenance_mode}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      maintenance_mode: e.target.checked,
                    }))
                  }
                  className="w-lg h-lg"
                />
              </label>
              <label className="min-h-tap-min p-md rounded-md bg-subtle border border-border flex items-center justify-between gap-sm cursor-pointer">
                <span className="text-body-sm font-semibold text-primary">
                  Bookings Enabled
                </span>
                <input
                  type="checkbox"
                  checked={settingsDraft.bookings_enabled}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      bookings_enabled: e.target.checked,
                    }))
                  }
                  className="w-lg h-lg"
                />
              </label>
              <label className="min-h-tap-min p-md rounded-md bg-subtle border border-border flex items-center justify-between gap-sm cursor-pointer">
                <span className="text-body-sm font-semibold text-primary">
                  Society Drives Enabled
                </span>
                <input
                  type="checkbox"
                  checked={settingsDraft.drives_enabled}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      drives_enabled: e.target.checked,
                    }))
                  }
                  className="w-lg h-lg"
                />
              </label>
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-poll-ms" className="text-label-sm font-semibold text-primary">
                  Poll Interval (ms)
                </label>
                <input
                  id="admin-poll-ms"
                  type="number"
                  min={1000}
                  max={60000}
                  step={500}
                  value={settingsDraft.poll_interval_ms}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      poll_interval_ms: Number(e.target.value) || 3000,
                    }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                />
              </div>
            </div>
          </Card>

          <Card className="flex flex-col gap-md">
            <SectionHeader
              eyebrow="Money & Escrow"
              title="Fee Splits & Warranty Reserve"
              description="Splits are stored in basis points (100 bps = 1%). Worker + Warranty Hold + Platform Fee must equal 10,000 bps."
              action={
                <Badge variant={bpsSum === 10_000 ? "success" : "danger"}>
                  Sum: {bpsSum.toLocaleString("en-IN")} / 10,000 bps
                </Badge>
              }
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-md">
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-worker-bps" className="text-label-sm font-semibold text-primary">
                  Worker Share (bps)
                </label>
                <input
                  id="admin-worker-bps"
                  type="number"
                  min={0}
                  max={10000}
                  value={settingsDraft.worker_share_bps}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      worker_share_bps: Number(e.target.value) || 0,
                    }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                />
              </div>
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-hold-bps" className="text-label-sm font-semibold text-primary">
                  Warranty Hold (bps)
                </label>
                <input
                  id="admin-hold-bps"
                  type="number"
                  min={0}
                  max={10000}
                  value={settingsDraft.warranty_hold_bps}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      warranty_hold_bps: Number(e.target.value) || 0,
                    }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                />
              </div>
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-platform-bps" className="text-label-sm font-semibold text-primary">
                  Platform Fee (bps)
                </label>
                <input
                  id="admin-platform-bps"
                  type="number"
                  min={0}
                  max={10000}
                  value={settingsDraft.platform_fee_bps}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      platform_fee_bps: Number(e.target.value) || 0,
                    }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                />
              </div>
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-soc-bps" className="text-label-sm font-semibold text-primary">
                  Default Society Comm (bps)
                </label>
                <input
                  id="admin-soc-bps"
                  type="number"
                  min={0}
                  max={10000}
                  value={settingsDraft.default_society_commission_bps}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      default_society_commission_bps: Number(e.target.value) || 0,
                    }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                />
              </div>
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-warranty-hrs" className="text-label-sm font-semibold text-primary">
                  Warranty Window (hours)
                </label>
                <input
                  id="admin-warranty-hrs"
                  type="number"
                  min={1}
                  max={720}
                  value={settingsDraft.warranty_hours}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      warranty_hours: Number(e.target.value) || 48,
                    }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                />
              </div>
            </div>
          </Card>

          <Card className="flex flex-col gap-md">
            <SectionHeader
              eyebrow="Dispatch Engine"
              title="Wave Radius, Rating & Timing"
              description="Live dispatch parameters passed to advance_wave() and create_job()."
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-md">
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-freshness-s" className="text-label-sm font-semibold text-primary">
                  Worker Location Freshness (seconds)
                </label>
                <input
                  id="admin-freshness-s"
                  type="number"
                  min={30}
                  max={86400}
                  value={settingsDraft.dispatch_config.freshnessWindowSeconds}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      dispatch_config: {
                        ...prev.dispatch_config,
                        freshnessWindowSeconds: Number(e.target.value) || 900,
                      },
                    }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                />
              </div>
              <div className="flex flex-col gap-xs">
                <label htmlFor="admin-job-expiry-h" className="text-label-sm font-semibold text-primary">
                  On-Demand Job Expiry (hours)
                </label>
                <input
                  id="admin-job-expiry-h"
                  type="number"
                  min={1}
                  max={72}
                  value={settingsDraft.dispatch_config.jobExpiryHours}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      dispatch_config: {
                        ...prev.dispatch_config,
                        jobExpiryHours: Number(e.target.value) || 3,
                      },
                    }))
                  }
                  className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-md">
              {(
                [
                  { key: "wave1", title: "Wave 1 (Top Rated)" },
                  { key: "wave2", title: "Wave 2 (Expanded)" },
                  { key: "wave3Plus", title: "Wave 3+ (Wide)" },
                ] as const
              ).map(({ key, title }) => {
                const wave = settingsDraft.dispatch_config[key];
                return (
                  <div
                    key={key}
                    className="rounded-md bg-subtle border border-border p-md flex flex-col gap-sm"
                  >
                    <h3 className="text-h3 font-semibold text-primary">{title}</h3>
                    <div className="flex flex-col gap-xs">
                      <label
                        htmlFor={`admin-${key}-radius`}
                        className="text-label-sm font-semibold text-secondary"
                      >
                        Radius (meters)
                      </label>
                      <input
                        id={`admin-${key}-radius`}
                        type="number"
                        min={100}
                        max={100000}
                        value={wave.radiusMeters}
                        onChange={(e) =>
                          setSettingsDraft((prev) => ({
                            ...prev,
                            dispatch_config: {
                              ...prev.dispatch_config,
                              [key]: {
                                ...prev.dispatch_config[key],
                                radiusMeters: Number(e.target.value) || 1000,
                              },
                            },
                          }))
                        }
                        className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                      />
                    </div>
                    <div className="flex flex-col gap-xs">
                      <label
                        htmlFor={`admin-${key}-rating`}
                        className="text-label-sm font-semibold text-secondary"
                      >
                        Minimum Rating (0–5)
                      </label>
                      <input
                        id={`admin-${key}-rating`}
                        type="number"
                        min={0}
                        max={5}
                        step={0.1}
                        value={wave.minRating}
                        onChange={(e) =>
                          setSettingsDraft((prev) => ({
                            ...prev,
                            dispatch_config: {
                              ...prev.dispatch_config,
                              [key]: {
                                ...prev.dispatch_config[key],
                                minRating: Number(e.target.value) || 0,
                              },
                            },
                          }))
                        }
                        className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                      />
                    </div>
                    <div className="flex flex-col gap-xs">
                      <label
                        htmlFor={`admin-${key}-ttl`}
                        className="text-label-sm font-semibold text-secondary"
                      >
                        Wave TTL (seconds)
                      </label>
                      <input
                        id={`admin-${key}-ttl`}
                        type="number"
                        min={5}
                        max={3600}
                        value={wave.ttlSeconds}
                        onChange={(e) =>
                          setSettingsDraft((prev) => ({
                            ...prev,
                            dispatch_config: {
                              ...prev.dispatch_config,
                              [key]: {
                                ...prev.dispatch_config[key],
                                ttlSeconds: Number(e.target.value) || 30,
                              },
                            },
                          }))
                        }
                        className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busyKey !== null}
                className="inline-flex items-center justify-center min-h-tap-min px-lg py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container transition-colors w-full sm:w-auto"
              >
                {busyKey === "settings" ? "Saving..." : "Save Webapp Settings"}
              </button>
            </div>
          </Card>
        </form>
      ) : null}

      {/* ==================== TAB 2: CATALOG ==================== */}
      {activeTab === "catalog" ? (
        <div className="flex flex-col gap-lg">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-lg">
            <Card className="flex flex-col gap-md">
              <SectionHeader
                eyebrow="Trades"
                title="Add Skill"
                description="Skills group services and worker qualifications (e.g. plumber, electrician)."
              />
              <form onSubmit={(e) => void handleCreateSkill(e)} className="flex flex-col sm:flex-row gap-sm">
                <label htmlFor="admin-new-skill" className="sr-only">
                  Skill Name
                </label>
                <input
                  id="admin-new-skill"
                  type="text"
                  placeholder="e.g. appliance_repair"
                  value={newSkillName}
                  onChange={(e) => setNewSkillName(e.target.value)}
                  className="flex-1 min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                />
                <button
                  type="submit"
                  disabled={busyKey !== null}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container shrink-0"
                >
                  {busyKey === "create-skill" ? "Adding..." : "Add Skill"}
                </button>
              </form>
              <div className="flex flex-wrap gap-xs">
                {overview.skills.map((sk) => (
                  <Badge key={sk.id} variant="neutral">
                    {sk.name}
                  </Badge>
                ))}
              </div>
            </Card>

            <Card className="flex flex-col gap-md">
              <SectionHeader
                eyebrow="Rate Card"
                title="Create New Service"
                description="Add a fixed-rate service to the booking catalog."
              />
              <form onSubmit={(e) => void handleCreateService(e)} className="flex flex-col gap-sm">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-sm">
                  <div className="flex flex-col gap-xs">
                    <label htmlFor="new-svc-skill" className="text-label-sm font-semibold text-primary">
                      Skill
                    </label>
                    <select
                      id="new-svc-skill"
                      value={newServiceSkillId}
                      onChange={(e) => setNewServiceSkillId(e.target.value)}
                      className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                    >
                      {overview.skills.map((sk) => (
                        <option key={sk.id} value={sk.id}>
                          {sk.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex flex-col gap-xs">
                    <label htmlFor="new-svc-level" className="text-label-sm font-semibold text-primary">
                      Required Level
                    </label>
                    <select
                      id="new-svc-level"
                      value={newServiceLevel}
                      onChange={(e) =>
                        setNewServiceLevel(e.target.value as SkillLevel)
                      }
                      className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                    >
                      <option value="standard">standard</option>
                      <option value="heavy">heavy</option>
                    </select>
                  </div>
                </div>
                <div className="flex flex-col gap-xs">
                  <label htmlFor="new-svc-name" className="text-label-sm font-semibold text-primary">
                    Service Name
                  </label>
                  <input
                    id="new-svc-name"
                    type="text"
                    placeholder="e.g. Concealed Cistern Overhaul"
                    value={newServiceName}
                    onChange={(e) => setNewServiceName(e.target.value)}
                    className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-sm">
                  <div className="flex flex-col gap-xs">
                    <label htmlFor="new-svc-visit" className="text-label-sm font-semibold text-primary">
                      Visit Fee (₹)
                    </label>
                    <input
                      id="new-svc-visit"
                      type="number"
                      min={1}
                      step="0.01"
                      value={newServiceVisitFee}
                      onChange={(e) => setNewServiceVisitFee(e.target.value)}
                      className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                    />
                  </div>
                  <div className="flex flex-col gap-xs">
                    <label htmlFor="new-svc-base" className="text-label-sm font-semibold text-primary">
                      Base Rate (₹)
                    </label>
                    <input
                      id="new-svc-base"
                      type="number"
                      min={1}
                      step="0.01"
                      value={newServiceBaseRate}
                      onChange={(e) => setNewServiceBaseRate(e.target.value)}
                      className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={busyKey !== null}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container"
                >
                  {busyKey === "create-service" ? "Creating..." : "Create Service"}
                </button>
              </form>
            </Card>
          </div>

          <Card className="flex flex-col gap-md">
            <SectionHeader
              eyebrow="Existing Services"
              title="Edit Rate Card & Availability"
              description="Update service names, prices, skill tiers, or deactivate services without touching past jobs."
            />

            {overview.services.length === 0 ? (
              <p className="text-body-md text-secondary">No services configured yet.</p>
            ) : (
              <div className="flex flex-col gap-md">
                {overview.services.map((svc) => {
                  const draft = serviceDrafts[svc.id] ?? {
                    name: svc.name,
                    required_level: svc.required_level,
                    visit_fee: String(svc.visit_fee),
                    base_rate: String(svc.base_rate),
                    is_active: svc.is_active,
                  };
                  return (
                    <div
                      key={svc.id}
                      className="rounded-md bg-subtle border border-border p-md flex flex-col gap-sm"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-sm">
                        <div className="flex items-center gap-xs">
                          <Badge variant="brand">{svc.skill_name}</Badge>
                          <Badge variant={draft.is_active ? "success" : "neutral"}>
                            {draft.is_active ? "Active" : "Inactive"}
                          </Badge>
                        </div>
                        <span className="text-label-sm text-secondary">
                          ID: {svc.id.slice(0, 8)}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-5 gap-sm items-end">
                        <div className="md:col-span-2 flex flex-col gap-xs">
                          <label
                            htmlFor={`svc-name-${svc.id}`}
                            className="text-label-sm font-semibold text-primary"
                          >
                            Name
                          </label>
                          <input
                            id={`svc-name-${svc.id}`}
                            type="text"
                            value={draft.name}
                            onChange={(e) =>
                              setServiceDrafts((prev) => ({
                                ...prev,
                                [svc.id]: { ...draft, name: e.target.value },
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                          />
                        </div>
                        <div className="flex flex-col gap-xs">
                          <label
                            htmlFor={`svc-level-${svc.id}`}
                            className="text-label-sm font-semibold text-primary"
                          >
                            Level
                          </label>
                          <select
                            id={`svc-level-${svc.id}`}
                            value={draft.required_level}
                            onChange={(e) =>
                              setServiceDrafts((prev) => ({
                                ...prev,
                                [svc.id]: {
                                  ...draft,
                                  required_level: e.target.value as SkillLevel,
                                },
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                          >
                            <option value="standard">standard</option>
                            <option value="heavy">heavy</option>
                          </select>
                        </div>
                        <div className="flex flex-col gap-xs">
                          <label
                            htmlFor={`svc-visit-${svc.id}`}
                            className="text-label-sm font-semibold text-primary"
                          >
                            Visit Fee (₹)
                          </label>
                          <input
                            id={`svc-visit-${svc.id}`}
                            type="number"
                            min={1}
                            step="0.01"
                            value={draft.visit_fee}
                            onChange={(e) =>
                              setServiceDrafts((prev) => ({
                                ...prev,
                                [svc.id]: { ...draft, visit_fee: e.target.value },
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                          />
                        </div>
                        <div className="flex flex-col gap-xs">
                          <label
                            htmlFor={`svc-base-${svc.id}`}
                            className="text-label-sm font-semibold text-primary"
                          >
                            Base Rate (₹)
                          </label>
                          <input
                            id={`svc-base-${svc.id}`}
                            type="number"
                            min={1}
                            step="0.01"
                            value={draft.base_rate}
                            onChange={(e) =>
                              setServiceDrafts((prev) => ({
                                ...prev,
                                [svc.id]: { ...draft, base_rate: e.target.value },
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-sm pt-xs">
                        <label className="inline-flex items-center gap-sm min-h-tap-min cursor-pointer">
                          <input
                            type="checkbox"
                            checked={draft.is_active}
                            onChange={(e) =>
                              setServiceDrafts((prev) => ({
                                ...prev,
                                [svc.id]: { ...draft, is_active: e.target.checked },
                              }))
                            }
                            className="w-lg h-lg"
                          />
                          <span className="text-body-sm font-semibold text-primary">
                            Active in customer booking catalog
                          </span>
                        </label>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleSaveService(svc.id)}
                          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container w-full sm:w-auto"
                        >
                          {busyKey === `svc-${svc.id}` ? "Saving..." : "Save Service"}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>
        </div>
      ) : null}

      {/* ==================== TAB 3: WORKERS & KYC ==================== */}
      {activeTab === "workers" ? (
        <Card className="flex flex-col gap-md">
          <SectionHeader
            eyebrow="Verification & Trade Tiers"
            title="Workers, KYC & Skill Levels"
            description="Verify worker KYC (D-11 / O-09) and assign standard or heavy skill levels for dispatch eligibility."
          />

          <div className="grid grid-cols-1 md:grid-cols-2 gap-sm">
            <div className="flex flex-col gap-xs">
              <label htmlFor="admin-worker-search" className="text-label-sm font-semibold text-primary">
                Search Workers
              </label>
              <input
                id="admin-worker-search"
                type="search"
                placeholder="Filter by name or masked phone..."
                value={workerSearch}
                onChange={(e) => setWorkerSearch(e.target.value)}
                className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
              />
            </div>
            <div className="flex flex-col gap-xs">
              <label htmlFor="admin-worker-kyc-filter" className="text-label-sm font-semibold text-primary">
                KYC Status Filter
              </label>
              <select
                id="admin-worker-kyc-filter"
                value={workerKycFilter}
                onChange={(e) =>
                  setWorkerKycFilter(e.target.value as "all" | KycStatus)
                }
                className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
              >
                <option value="all">All statuses</option>
                <option value="pending">Pending review</option>
                <option value="verified">Verified</option>
                <option value="rejected">Rejected</option>
              </select>
            </div>
          </div>

          {filteredWorkers.length === 0 ? (
            <p className="text-body-md text-secondary">No workers match this filter.</p>
          ) : (
            <div className="flex flex-col gap-md">
              {filteredWorkers.map((w) => {
                const aadhaarVal =
                  aadhaarByWorker[w.user_id] ?? w.aadhaar_last4 ?? "";
                const pickedSkill =
                  skillPickByWorker[w.user_id] ?? overview.skills[0]?.id ?? "";
                const pickedLevel = levelPickByWorker[w.user_id] ?? "standard";

                return (
                  <div
                    key={w.user_id}
                    className="rounded-md bg-subtle border border-border p-md flex flex-col gap-md"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-sm">
                      <div className="flex flex-col gap-xs">
                        <h3 className="text-h3 font-semibold text-primary">
                          {w.full_name}
                        </h3>
                        <p className="text-body-sm text-secondary">
                          {w.masked_phone} · Rating {w.avg_rating.toFixed(2)} ({w.rating_count} reviews)
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-xs">
                        <Badge variant={kycBadgeVariant(w.kyc_status)}>
                          KYC: {w.kyc_status}
                        </Badge>
                        <Badge variant={w.is_available ? "brand" : "neutral"}>
                          {w.is_available ? "Online" : "Offline"}
                        </Badge>
                      </div>
                    </div>

                    {/* KYC Controls */}
                    <div className="flex flex-col md:flex-row md:items-end gap-sm pt-xs border-t border-border">
                      <div className="flex flex-col gap-xs">
                        <label
                          htmlFor={`aadhaar-${w.user_id}`}
                          className="text-label-sm font-semibold text-primary"
                        >
                          Aadhaar Last 4
                        </label>
                        <input
                          id={`aadhaar-${w.user_id}`}
                          type="text"
                          inputMode="numeric"
                          maxLength={4}
                          placeholder="e.g. 4321"
                          value={aadhaarVal}
                          onChange={(e) =>
                            setAadhaarByWorker((prev) => ({
                              ...prev,
                              [w.user_id]: e.target.value,
                            }))
                          }
                          className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                        />
                      </div>
                      <div className="flex flex-wrap gap-sm">
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleWorkerKyc(w, "verified")}
                          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-success text-on-success text-label-lg font-semibold hover:bg-tertiary transition-colors"
                        >
                          Verify KYC
                        </button>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleWorkerKyc(w, "rejected")}
                          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold"
                        >
                          Reject
                        </button>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleWorkerKyc(w, "pending")}
                          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-neutral"
                        >
                          Set Pending
                        </button>
                      </div>
                    </div>

                    {/* Worker Skills */}
                    <div className="flex flex-col gap-sm pt-xs border-t border-border">
                      <div className="flex flex-wrap items-center gap-xs">
                        <span className="text-label-sm font-semibold text-secondary">
                          Assigned Skills:
                        </span>
                        {w.skills.length === 0 ? (
                          <span className="text-body-sm text-secondary">None assigned</span>
                        ) : (
                          w.skills.map((ws) => (
                            <span
                              key={ws.skill_id}
                              className="inline-flex items-center gap-xs rounded-full bg-surface border border-border px-sm py-xs text-label-sm font-semibold text-primary"
                            >
                              <span>
                                {ws.skill_name} ({ws.skill_level})
                              </span>
                              <button
                                type="button"
                                aria-label={`Remove ${ws.skill_name} from ${w.full_name}`}
                                disabled={busyKey !== null}
                                onClick={() =>
                                  void handleRemoveWorkerSkill(w.user_id, ws.skill_id)
                                }
                                className="inline-flex items-center justify-center min-h-tap-min min-w-tap-min px-xs text-danger font-bold"
                              >
                                ×
                              </button>
                            </span>
                          ))
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-sm items-end">
                        <div className="flex flex-col gap-xs">
                          <label
                            htmlFor={`wskill-sel-${w.user_id}`}
                            className="text-label-sm font-semibold text-primary"
                          >
                            Skill
                          </label>
                          <select
                            id={`wskill-sel-${w.user_id}`}
                            value={pickedSkill}
                            onChange={(e) =>
                              setSkillPickByWorker((prev) => ({
                                ...prev,
                                [w.user_id]: e.target.value,
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                          >
                            {overview.skills.map((sk) => (
                              <option key={sk.id} value={sk.id}>
                                {sk.name}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="flex flex-col gap-xs">
                          <label
                            htmlFor={`wlevel-sel-${w.user_id}`}
                            className="text-label-sm font-semibold text-primary"
                          >
                            Skill Level
                          </label>
                          <select
                            id={`wlevel-sel-${w.user_id}`}
                            value={pickedLevel}
                            onChange={(e) =>
                              setLevelPickByWorker((prev) => ({
                                ...prev,
                                [w.user_id]: e.target.value as SkillLevel,
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                          >
                            <option value="standard">standard</option>
                            <option value="heavy">heavy</option>
                          </select>
                        </div>
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleAssignWorkerSkill(w.user_id)}
                          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container"
                        >
                          Assign / Update Skill
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      ) : null}

      {/* ==================== TAB 4: USERS & ROLES ==================== */}
      {activeTab === "users" ? (
        <Card className="flex flex-col gap-md">
          <SectionHeader
            eyebrow="Access Control"
            title="Users & Role Assignments"
            description="Promote users to society_admin or super_admin, or switch accounts between customer and worker."
          />

          <div className="grid grid-cols-1 md:grid-cols-2 gap-sm">
            <div className="flex flex-col gap-xs">
              <label htmlFor="admin-user-search" className="text-label-sm font-semibold text-primary">
                Search Users
              </label>
              <input
                id="admin-user-search"
                type="search"
                placeholder="Search by full name or masked phone..."
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
              />
            </div>
            <div className="flex flex-col gap-xs">
              <label htmlFor="admin-user-role-filter" className="text-label-sm font-semibold text-primary">
                Role Filter
              </label>
              <select
                id="admin-user-role-filter"
                value={userRoleFilter}
                onChange={(e) =>
                  setUserRoleFilter(e.target.value as "all" | AppRole)
                }
                className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
              >
                <option value="all">All roles</option>
                <option value="customer">customer</option>
                <option value="worker">worker</option>
                <option value="society_admin">society_admin</option>
                <option value="super_admin">super_admin</option>
              </select>
            </div>
          </div>

          {filteredUsers.length === 0 ? (
            <p className="text-body-md text-secondary">No users found.</p>
          ) : (
            <div className="flex flex-col gap-sm">
              {filteredUsers.map((u) => {
                const draftRole = roleDraftByUser[u.id] ?? u.role;
                const isSelf = u.id === currentAdminId;
                return (
                  <div
                    key={u.id}
                    className="rounded-md bg-subtle border border-border p-md flex flex-col md:flex-row md:items-center justify-between gap-md"
                  >
                    <div className="flex flex-col gap-xs min-w-0">
                      <div className="flex flex-wrap items-center gap-xs">
                        <span className="text-h3 font-semibold text-primary">
                          {u.full_name}
                        </span>
                        <Badge variant={roleBadgeVariant(u.role)}>{u.role}</Badge>
                        {isSelf ? <Badge variant="warning">You</Badge> : null}
                      </div>
                      <p className="text-body-sm text-secondary">
                        {u.masked_phone} · {u.onboarded_at ? "Onboarded" : "Pending onboarding"}
                      </p>
                    </div>

                    <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-sm shrink-0">
                      <label htmlFor={`role-select-${u.id}`} className="sr-only">
                        Role for {u.full_name}
                      </label>
                      <select
                        id={`role-select-${u.id}`}
                        value={draftRole}
                        disabled={isSelf}
                        onChange={(e) =>
                          setRoleDraftByUser((prev) => ({
                            ...prev,
                            [u.id]: e.target.value as AppRole,
                          }))
                        }
                        className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                      >
                        <option value="customer">customer</option>
                        <option value="worker">worker</option>
                        <option value="society_admin">society_admin</option>
                        <option value="super_admin">super_admin</option>
                      </select>
                      <button
                        type="button"
                        disabled={busyKey !== null || isSelf || draftRole === u.role}
                        onClick={() => void handleUpdateUserRole(u.id)}
                        className={`inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md text-label-lg font-semibold transition-colors ${
                          isSelf || draftRole === u.role
                            ? "bg-disabled text-on-disabled cursor-not-allowed"
                            : "bg-primary text-on-primary hover:bg-tertiary-container"
                        }`}
                      >
                        {busyKey === `role-${u.id}` ? "Saving..." : "Apply Role"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      ) : null}

      {/* ==================== TAB 5: SOCIETIES & FLATS ==================== */}
      {activeTab === "societies" ? (
        <div className="flex flex-col gap-lg">
          <Card className="flex flex-col gap-md">
            <SectionHeader
              eyebrow="RWA Onboarding"
              title="Create Apartment Society"
              description="Register a society, assign its society_admin owner, and set its commission rate in basis points."
            />
            <form onSubmit={(e) => void handleCreateSociety(e)} className="flex flex-col gap-sm">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-sm">
                <div className="flex flex-col gap-xs">
                  <label htmlFor="new-soc-name" className="text-label-sm font-semibold text-primary">
                    Society Name
                  </label>
                  <input
                    id="new-soc-name"
                    type="text"
                    required
                    placeholder="e.g. Emerald Greens RWA"
                    value={newSocName}
                    onChange={(e) => setNewSocName(e.target.value)}
                    className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                  />
                </div>
                <div className="flex flex-col gap-xs">
                  <label htmlFor="new-soc-addr" className="text-label-sm font-semibold text-primary">
                    Address
                  </label>
                  <input
                    id="new-soc-addr"
                    type="text"
                    required
                    placeholder="Vaishali Nagar, Jaipur"
                    value={newSocAddress}
                    onChange={(e) => setNewSocAddress(e.target.value)}
                    className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-sm">
                <div className="flex flex-col gap-xs">
                  <label htmlFor="new-soc-lat" className="text-label-sm font-semibold text-primary">
                    Latitude
                  </label>
                  <input
                    id="new-soc-lat"
                    type="number"
                    step="0.0001"
                    value={newSocLat}
                    onChange={(e) => setNewSocLat(e.target.value)}
                    className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                  />
                </div>
                <div className="flex flex-col gap-xs">
                  <label htmlFor="new-soc-lng" className="text-label-sm font-semibold text-primary">
                    Longitude
                  </label>
                  <input
                    id="new-soc-lng"
                    type="number"
                    step="0.0001"
                    value={newSocLng}
                    onChange={(e) => setNewSocLng(e.target.value)}
                    className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                  />
                </div>
                <div className="flex flex-col gap-xs">
                  <label htmlFor="new-soc-admin" className="text-label-sm font-semibold text-primary">
                    Society Admin User
                  </label>
                  <select
                    id="new-soc-admin"
                    value={newSocAdminId}
                    onChange={(e) => setNewSocAdminId(e.target.value)}
                    className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                  >
                    {overview.users.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.full_name} ({u.role})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-col gap-xs">
                  <label htmlFor="new-soc-bps" className="text-label-sm font-semibold text-primary">
                    Commission (bps)
                  </label>
                  <input
                    id="new-soc-bps"
                    type="number"
                    min={0}
                    max={overview.settings.platform_fee_bps}
                    value={newSocCommissionBps}
                    onChange={(e) => setNewSocCommissionBps(e.target.value)}
                    className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                  />
                </div>
              </div>
              <div>
                <button
                  type="submit"
                  disabled={busyKey !== null}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container w-full sm:w-auto"
                >
                  {busyKey === "create-society" ? "Creating..." : "Create Society"}
                </button>
              </div>
            </form>
          </Card>

          <Card className="flex flex-col gap-md">
            <SectionHeader
              eyebrow="Registered Societies"
              title="Manage Societies, Commissions & Flats"
              description="Update society commission basis points, reassign society admins, or add flats."
            />

            {overview.societies.length === 0 ? (
              <p className="text-body-md text-secondary">No societies registered yet.</p>
            ) : (
              <div className="flex flex-col gap-md">
                {overview.societies.map((soc) => {
                  const draft = societyDrafts[soc.id] ?? {
                    name: soc.name,
                    address: soc.address,
                    admin_user_id: soc.admin_user_id,
                    commission_bps: String(soc.commission_bps),
                  };

                  return (
                    <div
                      key={soc.id}
                      className="rounded-md bg-subtle border border-border p-md flex flex-col gap-md"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-sm">
                        <h3 className="text-h3 font-semibold text-primary">
                          {soc.name}
                        </h3>
                        <Badge variant="brand">{soc.flats_count} flats</Badge>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-4 gap-sm">
                        <div className="flex flex-col gap-xs">
                          <label
                            htmlFor={`soc-name-${soc.id}`}
                            className="text-label-sm font-semibold text-primary"
                          >
                            Name
                          </label>
                          <input
                            id={`soc-name-${soc.id}`}
                            type="text"
                            value={draft.name}
                            onChange={(e) =>
                              setSocietyDrafts((prev) => ({
                                ...prev,
                                [soc.id]: { ...draft, name: e.target.value },
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                          />
                        </div>
                        <div className="flex flex-col gap-xs">
                          <label
                            htmlFor={`soc-addr-${soc.id}`}
                            className="text-label-sm font-semibold text-primary"
                          >
                            Address
                          </label>
                          <input
                            id={`soc-addr-${soc.id}`}
                            type="text"
                            value={draft.address}
                            onChange={(e) =>
                              setSocietyDrafts((prev) => ({
                                ...prev,
                                [soc.id]: { ...draft, address: e.target.value },
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                          />
                        </div>
                        <div className="flex flex-col gap-xs">
                          <label
                            htmlFor={`soc-admin-${soc.id}`}
                            className="text-label-sm font-semibold text-primary"
                          >
                            Assigned Admin
                          </label>
                          <select
                            id={`soc-admin-${soc.id}`}
                            value={draft.admin_user_id}
                            onChange={(e) =>
                              setSocietyDrafts((prev) => ({
                                ...prev,
                                [soc.id]: {
                                  ...draft,
                                  admin_user_id: e.target.value,
                                },
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                          >
                            {overview.users.map((u) => (
                              <option key={u.id} value={u.id}>
                                {u.full_name} ({u.role})
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="flex flex-col gap-xs">
                          <label
                            htmlFor={`soc-bps-${soc.id}`}
                            className="text-label-sm font-semibold text-primary"
                          >
                            Commission (bps)
                          </label>
                          <input
                            id={`soc-bps-${soc.id}`}
                            type="number"
                            min={0}
                            max={overview.settings.platform_fee_bps}
                            value={draft.commission_bps}
                            onChange={(e) =>
                              setSocietyDrafts((prev) => ({
                                ...prev,
                                [soc.id]: {
                                  ...draft,
                                  commission_bps: e.target.value,
                                },
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary tabular-nums"
                          />
                        </div>
                      </div>

                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() => void handleSaveSociety(soc.id)}
                          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container w-full sm:w-auto"
                        >
                          {busyKey === `soc-${soc.id}` ? "Saving..." : "Save Society"}
                        </button>
                      </div>

                      {/* Flats List & Add Flat */}
                      <div className="pt-sm border-t border-border flex flex-col gap-sm">
                        <div className="flex flex-wrap gap-xs">
                          {soc.flats.map((fl) => (
                            <Badge key={fl.id} variant="neutral">
                              {fl.block}-{fl.flat_number}
                            </Badge>
                          ))}
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-sm items-end">
                          <div className="flex flex-col gap-xs">
                            <label
                              htmlFor={`flat-block-${soc.id}`}
                              className="text-label-sm font-semibold text-secondary"
                            >
                              Block
                            </label>
                            <input
                              id={`flat-block-${soc.id}`}
                              type="text"
                              placeholder="A"
                              value={newFlatBlockBySoc[soc.id] ?? ""}
                              onChange={(e) =>
                                setNewFlatBlockBySoc((prev) => ({
                                  ...prev,
                                  [soc.id]: e.target.value,
                                }))
                              }
                              className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                            />
                          </div>
                          <div className="flex flex-col gap-xs">
                            <label
                              htmlFor={`flat-num-${soc.id}`}
                              className="text-label-sm font-semibold text-secondary"
                            >
                              Flat Number
                            </label>
                            <input
                              id={`flat-num-${soc.id}`}
                              type="text"
                              placeholder="402"
                              value={newFlatNumberBySoc[soc.id] ?? ""}
                              onChange={(e) =>
                                setNewFlatNumberBySoc((prev) => ({
                                  ...prev,
                                  [soc.id]: e.target.value,
                                }))
                              }
                              className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                            />
                          </div>
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => void handleAddFlat(soc.id)}
                            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-neutral"
                          >
                            Add Flat
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>
        </div>
      ) : null}

      {/* ==================== TAB 6: OPERATIONS & LEDGER ==================== */}
      {activeTab === "ledger" ? (
        <div className="flex flex-col gap-lg">
          <Card variant="obsidian" className="flex flex-col sm:flex-row sm:items-center justify-between gap-md">
            <div className="flex flex-col gap-xs">
              <h2 className="text-h2 font-semibold text-on-primary">
                Ops Queues: {summary.open_claims_count} Claims · {summary.open_disputes_count} Disputes · {summary.open_incidents_count} Incidents
              </h2>
              <p className="text-body-sm text-on-primary">
                Review photo evidence, assign rework workers, resolve disputes, and link WhatsApp OTP in the Ops Console.
              </p>
            </div>
            <Link
              href="/ops"
              className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary text-label-lg font-semibold hover:bg-neutral shrink-0 w-full sm:w-auto"
            >
              Go to /ops
            </Link>
          </Card>

          {/* Recent Jobs */}
          <Card className="flex flex-col gap-md">
            <SectionHeader
              eyebrow="Dispatch"
              title="Recent Jobs"
              description="Latest 50 jobs across on-demand and society drives."
            />
            {overview.jobs.length === 0 ? (
              <p className="text-body-md text-secondary">No jobs created yet.</p>
            ) : (
              <div className="flex flex-col gap-sm">
                {overview.jobs.map((j) => (
                  <div
                    key={j.id}
                    className="rounded-md bg-subtle border border-border p-md flex flex-col md:flex-row md:items-center justify-between gap-sm"
                  >
                    <div className="flex flex-col gap-xs">
                      <div className="flex flex-wrap items-center gap-xs">
                        <span className="text-h3 font-semibold text-primary">
                          {j.service_name}
                        </span>
                        <Badge variant="neutral">{j.box_code}</Badge>
                        <Badge variant="brand">{j.status}</Badge>
                      </div>
                      <p className="text-body-sm text-secondary">
                        Customer: {j.customer_name} · Worker: {j.worker_name ?? "Unassigned"}
                      </p>
                    </div>
                    <div className="text-money font-bold text-primary tabular-nums">
                      {formatRupees(j.final_price ?? j.base_price)}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>

          {/* Recent Payments & Payouts */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-lg">
            <Card className="flex flex-col gap-md">
              <SectionHeader
                eyebrow="Escrow & Revenue"
                title="Recent Payments"
              />
              {overview.payments.length === 0 ? (
                <p className="text-body-md text-secondary">No payments recorded.</p>
              ) : (
                <div className="flex flex-col gap-sm">
                  {overview.payments.map((p) => (
                    <div
                      key={p.id}
                      className="rounded-md bg-subtle border border-border p-sm flex flex-col gap-xs"
                    >
                      <div className="flex items-center justify-between gap-sm">
                        <span className="text-body-md font-semibold text-primary tabular-nums">
                          {formatRupees(p.total_amount)} (Attempt #{p.attempt_number})
                        </span>
                        <Badge variant={p.status === "paid" ? "success" : "warning"}>
                          {p.status}
                        </Badge>
                      </div>
                      <p className="text-body-sm text-secondary tabular-nums">
                        Worker: {formatRupees(p.worker_initial_payout)} · Hold:{" "}
                        {formatRupees(p.warranty_hold_amount)} · Platform:{" "}
                        {formatRupees(p.platform_gross_fee)} · Net:{" "}
                        {formatRupees(p.platform_net_revenue)}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </Card>

            <Card className="flex flex-col gap-md">
              <SectionHeader
                eyebrow="Disbursements & Refunds"
                title="Recent Payouts & Refunds"
              />
              {overview.payouts.length === 0 && overview.refunds.length === 0 ? (
                <p className="text-body-md text-secondary">
                  No payouts or refunds queued yet.
                </p>
              ) : (
                <div className="flex flex-col gap-sm">
                  {overview.payouts.map((po) => (
                    <div
                      key={po.id}
                      className="rounded-md bg-subtle border border-border p-sm flex flex-col gap-sm"
                    >
                      <div className="flex items-center justify-between gap-sm">
                        <div className="flex flex-col gap-xs min-w-0">
                          <span className="text-body-sm font-semibold text-primary">
                            {po.recipient_name} · {po.payout_type}
                          </span>
                          <span className="text-label-sm text-secondary">
                            {po.status}
                            {po.provider_ref ? ` · Ref: ${po.provider_ref}` : ""}
                          </span>
                        </div>
                        <span className="text-body-md font-bold text-primary tabular-nums shrink-0">
                          {formatRupees(po.amount)}
                        </span>
                      </div>

                      {po.status === "queued" || po.status === "failed" ? (
                        <div className="flex flex-col sm:flex-row gap-xs pt-xs border-t border-border">
                          <input
                            type="text"
                            aria-label={`Manual UTR for ${po.recipient_name}`}
                            placeholder="12-digit UTR ref"
                            maxLength={24}
                            value={utrByPayout[po.id] ?? ""}
                            onChange={(e) =>
                              setUtrByPayout((prev) => ({
                                ...prev,
                                [po.id]: e.target.value,
                              }))
                            }
                            className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-sm text-primary tabular-nums flex-1"
                          />
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => void handleMarkPayoutPaid(po)}
                            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-success text-on-success text-label-sm font-semibold hover:bg-tertiary transition-colors shrink-0"
                          >
                            Mark Paid Manually
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                  {overview.refunds.map((rf) => (
                    <div
                      key={rf.id}
                      className="rounded-md bg-danger-container text-on-danger-container border border-danger p-sm flex items-center justify-between gap-sm"
                    >
                      <div className="flex flex-col gap-xs min-w-0">
                        <span className="text-body-sm font-semibold">
                          Refund: {rf.reason}
                        </span>
                        <span className="text-label-sm">{rf.status}</span>
                      </div>
                      <span className="text-body-md font-bold tabular-nums shrink-0">
                        {formatRupees(rf.amount)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>

          <Card className="flex flex-col gap-md">
            <SectionHeader
              eyebrow="Recipient Verification"
              title="Payout Accounts Queue"
              description="Verify worker and society admin UPI VPAs before payouts are settled."
            />
            {overview.payout_accounts.length === 0 ? (
              <p className="text-body-md text-secondary">
                No worker or society admin payout accounts submitted yet.
              </p>
            ) : (
              <div className="flex flex-col gap-sm">
                {overview.payout_accounts.map((acct) => (
                  <div
                    key={acct.id}
                    className="rounded-md bg-subtle border border-border p-md flex flex-col gap-sm"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-sm">
                      <div className="flex flex-col gap-xs min-w-0">
                        <span className="text-h3 font-semibold text-primary">
                          {acct.full_name} ({acct.role})
                        </span>
                        <span className="text-body-sm text-secondary tabular-nums">
                          {acct.account_type.toUpperCase()} ·{" "}
                          {acct.upi_vpa ??
                            (acct.account_last4
                              ? `••••${acct.account_last4}`
                              : "Account")}
                          {acct.account_holder_name
                            ? ` · Holder: ${acct.account_holder_name}`
                            : ""}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-xs">
                        <Badge variant={acct.is_verified ? "success" : "warning"}>
                          {acct.is_verified ? "Verified" : "Pending"}
                        </Badge>
                        {acct.is_default ? (
                          <Badge variant="neutral">Default</Badge>
                        ) : null}
                        {acct.has_fund_account ? (
                          <Badge variant="brand">Fund Account Linked</Badge>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex flex-col md:flex-row md:items-end gap-sm pt-xs border-t border-border">
                      <div className="flex flex-col gap-xs flex-1">
                        <label
                          htmlFor={`fund-ref-${acct.id}`}
                          className="text-label-sm font-semibold text-primary"
                        >
                          RazorpayX Fund Account ID (optional)
                        </label>
                        <input
                          id={`fund-ref-${acct.id}`}
                          type="text"
                          placeholder="fa_..."
                          maxLength={120}
                          value={fundAccountByAcct[acct.id] ?? ""}
                          onChange={(e) =>
                            setFundAccountByAcct((prev) => ({
                              ...prev,
                              [acct.id]: e.target.value,
                            }))
                          }
                          className="min-h-tap-min px-md rounded-md bg-surface border border-border text-body-md text-primary"
                        />
                      </div>
                      <div className="flex flex-wrap gap-sm">
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() =>
                            void handleVerifyPayoutAccount(acct, true)
                          }
                          className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-success text-on-success text-label-lg font-semibold hover:bg-tertiary transition-colors"
                        >
                          Verify Payout Account
                        </button>
                        {acct.is_verified ? (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() =>
                              void handleVerifyPayoutAccount(acct, false)
                            }
                            className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-danger text-on-danger text-label-lg font-semibold"
                          >
                            Revoke Verification
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      ) : null}

      {/* ==================== TAB: UPI & QR PRICING ==================== */}
      {activeTab === "upi" ? (
        <AdminUpiPanel
          key={overview.settings.updated_at}
          settings={overview.settings}
          payments={overview.payments}
          jobs={overview.jobs}
          busyKey={busyKey}
          onBusyChange={setBusyKey}
          onStatusMessage={(err, ok) => {
            setErrorMsg(err);
            setSuccessMsg(ok);
          }}
          onRefreshOverview={refreshOverview}
        />
      ) : null}

      {/* ==================== TAB: WHATSAPP OTP SENDER ==================== */}
      {activeTab === "whatsapp" ? (
        <div className="flex flex-col gap-lg">
          <WhatsAppLinkerPanel />

          <Card className="flex flex-col gap-md">
            <SectionHeader
              eyebrow="OTP Message Copy"
              title="WhatsApp OTP Message Template"
              description="Customize the message sent to users when they sign in. Leave blank to use the default branded template. Supported placeholders: {{app_name}}, {{code}}, {{ttl_minutes}}, {{name}}."
            />
            <form onSubmit={(e) => void handleSaveOtpTemplate(e)} className="flex flex-col gap-sm">
              <div className="flex flex-col gap-xs">
                <label
                  htmlFor="admin-wa-otp-template"
                  className="text-label-sm font-semibold text-primary"
                >
                  Custom OTP Template (optional)
                </label>
                <textarea
                  id="admin-wa-otp-template"
                  rows={3}
                  maxLength={500}
                  placeholder="{{app_name}} Verification Code: {{code}}. Valid for {{ttl_minutes}} minutes."
                  value={settingsDraft.wa_otp_template ?? ""}
                  onChange={(e) =>
                    setSettingsDraft((prev) => ({
                      ...prev,
                      wa_otp_template: e.target.value || null,
                    }))
                  }
                  className="p-md rounded-md bg-surface border border-border text-body-md text-primary"
                />
              </div>
              <div className="rounded-md bg-subtle border border-border p-md flex flex-col gap-xs">
                <span className="text-label-sm font-semibold text-secondary">
                  Live Message Preview
                </span>
                <pre className="text-body-sm text-primary whitespace-pre-wrap font-sans">
                  {(settingsDraft.wa_otp_template?.trim()
                    ? settingsDraft.wa_otp_template
                        .trim()
                        .replace(/\{\{app_name\}\}/g, settingsDraft.app_name || "Giggs")
                        .replace(/\{\{code\}\}/g, "482910")
                        .replace(/\{\{ttl_minutes\}\}/g, "5")
                        .replace(/\{\{name\}\}/g, "Aarav")
                    : `${settingsDraft.app_name || "Giggs"} Verification Code\n\nyour one-time login code is: 482910\nValid for 5 minutes. Do not share this code with anyone.`)}
                </pre>
              </div>
              <div className="flex flex-wrap gap-sm">
                <button
                  type="submit"
                  disabled={busyKey !== null}
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-primary text-on-primary text-label-lg font-semibold hover:bg-tertiary-container w-full sm:w-auto"
                >
                  {busyKey === "otp-template" ? "Saving..." : "Save OTP Template"}
                </button>
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() =>
                    setSettingsDraft((prev) => ({ ...prev, wa_otp_template: null }))
                  }
                  className="inline-flex items-center justify-center min-h-tap-min px-md py-sm rounded-md bg-surface text-primary border border-border text-label-lg font-semibold hover:bg-subtle w-full sm:w-auto"
                >
                  Clear Custom Template
                </button>
              </div>
            </form>
          </Card>
        </div>
      ) : null}
    </div>
  );
}
