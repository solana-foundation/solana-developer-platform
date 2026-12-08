import { describe, expect, it } from "vitest";
import { unsyncedRenameMessage } from "@/services/organization-rename-slack";
import { SLACK_COLORS } from "@/services/slack-webhook";

describe("unsynced rename Slack post", () => {
  it("names both organizations and the fix, escaping the customer's name", () => {
    const message = unsyncedRenameMessage({
      organizationId: "org_sdp",
      clerkOrganizationId: "org_clerk",
      name: "Acme <!channel>",
    });
    const [attachment] = message.attachments;
    expect(attachment.color).toBe(SLACK_COLORS.unsynced);
    expect(message.text).toBe("Clerk did not take the rename of Acme &lt;!channel&gt;");
    const body = JSON.stringify(attachment.blocks);
    for (const text of [
      "SDP held *Acme &lt;!channel&gt;* when Clerk last refused it",
      "`org_sdp`",
      "`org_clerk`",
      "look up the organization's current name in SDP",
    ]) {
      expect(body).toContain(text);
    }
    expect(body).not.toContain("<!channel>");
  });

  it("says SDP's name is unknown when no attempt could read it", () => {
    const message = unsyncedRenameMessage({
      organizationId: "org_sdp",
      clerkOrganizationId: "org_clerk",
      name: null,
    });
    expect(message.text).toBe("Clerk did not take an organization rename");
    expect(JSON.stringify(message.attachments[0].blocks)).toContain(
      "SDP's name could not be read when it was sent"
    );
  });
});
