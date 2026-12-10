import { vi } from "vitest";
import * as fireblocksCsr from "@/services/custody/fireblocks-csr";

// Captured before any spy replaces the export.
const generateFireblocksCsr = fireblocksCsr.generateFireblocksCsr;
let shared: ReturnType<typeof generateFireblocksCsr> | undefined;

/**
 * Makes every Fireblocks CSR in this test file reuse one real RSA-4096 key pair and CSR,
 * generated on first use. Keygen costs seconds per call; suites that register a CSR per test
 * call this in `beforeEach`. The CSR's subject carries the first registration's id.
 */
export function reuseOneFireblocksCsrKey(): void {
  vi.spyOn(fireblocksCsr, "generateFireblocksCsr").mockImplementation((keyId) => {
    shared ??= generateFireblocksCsr(keyId);
    return shared;
  });
}
