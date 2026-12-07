"use client";

import { type ByokCustodyProvider, CUSTODY_PROVIDER_CATALOG_BY_ID } from "@sdp/types/custody";
import { Button } from "@sdp/ui/button";
import { Callout } from "@sdp/ui/callout";
import { Input } from "@sdp/ui/input";
import { Label } from "@sdp/ui/label";
import { Modal } from "@sdp/ui/modal";
import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { AnchorageCredentialFields } from "@/app/(session)/dashboard/[projectId]/wallets/setup/anchorage-credential-fields";
import { FireblocksCredentialFields } from "@/app/(session)/dashboard/[projectId]/wallets/setup/fireblocks-credential-fields";
import type { MessageKey } from "@/i18n/messages";
import { useTranslations } from "@/i18n/provider";
import { rotateCredentialsAction } from "./connection-actions";
import type { CustodyCredentialLifecycle } from "./connection-detail.data";
import { CredentialImpactList } from "./credential-impact-list";
import { SecretField } from "./secret-field";
import { useCustodyAction } from "./use-custody-action";

/**
 * What a rotation leaves behind at the provider. SDP stops using the old credential but cannot
 * turn it off: it keeps working at the provider until the user deactivates it there. Rotation
 * runs only on BYOK connections, so the table covers every provider a connection can name.
 */
const OLD_CREDENTIAL_NOTICE = {
  fireblocks: "DashboardCustody.rotateOldCredentialFireblocks",
  privy: "DashboardCustody.rotateOldCredentialPrivy",
  anchorage: "DashboardCustody.rotateOldCredentialAnchorage",
} as const satisfies Record<ByokCustodyProvider, MessageKey>;

/**
 * Replaces the credentials behind this provider account.
 *
 * Rotation swaps the key, not the account: the wallets and their funds are
 * untouched, and the whole set of connections listed here cuts over together.
 * That set is shown before the confirm rather than after it, because the user
 * is committing every project in it, not just the one they are looking at.
 */
export function RotateCredentialsModal({
  isOpen,
  onClose,
  lifecycle,
  provider,
  connectionId,
  canRotate,
}: {
  isOpen: boolean;
  onClose: (preserveAttempt: boolean) => void;
  lifecycle: CustodyCredentialLifecycle;
  provider: ByokCustodyProvider;
  connectionId: string;
  canRotate: boolean;
}) {
  const t = useTranslations();
  const { label: providerLabel, consoleUrl } = CUSTODY_PROVIDER_CATALOG_BY_ID[provider];
  const { pending, run } = useCustodyAction();
  // Keep the attempt outside Modal's children, which unmount while it is hidden.
  const [childPending, setChildPending] = useState(false);
  const [fireblocksReady, setFireblocksReady] = useState(false);
  const [csrAttempt, setCsrAttempt] = useState(0);
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [attempt, setAttempt] = useState<FormData | null>(null);

  const connectionCount = lifecycle.impact.connections.length;
  const fieldsDisabled = pending || attempt !== null || !canRotate;
  const inFlight = pending || childPending;
  const handleClose = () => {
    if (!inFlight) onClose(attempt !== null);
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight || (!attempt && (!canRotate || (provider === "fireblocks" && !fireblocksReady))))
      return;
    // Keep fields, key and target together: a refresh may replace the current
    // credential while the original request's response is still unknown.
    const formData = attempt ?? new FormData(event.currentTarget);
    if (!attempt) {
      formData.set("credentialId", lifecycle.providerCredential.id);
      formData.set("connectionId", connectionId);
      formData.set("idempotencyKey", idempotencyKey);
      formData.set("appId", appId);
      formData.set("appSecret", appSecret);
      setAttempt(formData);
    }
    const result = await run(() => rotateCredentialsAction(formData, provider, attempt !== null), {
      successTitle: t("DashboardCustody.rotateSuccessTitle"),
      successDescription: t("DashboardCustody.rotateSuccessDescription", {
        connections: connectionCount,
        projects: lifecycle.impact.projects.length,
        provider: providerLabel,
      }),
      failedTitle: t("DashboardCustody.rotateFailedTitle"),
      unknownTitle: t("DashboardCustody.rotateUnknownTitle"),
    });

    if (result.status === "unknown") return;

    setAttempt(null);
    setAppSecret("");

    // Only a conclusive refusal permits a corrected intent under a fresh key.
    if (result.status === "failed") {
      setIdempotencyKey(crypto.randomUUID());
      setCsrAttempt((value) => value + 1);
    }

    if (result.status === "success") {
      onClose(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={inFlight ? undefined : handleClose}
      closeDisabled={inFlight}
      size="lg"
      ariaLabel={t("DashboardCustody.rotateTitle")}
    >
      <form onSubmit={handleSubmit} className="space-y-5 p-6" data-custody-rotate-form>
        <h2 className="text-lg font-medium text-primary">{t("DashboardCustody.rotateTitle")}</h2>

        <Callout variant="info" data-rotate-old-credential-notice>
          {t(OLD_CREDENTIAL_NOTICE[provider])}{" "}
          <a
            href={consoleUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="font-medium underline underline-offset-4"
          >
            {t("DashboardCustody.rotateOpenProviderConsole", {
              provider: providerLabel,
            })}
          </a>
        </Callout>

        <CredentialImpactList impact={lifecycle.impact} provider={provider} />

        {attempt && !pending ? (
          <Callout variant="warning">{t("DashboardCustody.rotateRetryHint")}</Callout>
        ) : null}

        {provider === "anchorage" ? (
          <AnchorageCredentialFields key={csrAttempt} disabled={fieldsDisabled} />
        ) : provider === "fireblocks" ? (
          <FireblocksCredentialFields
            multiple={false}
            key={csrAttempt}
            onReadyChange={setFireblocksReady}
            onPendingChange={setChildPending}
            primaryVaultId={lifecycle.providerCredential.displayMetadata.primaryVaultId}
            disabled={fieldsDisabled}
          />
        ) : (
          <>
            <div className="space-y-2">
              <Label htmlFor="custody-rotate-app-id">
                {t("DashboardCustody.providerPrivyAppId")}
              </Label>
              <Input
                id="custody-rotate-app-id"
                name="appId"
                required
                disabled={fieldsDisabled}
                value={appId}
                onChange={(event) => setAppId(event.target.value)}
              />
            </div>

            <SecretField
              name="appSecret"
              label={t("DashboardCustody.rotateNewSecretLabel")}
              hint={t("DashboardCustody.providerPrivyAppSecretDescription")}
              value={appSecret}
              onChange={setAppSecret}
              disabled={fieldsDisabled}
            />
          </>
        )}

        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="secondary" onClick={handleClose} disabled={inFlight}>
            {t(attempt ? "DashboardCustody.close" : "DashboardCustody.cancel")}
          </Button>
          <Button
            type="submit"
            disabled={
              inFlight ||
              (!attempt && (!canRotate || (provider === "fireblocks" && !fireblocksReady)))
            }
            loading={pending}
            iconLeft={<RefreshCwIcon aria-hidden className="size-4" />}
          >
            {attempt
              ? t("Shared.SharedComponents.retry")
              : t("DashboardCustody.rotateConfirm", { count: connectionCount })}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
