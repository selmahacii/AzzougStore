/**
 * ═══════════════════════════════════════════════════════════════
 * /api/auth — Thin Edge Proxy to FastAPI Auth
 * ─────────────────────────────────────────────────────────────
 * Runs on Vercel Edge Runtime (0 Fluid Active CPU / Memory).
 * Forwards x-original-host so FastAPI scopes cookies to .azghub.com
 * and preserves multiple Set-Cookie headers (__session + __refresh).
 * ═══════════════════════════════════════════════════════════════
 */

import { NextResponse } from 'next/server';
import { getBackendUrl } from '@/lib/backend-url';

export const runtime = 'edge';
export const dynamic = 'force-dynamic';

const FASTAPI_URL = getBackendUrl();

function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  const realIp = request.headers.get('x-real-ip');
  return forwarded?.split(',')[0]?.trim() ?? realIp ?? '127.0.0.1';
}

function forwardSetCookies(source: Headers, target: Headers) {
  if (typeof (source as any).getSetCookie === 'function') {
    for (const cookie of (source as any).getSetCookie()) {
      target.append('set-cookie', cookie);
    }
  } else {
    const single = source.get('set-cookie');
    if (single) target.append('set-cookie', single);
  }
}

// ─── POST /api/auth — Login ────────────────────────────────────────────────

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await request.json();
    const clientIp = getClientIp(request);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Forwarded-For': clientIp,
      'X-Real-Ip': clientIp,
      'x-original-host': request.headers.get('host') || '',
    };
    if (process.env.INTERNAL_API_KEY) {
      headers['x-internal-key'] = process.env.INTERNAL_API_KEY;
    }

    const fastApiResponse = await fetch(`${FASTAPI_URL}/api/v1/auth/`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    const data = await fastApiResponse.json().catch(() => ({}));
    const response = NextResponse.json(data, {
      status: fastApiResponse.status,
      headers: { 'Cache-Control': 'private, no-store' },
    });

    forwardSetCookies(fastApiResponse.headers, response.headers);
    return response;
  } catch (error) {
    console.error('[POST /api/auth] FastAPI proxy error:', error);
    return NextResponse.json(
      { success: false, message: 'Service d\'authentification temporairement indisponible.' },
      { status: 503 },
    );
  }
}

// ─── DELETE /api/auth — Logout ────────────────────────────────────────────

export async function DELETE(request: Request): Promise<NextResponse> {
  try {
    const sessionCookie = request.headers.get('cookie') || '';
    const clientIp = getClientIp(request);

    const headers: Record<string, string> = {
      'Cookie': sessionCookie,
      'X-Forwarded-For': clientIp,
      'x-original-host': request.headers.get('host') || '',
    };
    if (process.env.INTERNAL_API_KEY) {
      headers['x-internal-key'] = process.env.INTERNAL_API_KEY;
    }

    const fastApiResponse = await fetch(`${FASTAPI_URL}/api/v1/auth/`, {
      method: 'DELETE',
      headers,
    });

    const data = await fastApiResponse.json().catch(() => ({ success: true }));
    const response = NextResponse.json(data, {
      status: fastApiResponse.status,
      headers: { 'Cache-Control': 'private, no-store' },
    });

    forwardSetCookies(fastApiResponse.headers, response.headers);
    return response;
  } catch (error) {
    console.error('[DELETE /api/auth] FastAPI proxy error:', error);
    const response = NextResponse.json({ success: true });
    response.cookies.set('__session', '', { maxAge: 0, path: '/' });
    response.cookies.set('__refresh', '', { maxAge: 0, path: '/' });
    return response;
  }
}
