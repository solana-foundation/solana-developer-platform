import type { TestContext } from "node:test";

export function useSetting(t: TestContext, name: string, value: string | undefined): void {
  const deployed = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (deployed === undefined) delete process.env[name];
    else process.env[name] = deployed;
  });
}
