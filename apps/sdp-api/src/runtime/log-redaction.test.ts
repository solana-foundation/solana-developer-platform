import pino from "pino";
import { describe, expect, it } from "vitest";
import { baseLoggerOptions } from "./logger";

/** Captures what the real logger options would actually emit to a sink. */
function captureLogs(write: (logger: pino.Logger) => void): string {
  const lines: string[] = [];
  const logger = pino(
    { ...baseLoggerOptions(), transport: undefined, timestamp: false },
    { write: (line: string) => lines.push(line) }
  );
  write(logger);
  return lines.join("\n");
}

describe("log redaction registry", () => {
  it("never emits a pay-link bearer token in a request path, message or error", () => {
    const token = "synthetic-pay-link-credential";
    const output = captureLogs((logger) => {
      logger.info(
        { event: "sdp_api_request_timing", path: `/pay/${token}/tx` },
        "request completed"
      );
      logger.error({ path: `/pay/${token}`, error: new Error(`Failed /pay/${token}/tx`) });
      logger.info(`GET https://api.example.com/pay/${token}/missing 404`);
    });

    expect(output).not.toContain(token);
    expect(output).toContain("/pay/[REDACTED]/tx");
    expect(output).toContain("/pay/[REDACTED]/missing");
    expect(output).toContain("sdp_api_request_timing");
  });

  it("keeps ordinary operational fields readable", () => {
    const output = captureLogs((logger) => {
      logger.info(
        { operation: { id: "op_2", state: "processing", opType: "transfer" } },
        "advanced"
      );
    });

    expect(output).toContain("op_2");
    expect(output).toContain("processing");
    expect(output).toContain("transfer");
    expect(output).not.toContain("[REDACTED]");
  });
});
