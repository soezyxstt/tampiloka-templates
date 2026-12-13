import { z } from 'zod';
import { CapabilityError } from '@/src/domain/capabilities';

export const MAX_API_BODY_BYTES = 256 * 1024; // 256 KB

export async function parseJsonBodyWithLimit(
  req: Request,
  maxBytes = MAX_API_BODY_BYTES,
): Promise<unknown> {
  const contentLength = req.headers.get('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new CapabilityError(
        'PAYLOAD_TOO_LARGE',
        'Ukuran data permintaan melebihi batas maksimum (256 KB).',
        413,
      );
    }
  }

  let rawText: string;
  if (req.body && typeof req.body.getReader === 'function') {
    const reader = req.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    const chunks: string[] = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new CapabilityError(
            'PAYLOAD_TOO_LARGE',
            'Ukuran data permintaan melebihi batas maksimum (256 KB).',
            413,
          );
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      rawText = chunks.join('');
    } finally {
      reader.releaseLock();
    }
  } else {
    rawText = await req.text();
    if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
      throw new CapabilityError(
        'PAYLOAD_TOO_LARGE',
        'Ukuran data permintaan melebihi batas maksimum (256 KB).',
        413,
      );
    }
  }

  try {
    return JSON.parse(rawText);
  } catch {
    throw new CapabilityError('INVALID_JSON', 'Format JSON permintaan tidak valid.', 400);
  }
}

export const snapshotCommandEnvelopeSchema = z.object({
  command: z.string().trim().min(1).max(80),
  payload: z.record(z.string(), z.unknown()),
  surface: z.enum(['customer', 'staff']).optional(),
  tableId: z.string().max(120).optional(),
  principalId: z.string().max(160).optional(),
});

export const createQuotePayloadSchema = z
  .object({
    principalId: z.string().trim().min(1).max(160),
    memberId: z.string().max(160).optional(),
    mode: z.enum(['DINE_IN', 'TAKEAWAY']),
    tableId: z.string().max(120).optional(),
    promoCode: z.string().max(64).optional(),
    manualDiscountIdr: z.number().int().min(0).max(100_000_000).optional(),
    items: z
      .array(
        z.object({
          menuItemId: z.string().trim().min(1).max(120),
          variantId: z.string().trim().min(1).max(120),
          modifierOptionIds: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
          note: z.string().max(250).default(''),
          quantity: z.number().int().min(1).max(20),
        }),
      )
      .min(1)
      .max(50),
  })
  .passthrough();

export const submitOrderRequestPayloadSchema = z
  .object({
    quoteId: z.string().trim().min(1).max(160),
    principalId: z.string().trim().min(1).max(160),
    memberId: z.string().max(160).optional(),
    customerName: z.string().trim().min(2).max(60),
    mode: z.enum(['DINE_IN', 'TAKEAWAY']),
    tableId: z.string().max(120).optional(),
    presenceVerified: z.boolean().optional(),
    tableQrToken: z.string().max(160).optional(),
    idempotencyKey: z.string().trim().min(1).max(160).optional(),
  })
  .passthrough();

export const verifyPresencePayloadSchema = z
  .object({
    principalId: z.string().trim().min(1).max(160),
    nonce: z.string().trim().min(1).max(160).optional(),
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
    accuracyMeters: z.number().finite().min(0).max(100_000).optional(),
    joinCode: z.string().trim().min(1).max(64).optional(),
    staffOverrideBy: z.string().trim().min(1).max(120).optional(),
  })
  .passthrough();

export const transitionUnitsPayloadSchema = z
  .object({
    unitIds: z.array(z.string().trim().min(1).max(160)).min(1).max(200),
    targetStatus: z.enum(['PREPARING', 'READY', 'DELIVERED', 'PICKED_UP']),
    actorName: z.string().trim().min(1).max(120),
    actorRole: z.string().trim().min(1).max(60),
  })
  .passthrough();

const commandPayloadSchemas: Record<string, z.ZodType<Record<string, unknown>>> = {
  CREATE_QUOTE: createQuotePayloadSchema,
  SUBMIT_ORDER_REQUEST: submitOrderRequestPayloadSchema,
  VERIFY_PRESENCE: verifyPresencePayloadSchema,
  TRANSITION_UNITS: transitionUnitsPayloadSchema,
};

export function validateWithSchema<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new CapabilityError('INVALID_REQUEST', 'Format atau isi data permintaan tidak valid.', 400);
  }
  return parsed.data;
}

export function validateCommandPayload(
  command: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const schema = commandPayloadSchemas[command];
  if (!schema) return payload;
  return validateWithSchema(schema, payload);
}

const CONFLICT_CODES = new Set([
  'IDEMPOTENCY_CONFLICT',
  'QUOTE_CHANGED',
  'TABLE_CONTEXT_CHANGED',
  'TABLE_OCCUPIED',
  'TABLE_HELD',
  'TABLE_VISIT_CONFLICT',
  'BILL_HAS_LEDGER_ACTIVITY',
  'ACTIVE_PAYMENT_ATTEMPT',
]);

const BAD_REQUEST_CODES = new Set([
  'INVALID_REQUEST',
  'INVALID_JSON',
  'INVALID_PARTY_SIZE',
  'INVALID_UNIT_IDS',
  'IDEMPOTENCY_KEY_REQUIRED',
  'UNKNOWN_COMMAND',
  'UNKNOWN_ACTION',
]);

const FORBIDDEN_CODES = new Set([
  'STAFF_SURFACE_REQUIRED',
  'STAFF_ASSURANCE_INSUFFICIENT',
  'READ_ONLY_ROLE',
  'ROLE_REQUIRED',
  'MANAGER_REQUIRED',
]);

const NOT_FOUND_CODES = new Set([
  'OUTLET_NOT_FOUND',
  'UNIT_NOT_FOUND',
  'MODULE_DISABLED',
]);

function isInternalError(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  if (
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof ReferenceError ||
    error instanceof URIError
  ) {
    return true;
  }
  if ('cause' in error && error.cause !== undefined) return true;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    // PostgreSQL 5-character SQLSTATE or Node.js system error codes
    if (/^[0-9A-Z]{5}$/.test(code) || /^E[A-Z]+$/.test(code)) return true;
  }
  return false;
}

export function mapApiError(
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): { status: number; code: string; message: string; retryable: boolean; internal: boolean } {
  if (error instanceof CapabilityError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      retryable: error.status >= 500,
      internal: error.status >= 500,
    };
  }

  if (isInternalError(error)) {
    return {
      status: 500,
      code: fallbackCode,
      message: fallbackMessage,
      retryable: true,
      internal: true,
    };
  }

  const err = error as Error & { code?: unknown; status?: unknown };
  const code = typeof err.code === 'string' && err.code.length > 0 ? err.code : undefined;
  const explicitStatus = typeof err.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : undefined;

  let status = explicitStatus;
  if (!status && code) {
    if (CONFLICT_CODES.has(code)) status = 409;
    else if (BAD_REQUEST_CODES.has(code)) status = 400;
    else if (FORBIDDEN_CODES.has(code)) status = 403;
    else if (NOT_FOUND_CODES.has(code)) status = 404;
    else if (code === 'UNAUTHORIZED') status = 401;
    else status = 422;
  }

  return {
    status: status ?? 422,
    code: code || fallbackCode,
    message: err.message || fallbackMessage,
    retryable: false,
    internal: false,
  };
}
