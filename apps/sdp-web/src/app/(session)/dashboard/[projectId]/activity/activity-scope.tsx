"use client";

import { ACTIVITY_SCOPES, type ActivityScope } from "@sdp/types/unified-transactions";
import { SegmentedControl } from "@sdp/ui/segmented-control";
import { useTranslations } from "@/i18n/provider";
import { useDashboardSearchParam } from "@/lib/dashboard-url-state";

export function useActivityScope(): ActivityScope {
  const selected = useDashboardSearchParam("scope");
  return ACTIVITY_SCOPES.find((scope) => scope === selected) ?? "organization";
}

export function scopedHref(path: string, scope: ActivityScope) {
  return scope === "organization" ? path : `${path}${path.includes("?") ? "&" : "?"}scope=${scope}`;
}

export function ScopePicker<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: readonly { id: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <SegmentedControl
      className="w-fit max-w-full"
      ariaLabel={label}
      options={options.map((option) => ({ value: option.id, label: option.label }))}
      value={value}
      onChange={(selected) => {
        const option = options.find((item) => item.id === selected);
        if (option) onChange(option.id);
      }}
    />
  );
}

export function ActivityScopePicker({
  value,
  onChange,
}: {
  value: ActivityScope;
  onChange: (scope: ActivityScope) => void;
}) {
  const t = useTranslations();
  return (
    <ScopePicker
      value={value}
      onChange={onChange}
      label={t("DashboardMarkets.customers.ownership")}
      options={ACTIVITY_SCOPES.map((id) => ({ id, label: t(`DashboardMarkets.customers.${id}`) }))}
    />
  );
}
