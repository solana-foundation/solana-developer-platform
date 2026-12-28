import { describe, expect, it } from "vitest";
import { parseDemoConfig } from "./env";

const REQUIRED = {
  SDP_API_KEY: "test-api-key",
  DEMO_WALLET_PRIVATE_KEY: "test-private-key",
};

describe("demo configuration", () => {
  it("accepts the local defaults and an https origin", () => {
    expect(parseDemoConfig({ ...REQUIRED }).SDP_API_BASE_URL).toBe(
      "http://127.0.0.1:8787"
    );
    expect(
      parseDemoConfig({
        ...REQUIRED,
        SDP_API_BASE_URL: "https://sdp.example.com",
        SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com",
        SOLANA_CLUSTER: "mainnet-beta",
      }).SOLANA_RPC_URL
    ).toBe("https://api.mainnet-beta.solana.com");
  });

  it("accepts http for every loopback spelling", () => {
    for (const hostname of [
      "localhost",
      "127.0.0.1",
      "[::1]",
      "api.localhost",
    ]) {
      expect(
        parseDemoConfig({
          ...REQUIRED,
          SDP_API_BASE_URL: `http://${hostname}:8787`,
        }).SDP_API_BASE_URL
      ).toBe(`http://${hostname}:8787`);
    }
  });

  it("refuses a cleartext remote origin that would carry the API key", () => {
    for (const url of [
      "http://sdp.example.com",
      "http://192.168.1.10:8787",
      "ftp://sdp.example.com",
    ]) {
      expect(() =>
        parseDemoConfig({ ...REQUIRED, SDP_API_BASE_URL: url })
      ).toThrow("SDP_API_BASE_URL must be an https URL");
    }
  });

  it("refuses a cleartext remote RPC beside the signing wallet", () => {
    expect(() =>
      parseDemoConfig({ ...REQUIRED, SOLANA_RPC_URL: "http://rpc.example.com" })
    ).toThrow("SOLANA_RPC_URL must be an https URL");
  });
});
