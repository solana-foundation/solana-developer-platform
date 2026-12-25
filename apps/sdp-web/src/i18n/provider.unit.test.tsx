// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { getMessages } from "./messages";
import { I18nProvider, SessionI18nProvider, useLocale, useTranslations } from "./provider";
import { publicMessages, sessionMessages } from "./public-messages";

afterEach(cleanup);

function Page() {
  const t = useTranslations();
  return <p>{[useLocale(), t("Homepage.cta.signIn"), t("Home.trySdp")].join(", ")}</p>;
}

describe("SessionI18nProvider", () => {
  it("reads what each of the two layouts sent, in the root layout's locale", () => {
    const messages = getMessages("en");
    render(
      <I18nProvider locale="fr" messages={publicMessages(messages)}>
        <SessionI18nProvider messages={sessionMessages(messages)}>
          <Page />
        </SessionI18nProvider>
      </I18nProvider>
    );
    expect(screen.getByText("fr, Sign in, Try SDP")).toBeTruthy();
  });
});
