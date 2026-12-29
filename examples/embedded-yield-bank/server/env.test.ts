import { describe, expect, it } from "vitest";
import { configSchema, isSecureSdpApiOrigin } from "./env";

/** Any 64 bytes decode; the schema never reads the key material. */
const DEMO_WALLET_PRIVATE_KEY = `[${Array.from({ length: 64 }, (_, byte) => byte).join(",")}]`;
const requiredEnv = {
  SDP_API_KEY: "sk_test_replace_me",
  DEMO_WALLET_PRIVATE_KEY,
};

describe("isSecureSdpApiOrigin", () => {
  it("accepts https origins of any host", () => {
    expect(isSecureSdpApiOrigin("https://api.sdp.example")).toBe(true);
    expect(isSecureSdpApiOrigin("https://127.0.0.1:8787")).toBe(true);
  });

  it("accepts plain http only on the loopback host", () => {
    expect(isSecureSdpApiOrigin("http://127.0.0.1:8787")).toBe(true);
    expect(isSecureSdpApiOrigin("http://localhost:8787")).toBe(true);
    expect(isSecureSdpApiOrigin("http://[::1]:8787")).toBe(true);
  });

  it("refuses plain http and non-https schemes elsewhere", () => {
    expect(isSecureSdpApiOrigin("http://api.sdp.example")).toBe(false);
    expect(isSecureSdpApiOrigin("http://172.17.0.2:8787")).toBe(false);
    expect(isSecureSdpApiOrigin("http://host.docker.internal:8787")).toBe(
      false
    );
    expect(isSecureSdpApiOrigin("ftp://api.sdp.example")).toBe(false);
  });
});

describe("demo configuration", () => {
  it("defaults the SDP origin to the local stack", () => {
    const parsed = configSchema.parse(requiredEnv);
    expect(parsed.SDP_API_BASE_URL).toBe("http://127.0.0.1:8787");
  });

  it("accepts https remote origins and loopback http", () => {
    for (const SDP_API_BASE_URL of [
      "https://api.sdp.example",
      "http://127.0.0.1:8787",
      "http://localhost:8787",
    ]) {
      expect(
        configSchema.safeParse({ ...requiredEnv, SDP_API_BASE_URL }).success,
        SDP_API_BASE_URL
      ).toBe(true);
    }
  });

  it("refuses a plain-http remote origin that would carry the API key in the clear", () => {
    for (const SDP_API_BASE_URL of [
      "http://api.sdp.example",
      "http://172.17.0.2:8787",
      "ftp://api.sdp.example",
    ]) {
      expect(
        configSchema.safeParse({ ...requiredEnv, SDP_API_BASE_URL }).success,
        SDP_API_BASE_URL
      ).toBe(false);
    }
  });
});
