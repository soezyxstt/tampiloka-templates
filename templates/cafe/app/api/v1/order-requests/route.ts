import { NextRequest, NextResponse } from 'next/server';
import { submitCustomerOrderRequest, makeId } from '@/src/db/service';
import { cafeConfig } from '@/src/config/cafe';
import { assertCommandAllowed, CapabilityError } from '@/src/domain/capabilities';
import { assertDemoRuntime } from '@/src/db/runtime';
import {
  mapApiError,
  parseJsonBodyWithLimit,
  submitOrderRequestPayloadSchema,
  validateWithSchema,
} from '@/src/contracts/api';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const requestId = makeId('req');
  try {
    assertDemoRuntime();
    const rawBody = await parseJsonBodyWithLimit(req);
    const body = validateWithSchema(submitOrderRequestPayloadSchema, rawBody);
    // Demo-only runtime note: customer surface requires server-side presence or table QR validation.
    assertCommandAllowed('SUBMIT_ORDER_REQUEST', body, { modules: cafeConfig.modules, surface: 'customer', demo: true });
    const idempotencyKey =
      req.headers.get('idempotency-key') || body.idempotencyKey;
    if (!idempotencyKey) throw new CapabilityError('IDEMPOTENCY_KEY_REQUIRED', 'Sertakan kunci pengiriman agar percobaan ulang tidak menggandakan pesanan.', 400);
    const result = await submitCustomerOrderRequest({
      ...body,
      presenceVerified: false,
      verifyPresenceOnServer: true,
      idempotencyKey,
    });
    return NextResponse.json({
      data: result,
      meta: { requestId, serverTime: new Date().toISOString() },
    });
  } catch (error: unknown) {
    const mapped = mapApiError(error, 'ORDER_REQUEST_FAILED', 'Gagal mengirim permintaan pesanan.');
    if (mapped.internal) console.error(`API v1 order-requests error [${requestId}]:`, error);
    return NextResponse.json(
      {
        error: {
          code: mapped.code,
          message: mapped.message,
          retryable: mapped.retryable,
        },
        meta: { requestId },
      },
      { status: mapped.status }
    );
  }
}
