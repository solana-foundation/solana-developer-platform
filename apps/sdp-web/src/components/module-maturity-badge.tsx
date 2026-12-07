"use client";

import { SDP_MODULE_MATURITY, type SdpPreviewableModule } from "@sdp/types/release-channels";
import { Badge } from "@sdp/ui/badge";
import { useTranslations } from "@/i18n/provider";

/**
 * A module's maturity beside its name, read from its release maturity so promoting the module
 * removes it everywhere at once. Only a beta module draws one: a stable module needs no label,
 * and an experimental one runs only where everything is experimental.
 *
 * @param props - The badge's props.
 * @param props.module - The module whose maturity to name.
 * @returns The Beta badge, or null for a module that is not in beta.
 */
export function ModuleMaturityBadge({ module }: { module: SdpPreviewableModule }) {
  const t = useTranslations();
  if (SDP_MODULE_MATURITY[module] !== "beta") return null;
  return <Badge variant="outline">{t("Shared.moduleMaturity.beta")}</Badge>;
}
