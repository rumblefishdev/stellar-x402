import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import {
  extractDiscoveryInfo,
  validateDiscoveryExtensionSpec,
  type DiscoveredResource,
} from "@x402/extensions/bazaar";
import { LIMITS, type BazaarRejectReason } from "./limits.js";
import { limitSchema } from "./schema.js";
import {
  canonicalizeUrl,
  isPublicResourceUrl,
  matchRouteTemplate,
  sanitizeIconUrl,
} from "./url.js";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * Upstream's extraction without its URL fields: upstream builds `resourceUrl` as
 * `origin + routeTemplate` even for a template we discard, so neither is passed on.
 */
export type Discovered = DistributiveOmit<DiscoveredResource, "resourceUrl" | "routeTemplate">;

export type ValidationResult =
  | {
      ok: true;
      discovered: Discovered;
      /** `canonicalizeUrl(payload.resource.url)`: the concrete URL that was paid for. */
      resourceUrl: string;
      /** Set only when the seller's template passed our grammar and matched the path. */
      routeTemplate?: string;
      /** A template was sent and discarded (counted in metrics). */
      routeTemplateIgnored: boolean;
    }
  /**
   * `detail` is for logs only and never goes into the header. `bytes`: the size of a field over a
   * byte limit, for the attempt's record.
   */
  | { ok: false; reason: BazaarRejectReason; detail?: string; bytes?: number };

export interface ValidateOptions {
  /**
   * Development only: also list loopback, private, special-use and IP hosts and `mcp:` URLs, for a
   * facilitator run locally and the e2e gate (0054). The facilitator's config allows it on testnet
   * only.
   */
  listLocal?: boolean;
}

/** The `EXTENSION-RESPONSES` value of a settle response (AD-8). */
export type ExtensionResponses = {
  bazaar: { status: "processing" } | { status: "rejected"; rejectedReason: BazaarRejectReason };
};

const CONTROL_CHARS = /\p{Cc}/u;
const TOKEN = "[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}";
const MIME_TYPE = new RegExp(
  `^${TOKEN}/${TOKEN}(\\s*;\\s*[A-Za-z0-9!#$&^_.+-]+=("[^"]*"|[A-Za-z0-9!#$&^_.+-]+))*$`,
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function reject(reason: BazaarRejectReason, detail?: string, bytes?: number): ValidationResult {
  return { ok: false, reason, detail, ...(bytes === undefined ? {} : { bytes }) };
}

/** The size of `value` as JSON, in bytes; `undefined` when it can't be serialized (too deep). */
export function serializedBytes(value: unknown): number | undefined {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return undefined;
  }
}

/** Our rules on top of `validateDiscoveryExtensionSpec`; returns a detail when the shape fails. */
function checkShape(
  input: Record<string, unknown>,
  resource: Record<string, unknown>,
): string | undefined {
  if (input.type === "http" && typeof input.method !== "string") {
    return "info.input.method is required for http";
  }
  if (input.type === "mcp") {
    const toolName = input.toolName as string;
    if (toolName.length > LIMITS.toolNameChars) return "toolName is too long";
    if (CONTROL_CHARS.test(toolName) || toolName.trim() !== toolName) {
      return "toolName has control characters or surrounding whitespace";
    }
  }
  const { description, mimeType } = resource;
  if (
    description !== undefined &&
    (typeof description !== "string" || CONTROL_CHARS.test(description.replace(/[\t\n\r]/g, "")))
  ) {
    return "resource.description must be a string without control characters";
  }
  // "" is upstream's "none" (dropped from the entry in `run`), not a media type to check.
  if (
    mimeType !== undefined &&
    mimeType !== "" &&
    (typeof mimeType !== "string" ||
      mimeType.length > LIMITS.mimeTypeChars ||
      CONTROL_CHARS.test(mimeType) ||
      !MIME_TYPE.test(mimeType))
  ) {
    return "resource.mimeType is not a valid media type";
  }
  return undefined;
}

function run(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  options: ValidateOptions,
): ValidationResult | undefined {
  // 1. Presence, read from the raw payload: upstream's `null` mixes several cases.
  const extensions: unknown = payload.extensions;
  if (!isRecord(extensions) || !Object.hasOwn(extensions, "bazaar")) return undefined;
  const raw = extensions.bazaar;
  if (!isRecord(raw)) return reject("invalid_extension", "extensions.bazaar is not an object");

  // 2. Version: the catalog takes x402 v2 only.
  if (payload.x402Version !== 2) return reject("unsupported_version");

  // 3. Size, before any walk. A block too deep to serialize is too large as well.
  const bytes = serializedBytes(raw);
  if (bytes === undefined || bytes > LIMITS.extensionBytes)
    return reject("too_large", "extension", bytes);

  // 4. Shape: upstream's trusted-shape check, then ours.
  const spec = validateDiscoveryExtensionSpec(raw);
  if (!spec.valid) return reject("invalid_info", spec.errors?.join("; "));
  const input = (raw.info as Record<string, unknown>).input as Record<string, unknown>;
  const resource: Record<string, unknown> = isRecord(payload.resource) ? payload.resource : {};
  const shapeError = checkShape(input, resource);
  if (shapeError) return reject("invalid_info", shapeError);

  // 5. Resource URL. This is also what keeps upstream's unguarded `new URL()` from throwing.
  const resourceUrl =
    typeof resource.url === "string"
      ? canonicalizeUrl(resource.url, input.type === "mcp" ? "mcp" : "http")
      : undefined;
  if (!resourceUrl) return reject("invalid_resource_url");
  // The catalog lists public names only, on every network (0054): no buyer reaches a local,
  // private or IP host or an `mcp:` tool name. The URL itself is fine and the payment settles,
  // so this has its own reason rather than `invalid_resource_url`.
  if (!options.listLocal && !isPublicResourceUrl(resourceUrl)) {
    return reject("resource_not_public", "not a public http(s) host");
  }

  // 6. Content limits. The schema is data: walked for limits, never compiled.
  // The extension schema and mcp `inputSchema`. http `body`, `queryParams` and `pathParams` are
  // example values (their schemas sit in `raw.schema`), bounded by the size cap only.
  const schema = limitSchema(raw.schema);
  const inputSchema = limitSchema(input.inputSchema);
  if (!schema.ok || !inputSchema.ok) return reject("schema_too_complex");
  let bazaar = raw;
  // A schema that lost a long `pattern` is a copy; the payment's own block stays as sent.
  if (schema.schema !== raw.schema || inputSchema.schema !== input.inputSchema) {
    const info = {
      ...(raw.info as Record<string, unknown>),
      input: { ...input, inputSchema: inputSchema.schema },
    };
    bazaar = { ...raw, info, schema: schema.schema };
  }

  // 7. Upstream extraction, only now that it can't hit its known throws. `validate = false`:
  //    `true` would compile the seller's schema in-process.
  const extracted = extractDiscoveryInfo(
    { ...payload, extensions: { ...extensions, bazaar } },
    requirements,
    false,
  );
  if (!extracted) return reject("internal_error", "extraction returned null");

  // 8. Template (http only): our grammar and a segment match against the canonical path.
  const rawTemplate = typeof raw.routeTemplate === "string" ? raw.routeTemplate : undefined;
  const routeTemplate =
    input.type === "http"
      ? matchRouteTemplate(rawTemplate, new URL(resourceUrl).pathname)
      : undefined;

  // Without a template the URL is the listing's key and is public: one whose path holds an e-mail
  // address is a client's, not a route (0112).
  if (!routeTemplate && holdsEmail(new URL(resourceUrl).pathname)) {
    return reject("email_in_url", "the URL's path holds an e-mail address and no route template");
  }

  // Upstream echoes every client extension; only `bazaar` belongs in the catalog, and only with
  // the template we kept.
  const bazaarBlock: Record<string, unknown> = { ...bazaar };
  delete bazaarBlock.routeTemplate;
  if (routeTemplate) bazaarBlock.routeTemplate = routeTemplate;
  // Upstream writes the last caller's own path values there (0112): the listing names the
  // parameters in its template and schema, never a client's value.
  const listed = withoutPathValues(bazaarBlock);
  const discovered: Record<string, unknown> = { ...extracted, extensions: { bazaar: listed } };
  delete discovered.resourceUrl;
  delete discovered.routeTemplate;
  // Upstream servers send `description` and `mimeType` as `routeConfig.… || ""` (`@x402/core`
  // 2.31.0): "" means none, so the entry leaves it out.
  if (discovered.description === "") delete discovered.description;
  if (discovered.mimeType === "") delete discovered.mimeType;
  // A long description is cut, not refused (0063), to 500 UTF-16 units as the buyer's MCP counts
  // them, the last one "…" so an agent sees the text goes on. An emoji that doesn't fit whole is
  // left out: half of one is JSON a strict parser refuses.
  if (
    typeof discovered.description === "string" &&
    discovered.description.length > LIMITS.descriptionChars
  ) {
    const cut = discovered.description.slice(0, LIMITS.descriptionChars - 1);
    discovered.description = (/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut) + "…";
  }
  const iconUrl = sanitizeIconUrl(extracted.iconUrl);
  if (iconUrl) discovered.iconUrl = iconUrl;
  else delete discovered.iconUrl;

  return {
    ok: true,
    discovered: discovered as Discovered,
    resourceUrl,
    ...(routeTemplate ? { routeTemplate } : {}),
    routeTemplateIgnored: rawTemplate !== undefined && routeTemplate === undefined,
  };
}

/**
 * Validates the `extensions.bazaar` block of a settled payment. Pure: no I/O, no env, no clock,
 * and never throws. Returns `undefined` only when the raw payload has no `extensions.bazaar` key.
 *
 * Our checks run on the raw payload first and upstream extraction runs last, so each failure gets
 * its own reason code instead of surfacing as `internal_error`.
 */
export function validate(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  options: ValidateOptions = {},
): ValidationResult | undefined {
  try {
    return run(payload, requirements, options);
  } catch (error) {
    return reject("internal_error", error instanceof Error ? error.message : String(error));
  }
}

/** The header value for 0031. Never carries `detail`. */
export function toExtensionResponses(result: ValidationResult): ExtensionResponses {
  return result.ok
    ? { bazaar: { status: "processing" } }
    : { bazaar: { status: "rejected", rejectedReason: result.reason } };
}

/**
 * A bazaar block without `info.input.pathParams`, and without the schema requiring it, so the
 * listing still passes its own schema (0112).
 */
function withoutPathValues(block: Record<string, unknown>): Record<string, unknown> {
  const info = block.info as { input: Record<string, unknown> };
  if (!Object.hasOwn(info.input, "pathParams")) return block;
  const input = { ...info.input };
  delete input.pathParams;
  const listed: Record<string, unknown> = { ...block, info: { ...info, input } };
  const schema = isRecord(block.schema) ? block.schema : {};
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const inputSchema = isRecord(properties.input) ? properties.input : {};
  if (Array.isArray(inputSchema.required) && inputSchema.required.includes("pathParams")) {
    const required = inputSchema.required.filter((name) => name !== "pathParams");
    listed.schema = {
      ...schema,
      properties: { ...properties, input: { ...inputSchema, required } },
    };
  }
  return listed;
}

/**
 * An e-mail address anywhere in a path, `%40` read as `@`: a local part, `@`, and a domain whose
 * last label is letters. `/@user` (no local part), `/pkg@1.2.3` and `/pkg@latest` (no letter
 * label after a dot) are not one.
 */
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

export function holdsEmail(path: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    decoded = path.replace(/%40/gi, "@");
  }
  return EMAIL.test(decoded);
}
