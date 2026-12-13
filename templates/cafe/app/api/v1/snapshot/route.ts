import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { getStaticCatalogSnapshot, isStaticCatalogMode } from '@/src/catalog/static-catalog';
import { cafeConfig, hasStaffModules, isModuleEnabled } from '@/src/config/cafe';
import { assertCommandAllowed, CapabilityError } from '@/src/domain/capabilities';
import { assertDemoRuntime } from '@/src/db/runtime';
import {
  mapApiError,
  parseJsonBodyWithLimit,
  snapshotCommandEnvelopeSchema,
  validateCommandPayload,
  validateWithSchema,
} from '@/src/contracts/api';

export const dynamic = 'force-dynamic';
const makeId = (prefix: string) => `${prefix}_${randomUUID()}`;

export async function GET(req: NextRequest) {
  const requestId = makeId('req');
  try {
    const { searchParams } = new URL(req.url);
    const surface = searchParams.get('surface') === 'staff' ? 'staff' : 'customer';
    if ((surface === 'customer' && !isModuleEnabled('catalog')) || (surface === 'staff' && !hasStaffModules())) {
      throw new CapabilityError('MODULE_DISABLED', 'Halaman ini tidak aktif dalam paket kafe ini.', 404);
    }
    const outletSlug = searchParams.get('outlet') || cafeConfig.venue.outletSlug;
    let snapshot;
    if (isStaticCatalogMode()) {
      if (outletSlug !== cafeConfig.venue.outletSlug) throw new CapabilityError('OUTLET_NOT_FOUND', 'Kedai tidak ditemukan.', 404);
      snapshot = getStaticCatalogSnapshot();
    } else {
      assertDemoRuntime();
      // Demo-only runtime note: surface=staff is gated by CAFE_DEMO_DB=1 without a real auth adapter.
      // Production deployments must derive surface and actor roles from a verified server session.
      const { getFullApplicationSnapshot, getSurfaceSnapshot } = await import('@/src/db/service');
      const full = await getFullApplicationSnapshot(outletSlug, { surface });
      snapshot = getSurfaceSnapshot(full, surface, searchParams.get('table') || undefined, searchParams.get('principal') || undefined);
    }

    return NextResponse.json(
      {
        data: snapshot,
        meta: {
          requestId,
          serverTime: new Date().toISOString(),
        },
      },
      {
        headers: {
          'Cache-Control': 'private, no-store',
        },
      }
    );
  } catch (error: unknown) {
    const mapped = mapApiError(error, 'SNAPSHOT_ERROR', 'Gagal memuat data kafe.');
    if (mapped.internal) console.error(`Snapshot GET error [${requestId}]:`, error);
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

export async function POST(req: NextRequest) {
  const requestId = makeId('req');
  try {
    assertDemoRuntime();
    const rawBody = await parseJsonBodyWithLimit(req);
    const body = validateWithSchema(snapshotCommandEnvelopeSchema, rawBody);
    const { command } = body;
    // Demo-only runtime note: surface/actorRole are client-asserted only while CAFE_DEMO_DB=1.
    // Wire a real server-side staff session adapter before removing assertDemoRuntime().
    const surface = body.surface === 'staff' ? 'staff' : 'customer';
    const payload: any = validateCommandPayload(command, body.payload);
    assertCommandAllowed(command, payload, { modules: cafeConfig.modules, surface, demo: true });

    // Staff assurance check (Spec 4.2, A04: customer OTP login alone does not grant staff API access)
    if (payload?.staffLoginMethod === 'CUSTOMER_OTP_ONLY') {
      return NextResponse.json(
        {
          error: {
            code: 'STAFF_ASSURANCE_INSUFFICIENT',
            message:
              'Sesi masuk melalui OTP pelanggan belum memiliki verifikasi password/2FA staf. Silakan lakukan verifikasi ulang staf.',
            retryable: false,
          },
          meta: { requestId },
        },
        { status: 403 }
      );
    }

        const {
      getFullApplicationSnapshot,
      getSurfaceSnapshot,
      getOrCreateFirebaseUser,
      createPresenceChallenge,
      verifyCustomerPresence,
      createQuoteForCart,
      submitCustomerOrderRequest,
      acceptOrderRequestByStaff,
      rejectOrderRequestByStaff,
      transitionOrderUnits,
      splitBillByUnits,
      mergeOpenBills,
      recordBillPayment,
      settleOrCancelExternalPaymentAttempt,
      cancelUnitAndRefundOrCredit,
      moveOrUpdateTableAndVisit,
      manageWaitlistEntry,
      createOrUpdateServiceRequest,
      updateFloorPlanLayout,
      manageMenuAndStock,
      manageCashShift,
      updateOutletSettingsOrPromoOrFeedback,
    } = await import('@/src/db/service');
    let result: any;

    switch (command) {
      case 'CREATE_PRESENCE_CHALLENGE':
        result = await createPresenceChallenge(typeof payload.principalId === 'string' && payload.principalId.trim() ? payload.principalId.trim() : 'guest_default');
        break;
      case 'VERIFY_PRESENCE': {
        const sanitizedPresence = surface === 'customer'
          ? { ...payload, staffOverrideBy: undefined, surface }
          : { ...payload, surface };
        result = await verifyCustomerPresence(sanitizedPresence as any);
        break;
      }
      case 'CREATE_QUOTE':
        result = await createQuoteForCart({ ...(payload as any), source: surface });
        break;
      case 'SUBMIT_ORDER_REQUEST':
        result = await submitCustomerOrderRequest(
          surface === 'customer'
            ? { ...(payload as any), presenceVerified: false, verifyPresenceOnServer: true }
            : (payload as any)
        );
        break;
      case 'ACCEPT_ORDER_REQUEST':
        result = await acceptOrderRequestByStaff(payload);
        break;
      case 'REJECT_ORDER_REQUEST':
        result = await rejectOrderRequestByStaff(payload);
        break;
      case 'TRANSITION_UNITS':
        result = await transitionOrderUnits(payload);
        break;
      case 'SPLIT_BILL':
        result = await splitBillByUnits(payload);
        break;
      case 'MERGE_BILLS':
        result = await mergeOpenBills(payload);
        break;
      case 'RECORD_PAYMENT':
        result = await recordBillPayment(payload);
        break;
      case 'SETTLE_OR_CANCEL_ATTEMPT':
        result = await settleOrCancelExternalPaymentAttempt(payload);
        break;
      case 'CANCEL_UNIT_OR_REFUND':
        result = await cancelUnitAndRefundOrCredit(payload);
        break;
      case 'TABLE_OR_VISIT_ACTION':
        result = await moveOrUpdateTableAndVisit(payload);
        break;
      case 'WAITLIST_ACTION':
        result = await manageWaitlistEntry(payload);
        break;
      case 'SERVICE_REQUEST_ACTION':
        result = await createOrUpdateServiceRequest(payload);
        break;
      case 'FLOOR_PLAN_ACTION':
        result = await updateFloorPlanLayout(payload);
        break;
      case 'MENU_STOCK_ACTION':
        result = await manageMenuAndStock(payload);
        break;
      case 'CASH_SHIFT_ACTION':
        result = await manageCashShift(payload);
        break;
      case 'SETTINGS_PROMO_FEEDBACK_ACTION':
        result = await updateOutletSettingsOrPromoOrFeedback(payload);
        break;
      case 'AUTH_FIREBASE_USER':
        result = await getOrCreateFirebaseUser(
          payload.uid,
          payload.email,
          payload.displayName
        );
        break;
      case 'RESET_DEMO_DATA': {
        const { resetDemoData } = await import('@/src/db/seed');
        result = await resetDemoData({ empty: payload.empty === true ? true : undefined });
        break;
      }
      default:
        return NextResponse.json(
          {
            error: {
              code: 'UNKNOWN_COMMAND',
              message: `Command tidak dikenali: ${command}`,
              retryable: false,
            },
            meta: { requestId },
          },
          { status: 400 }
        );
    }

    const updatedSnapshot = getSurfaceSnapshot(
      await getFullApplicationSnapshot(undefined, { surface }),
      surface,
      body.tableId || (typeof payload.tableId === 'string' ? payload.tableId : undefined),
      body.principalId || (typeof payload.principalId === 'string' ? payload.principalId : undefined)
    );

    return NextResponse.json({
      data: {
        result,
        snapshot: updatedSnapshot,
      },
      meta: {
        requestId,
        serverTime: new Date().toISOString(),
      },
    });
  } catch (error: unknown) {
    const mapped = mapApiError(error, 'DOMAIN_RULE_VIOLATION', 'Tindakan tidak dapat diproses.');
    if (mapped.internal) console.error(`API v1 POST command error [${requestId}]:`, error);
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
