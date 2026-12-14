import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { forwardedRequest } from "@/test/rewrite";
import { rewriteOffOrigin } from "./off-origin";

const INBOUND = {
  accept: "text/html",
  cookie: "__session=synthetic.session.jwt",
  authorization: "Bearer synthetic",
  "x-api-key": "synthetic",
  "x-clerk-auth-token": "synthetic",
  "user-agent": "test-agent",
};

function request() {
  return new NextRequest("https://dashboard.example.com/somewhere", { headers: INBOUND });
}

describe("rewriteOffOrigin", () => {
  it("forwards only the named headers and the fixed ones", () => {
    const forwarded = forwardedRequest(
      rewriteOffOrigin(request(), new URL("https://other.example.com/x"), ["accept", "range"], {
        "content-type": "text/plain",
      })
    );

    expect(forwarded.url).toBe("https://other.example.com/x");
    expect(forwarded.headers).toEqual({ accept: "text/html", "content-type": "text/plain" });
  });

  it("forwards no inbound header when none is named", () => {
    const forwarded = forwardedRequest(
      rewriteOffOrigin(request(), new URL("https://other.example.com/x"), [])
    );

    expect(forwarded.headers).toEqual({ accept: "*/*" });
  });

  it("still replaces the headers when the request has none of the named ones", () => {
    const bare = new NextRequest("https://dashboard.example.com/somewhere", {
      headers: { cookie: "__session=synthetic.session.jwt", authorization: "Bearer synthetic" },
    });
    const forwarded = forwardedRequest(
      rewriteOffOrigin(bare, new URL("https://other.example.com/x"), ["accept", "range"])
    );

    expect(forwarded.headers).toEqual({ accept: "*/*" });
  });

  it("refuses to forward a credential", () => {
    for (const name of [
      "cookie",
      "authorization",
      "proxy-authorization",
      "x-api-key",
      "Cookie",
      "AUTHORIZATION",
      "X-Clerk-Auth-Token",
    ]) {
      expect(() =>
        rewriteOffOrigin(request(), new URL("https://other.example.com/x"), [name])
      ).toThrow(name);
    }
    expect(() =>
      rewriteOffOrigin(request(), new URL("https://other.example.com/x"), ["x-clerk-auth-token"])
    ).toThrow();
    expect(() =>
      rewriteOffOrigin(request(), new URL("https://other.example.com/x"), [], {
        Cookie: "a=b",
      })
    ).toThrow();
  });

  it("is only for other origins", () => {
    expect(() =>
      rewriteOffOrigin(request(), new URL("https://dashboard.example.com/elsewhere"), [])
    ).toThrow();
  });
});
