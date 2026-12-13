import { NextRequest, NextResponse } from 'next/server';
import { createQuoteForCart, makeId } from '@/src/db/service';
import { cafeConfig } from '@/src/config/cafe';
import { assertCommandAllowed } from '@/src/domain/capabilities';
import { assertDemoRuntime } from '@/src/db/runtime';
import {
  createQuotePayloadSchema,
  mapApiError,
  parseJsonBodyWithLimit,
  validateWithSchema,
} from '@/src/contracts/api';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const requestId = makeId('req');
  try {
    assertDemoRuntime();
    const rawBody = await parseJsonBodyWithLimit(req);
    const body = validateWithSchema(createQuotePayloadSchema, rawBody);
    // Demo-only runtime note: customer principalId is self-supplied while CAFE_DEMO_DB=1.
    assertCommandAllowed('CREATE_QUOTE', body, { modules: cafeConfig.modules, surface: 'customer', demo: true });
    const quote = await createQuoteForCart({ ...body, source: 'customer' });
    return NextResponse.json({
      data: quote,
      meta: { requestId, serverTime: new Date().toISOString() },
    });
  } catch (error: unknown) {
    const mapped = mapApiError(error, 'QUOTE_VALIDATION_ERROR', 'Gagal menghitung quote.');
    if (mapped.internal) console.error(`API v1 quotes error [${requestId}]:`, error);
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
