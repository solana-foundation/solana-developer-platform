import { buttonClassName } from "@sdp/ui/button-class";
import Image from "next/image";
import Link from "next/link";
import { getTranslations } from "@/i18n/server";

export default async function NotFound() {
  const t = await getTranslations();

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-gradient-to-b from-surface to-surface-sunken px-6 text-center text-primary">
      <Image src="/landing/solana-logo.svg" alt={t("NotFound.solanaLogo")} width={24} height={22} />

      <p className="mt-10 text-7xl font-medium leading-none tracking-tight">404</p>

      <h1 className="mt-5 text-2xl font-medium tracking-tight">{t("NotFound.title")}</h1>

      <p className="mt-3 max-w-[420px] text-base leading-6 text-secondary">
        {t("NotFound.description")}
      </p>

      <div className="mt-8 flex items-center gap-3">
        <Link className={buttonClassName()} href="/dashboard">
          {t("NotFound.backToDashboard")}
        </Link>
        <Link className={buttonClassName({ variant: "ghost" })} href="/">
          {t("NotFound.goHome")}
        </Link>
      </div>
    </main>
  );
}
