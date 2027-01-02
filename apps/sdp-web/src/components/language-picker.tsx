"use client";

import { cn } from "@sdp/ui/cn";
import { LanguagesIcon } from "lucide-react";
import { useState } from "react";
import { usePublicTranslations } from "@/i18n/provider";
import type { LanguageMenu } from "./language-menu";
import { loadLanguageMenu } from "./load-language-menu";

/** Ahead of the click. If this fails, the click tries again. */
const preloadMenu = () => void loadLanguageMenu().catch(() => undefined);

/**
 * The language button: the landing page's. The dashboard's choice lives in Account → Preferences.
 * Its menu loads as a visitor reaches for the button, which most never do.
 */
export function LanguagePicker() {
  const t = usePublicTranslations();
  const [Menu, setMenu] = useState<typeof LanguageMenu | null>(null);
  const label = t("Shared.dashboardShell.language");

  // Not React.lazy: it keeps a load that failed, and throws it at the whole page.
  const openMenu = () =>
    void loadLanguageMenu().then(
      (menu) => setMenu(() => menu),
      () => undefined
    );

  const button = (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-haspopup="menu"
      className={cn(
        "flex items-center justify-center outline-none transition-colors focus-visible:ring-2",
        "h-9 w-9 justify-center rounded-lg text-secondary hover:bg-fill-subtle hover:text-primary focus-visible:ring-border-strong"
      )}
      onPointerEnter={preloadMenu}
      onFocus={preloadMenu}
      onClick={openMenu}
    >
      <LanguagesIcon className="h-4 w-4 shrink-0" strokeWidth={1.9} />
    </button>
  );

  return Menu ? <Menu trigger={button} /> : button;
}
