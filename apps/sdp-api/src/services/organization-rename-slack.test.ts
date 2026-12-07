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
      "SDP saved *Acme &lt;!channel&gt;*",
      "`org_sdp`",
      "`org_clerk`",
      "rename the Clerk organization above to SDP's name in the Clerk dashboard",
    ]) {
      expect(body).toContain(text);
    }
    expect(body).not.toContain("<!channel>");
  });
});
