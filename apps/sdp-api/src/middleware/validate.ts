import type { Context, MiddlewareHandler } from "hono";
import { validator } from "hono/validator";
import { z } from "zod";
import { type AppError, badRequest } from "@/lib/errors";
import type { Env } from "@/types/env";
import type { RouteHandler } from "./authorize";

const VALIDATED_TARGETS = ["json", "query", "param"] as const;
type ValidatedTarget = (typeof VALIDATED_TARGETS)[number];

/** Marks a route-level validator with its target, for route inventory tests. */
const VALIDATION_MARKER = Symbol.for("sdp.validate");

function markValidation<H extends object>(handler: H, target: ValidatedTarget): H {
  return Object.assign(handler, { [VALIDATION_MARKER]: target });
}

/** The target a route step validates, when it is one of these validators. */
export function declaredValidation(handler: RouteHandler): ValidatedTarget | undefined {
  if (!(VALIDATION_MARKER in handler)) return undefined;
  const target = handler[VALIDATION_MARKER];
  return VALIDATED_TARGETS.find((candidate) => candidate === target);
}

type ValidatedSchemas = Partial<Record<ValidatedTarget, z.ZodType>>;

export type ValidatedContext<T extends ValidatedSchemas> = Context<
  { Bindings: Env },
  // biome-ignore lint/suspicious/noExplicitAny: mirrors hono Context's own path default; a narrower type degrades c.req.param() typing.
  any,
  {
    in: { [K in keyof T & string]: z.input<NonNullable<T[K]>> };
    out: { [K in keyof T & string]: z.output<NonNullable<T[K]>> };
  }
>;

export type ValidatedBodyContext<S extends z.ZodType> = ValidatedContext<{ json: S }>;

type ValidationFailure = (error: z.ZodError) => AppError;
type RequestSchema<S extends z.ZodType> = S | ((c: Context<{ Bindings: Env }>) => S);

/**
 * Builds the zod validation function shared by the route-level validators:
 * parse with the schema (async, so refinements may be async — mirroring
 * `@hono/zod-validator`'s `safeParseAsync`), throw the target-appropriate 400
 * on failure, and hand the typed output to `c.req.valid(target)`.
 *
 * Preserve the original message-only contract unless a route provides a
 * formatter for structured field errors.
 */
function zodValidation<S extends z.ZodType>(
  schema: RequestSchema<S>,
  label: string,
  onFailure?: ValidationFailure
) {
  return async (value: unknown, c: Context<{ Bindings: Env }>): Promise<z.output<S>> => {
    const selected = typeof schema === "function" ? schema(c) : schema;
    const parsed = await selected.safeParseAsync(value);
    if (!parsed.success) {
      if (onFailure) throw onFailure(parsed.error);
      throw badRequest(`${label}:\n${z.prettifyError(parsed.error)}`);
    }
    return parsed.data;
  };
}

/**
 * Validates the JSON request body against a zod schema at the route level, so
 * validation runs before downstream middleware (metered quotas, policy gates)
 * and the handler. Handlers read the typed body via `c.req.valid("json")`.
 *
 * Mirrors `@hono/zod-validator`'s json target with one deliberate deviation:
 * the raw body is parsed regardless of the Content-Type header, where the
 * upstream validator's content-type gate leaves the body unread as `{}`. That
 * gate silently no-ops mistyped requests into 200s on all-optional schemas
 * and 400s bodyless requests that do send a JSON header. An empty or
 * whitespace-only body reaches the schema as an empty object; malformed JSON
 * is rejected with a 400. Reading via `c.req.text()` fills hono's body cache,
 * so downstream `c.req.json()` reads stay valid.
 *
 * @param schema - The zod schema, or a request-scoped selector for a deployment-specific contract.
 * @returns Route-level middleware that rejects invalid bodies with a 400.
 */
export function validateBody<S extends z.ZodType<object>>(
  schema: RequestSchema<S>,
  onFailure?: ValidationFailure
  // biome-ignore lint/suspicious/noExplicitAny: mirrors hono's own validator() env default.
): MiddlewareHandler<any, string, { in: { json: z.input<S> }; out: { json: z.output<S> } }> {
  const parse = zodValidation(schema, "Invalid request body", onFailure);
  return markValidation(async (c, next) => {
    const raw = await c.req.text();
    let value: unknown = {};
    if (raw.trim().length > 0) {
      try {
        value = JSON.parse(raw);
      } catch {
        throw badRequest("Malformed JSON in request body");
      }
    }
    c.req.addValidatedData("json", await parse(value, c));
    await next();
  }, "json");
}

/**
 * Validates the query string against a zod schema at the route level.
 * Handlers read the typed query via `c.req.valid("query")`.
 *
 * @param schema - The zod schema, or a selector for the authenticated caller.
 * @returns Route-level middleware that rejects invalid queries with a 400.
 */
export function validateQuery<S extends z.ZodType>(
  schema: RequestSchema<S>,
  onFailure?: ValidationFailure
) {
  return markValidation(
    validator("query", zodValidation(schema, "Invalid query parameters", onFailure)),
    "query"
  );
}

/**
 * Validates path parameters against a zod schema at the route level.
 * Handlers read the typed params via `c.req.valid("param")`.
 *
 * @param schema - The zod schema the path parameters must satisfy.
 * @returns Route-level middleware that rejects invalid params with a 400.
 */
export function validateParams<S extends z.ZodType>(schema: S, onFailure?: ValidationFailure) {
  return markValidation(
    validator("param", zodValidation(schema, "Invalid path parameters", onFailure)),
    "param"
  );
}
