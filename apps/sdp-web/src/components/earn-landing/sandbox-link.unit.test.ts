import { describe, expect, it } from "vitest";
import {
  hostedSandboxSignUpHref,
  resolveHomepageLinks,
  waitlistHref,
} from "@/components/homepage/homepage-links";
import { earnSandboxLink } from "./sandbox-link";

const LABEL = "Open Earn in the sandbox";

/** The link for a visitor to a deployment, both described the way the site resolves them. */
function linkFor(visit: { signedIn: boolean; openSignup: boolean; hostedSandbox: boolean }) {
  const links = resolveHomepageLinks({
    ...visit,
    createAccountLabel: "Create account",
    joinWaitlistLabel: "Join the waitlist",
    dashboardLabel: "Dashboard",
    trySandboxLabel: "Try the sandbox",
  });
  return earnSandboxLink(links, LABEL);
}

describe("earnSandboxLink", () => {
  it("sends a new visitor to the sign-up form", () => {
    expect(linkFor({ signedIn: false, openSignup: true, hostedSandbox: false })).toEqual({
      kind: "signup",
      href: "/sign-up",
      label: LABEL,
      external: false,
    });
  });

  it("sends a signed-in visitor to the Earn page of the Project the dashboard picks", () => {
    expect(linkFor({ signedIn: true, openSignup: true, hostedSandbox: false })).toEqual({
      kind: "dashboard",
      href: "/dashboard?return_to=%2Fdashboard%2Fmarkets%2Fearn",
      label: LABEL,
      external: false,
    });
  });

  it.each([true, false])(
    "sends everyone to the hosted sandbox where there is one (signed in: %s)",
    (signedIn) => {
      expect(linkFor({ signedIn, openSignup: true, hostedSandbox: true })).toEqual({
        kind: "hostedSandbox",
        href: hostedSandboxSignUpHref(),
        label: LABEL,
        external: true,
      });
    }
  );

  it("does not call the waitlist a sandbox", () => {
    expect(linkFor({ signedIn: false, openSignup: false, hostedSandbox: false })).toEqual({
      kind: "waitlist",
      href: waitlistHref,
      label: "Join the waitlist",
      external: true,
    });
  });
});
