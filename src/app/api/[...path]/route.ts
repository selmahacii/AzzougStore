import { NextRequest, NextResponse, after } from 'next/server';
import { getBackendUrl } from '@/lib/backend-url';

export const runtime = 'edge';
export const dynamic = 'force-dynamic';

const BACKEND_URL = getBackendUrl();

// ─── High-speed In-Memory Cache for Public GET Endpoints ──────────────────────
interface CacheEntry {
  data: ArrayBuffer;
  status: number;
  statusText: string;
  headers: [string, string][];
  expiresAt: number;
}

const memoryCache = new Map<string, CacheEntry>();
const CACHE_MAX_SIZE = 300;
const CACHE_MAX_BYTES = 512 * 1024; // cap cached payload size per entry to keep Edge memory lean

function getCachedResponse(key: string): CacheEntry | null {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryCache.delete(key);
    return null;
  }
  return entry;
}

function setCachedResponse(key: string, entry: CacheEntry) {
  if (memoryCache.size >= CACHE_MAX_SIZE) {
    const iter = memoryCache.keys();
    for (let i = 0; i < 50; i++) {
      const nextKey = iter.next().value;
      if (nextKey) memoryCache.delete(nextKey);
      else break;
    }
  }
  memoryCache.set(key, entry);
}

function invalidateMemoryCachePrefix(prefixes: string[]) {
  for (const key of memoryCache.keys()) {
    // key format: "<storeHeader>:<subPath>?<query>"
    const sepIdx = key.indexOf(':');
    const pathPart = sepIdx >= 0 ? key.slice(sepIdx + 1) : key;
    if (prefixes.some((prefix) => pathPart.startsWith(prefix))) {
      memoryCache.delete(key);
    }
  }
}

function getRevalidationTags(subPath: string): { prefixes: string[]; tags: string[] } | null {
  if (subPath.startsWith('v1/products')) {
    return { prefixes: ['v1/products'], tags: ['products'] };
  }
  if (subPath.startsWith('v1/stores')) {
    return { prefixes: ['v1/stores'], tags: ['stores'] };
  }
  if (subPath.startsWith('v1/reviews')) {
    return { prefixes: ['v1/reviews'], tags: [] };
  }
  if (subPath.startsWith('v1/landing-pages')) {
    return { prefixes: ['v1/landing-pages'], tags: ['landing-pages'] };
  }
  if (subPath.startsWith('v1/delivery-partners')) {
    return { prefixes: ['v1/delivery-partners'], tags: [] };
  }
  if (subPath.startsWith('v1/meta-ads') && !subPath.startsWith('v1/meta-ads/events')) {
    return { prefixes: ['v1/meta-ads/public-config'], tags: ['meta-config'] };
  }
  return null;
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const resolvedParams = await params;
  return handleProxy(request, resolvedParams);
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const resolvedParams = await params;
  return handleProxy(request, resolvedParams);
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const resolvedParams = await params;
  return handleProxy(request, resolvedParams);
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const resolvedParams = await params;
  return handleProxy(request, resolvedParams);
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const resolvedParams = await params;
  return handleProxy(request, resolvedParams);
}

async function handleProxy(request: NextRequest, { path }: { path: string[] }) {
  try {
    const subPath = path.join('/');
    // /api/auth has its own static route handler
    if (subPath === 'auth' || subPath.startsWith('auth/')) {
      return NextResponse.json({ success: false, message: 'Not found' }, { status: 404 });
    }

    const searchParams = request.nextUrl.searchParams.toString();
    const targetUrl = `${BACKEND_URL}/api/${subPath}${searchParams ? `?${searchParams}` : ''}`;

    const hasSession = !!request.cookies.get('__session');
    const isPublicCacheable =
      request.method === 'GET' &&
      !hasSession &&
      (
        subPath.startsWith('v1/products') ||
        subPath.startsWith('v1/stores') ||
        subPath.startsWith('v1/reviews') ||
        subPath.startsWith('v1/delivery-partners/availability') ||
        subPath.startsWith('v1/delivery-partners/calculate') ||
        subPath.startsWith('v1/meta-ads/public-config') ||
        subPath.startsWith('v1/landing-pages/slug')
      );

    const storeHeader = request.headers.get('x-store-id') || '';
    const cacheKey = `${storeHeader}:${subPath}?${searchParams}`;
    if (isPublicCacheable) {
      const cached = getCachedResponse(cacheKey);
      if (cached) {
        const resHeaders = new Headers(cached.headers);
        resHeaders.set('X-Proxy-Cache', 'HIT');
        return new NextResponse(cached.data.slice(0), {
          status: cached.status,
          statusText: cached.statusText,
          headers: resHeaders,
        });
      }
    }

    const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method);
    const mutationTarget = isMutation ? getRevalidationTags(subPath) : null;
    if (mutationTarget) {
      invalidateMemoryCachePrefix(mutationTarget.prefixes);
    }

    // Filter headers to only pass essential ones, stripping Host/Origin/Referer
    const headers = new Headers();
    request.headers.forEach((value, key) => {
      const lowerKey = key.toLowerCase();
      if (
        !lowerKey.startsWith('host') &&
        !lowerKey.startsWith('origin') &&
        !lowerKey.startsWith('referer') &&
        !lowerKey.startsWith('x-forwarded') &&
        !lowerKey.startsWith('x-vercel')
      ) {
        headers.set(key, value);
      }
    });

    if (process.env.INTERNAL_API_KEY) {
      headers.set('x-internal-key', process.env.INTERNAL_API_KEY);
    }

    headers.set('x-original-host', request.headers.get('host') || '');

    const fetchOptions: RequestInit = {
      method: request.method,
      headers,
    };

    if (isMutation) {
      const arrayBuffer = await request.arrayBuffer().catch(() => null);
      if (arrayBuffer && arrayBuffer.byteLength > 0) {
        fetchOptions.body = arrayBuffer;
      }
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25000);
    let response: Response;
    try {
      response = await fetch(targetUrl, { ...fetchOptions, signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }

    const resHeaders = new Headers();
    if (typeof (response.headers as any).getSetCookie === 'function') {
      for (const cookie of (response.headers as any).getSetCookie()) {
        resHeaders.append('set-cookie', cookie);
      }
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() !== 'set-cookie') {
          resHeaders.set(key, value);
        }
      });
    } else {
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() === 'set-cookie') {
          resHeaders.append(key, value);
        } else {
          resHeaders.set(key, value);
        }
      });
    }

    // Remove hop-by-hop transfer/encoding headers when streaming through Edge
    resHeaders.delete('content-encoding');
    resHeaders.delete('content-length');
    resHeaders.delete('transfer-encoding');

    if (subPath === 'v1/auth/me' || subPath.startsWith('v1/auth/')) {
      resHeaders.set('Cache-Control', 'private, no-store');
    } else if (request.method === 'GET' && response.ok && !resHeaders.has('set-cookie')) {
      if (subPath === 'v1/reviews' || subPath.startsWith('v1/reviews')) {
        resHeaders.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=1800');
      } else if (subPath === 'v1/stores/lookup/domain') {
        resHeaders.set('Cache-Control', 'public, max-age=120, s-maxage=600, stale-while-revalidate=3600');
      } else if (
        subPath === 'v1/delivery-partners/availability' ||
        subPath === 'v1/delivery-partners/calculate' ||
        subPath === 'v1/meta-ads/public-config'
      ) {
        resHeaders.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=1800');
      } else if (
        !hasSession &&
        (subPath === 'v1/products' || subPath.startsWith('v1/products/') || subPath === 'v1/products/categories')
      ) {
        resHeaders.set('Cache-Control', 'public, max-age=30, s-maxage=300, stale-while-revalidate=1800');
      } else if (!hasSession && subPath === 'v1/stores') {
        resHeaders.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600');
      }
    }

    // Trigger ISR tag invalidation asynchronously ONLY when an authenticated admin mutation succeeded
    if (mutationTarget && mutationTarget.tags.length > 0 && response.ok && hasSession && process.env.INTERNAL_API_KEY) {
      const origin = request.nextUrl.origin;
      const internalKey = process.env.INTERNAL_API_KEY;
      const tags = mutationTarget.tags;
      try {
        after(() =>
          fetch(`${origin}/api/internal/revalidate`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-internal-key': internalKey,
            },
            body: JSON.stringify({ tags }),
          }).catch(() => {})
        );
      } catch {
        // Fallback outside Next request async context
      }
    }

    // Fast streaming pass-through for all non-cached requests (zero ArrayBuffer copy CPU/memory)
    if (!isPublicCacheable || !response.ok || resHeaders.has('set-cookie')) {
      return new NextResponse(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: resHeaders,
      });
    }

    // Cacheable anonymous public GET response
    const responseData = await response.arrayBuffer();
    if (responseData.byteLength <= CACHE_MAX_BYTES) {
      const ttl = (
        subPath.startsWith('v1/stores') ||
        subPath.startsWith('v1/delivery-partners') ||
        subPath.startsWith('v1/meta-ads/public-config')
      ) ? 120000 : 60000;
      const headerPairs: [string, string][] = [];
      resHeaders.forEach((val, key) => headerPairs.push([key, val]));
      setCachedResponse(cacheKey, {
        data: responseData.slice(0),
        status: response.status,
        statusText: response.statusText,
        headers: headerPairs,
        expiresAt: Date.now() + ttl,
      });
      resHeaders.set('X-Proxy-Cache', 'MISS');
    }

    return new NextResponse(responseData, {
      status: response.status,
      statusText: response.statusText,
      headers: resHeaders,
    });
  } catch (error: any) {
    if (error?.name === 'AbortError' || error?.code === 20) {
      return new NextResponse(null, { status: 499, statusText: 'Client Closed Request' });
    }
    console.error(`[API Proxy Error] failed to proxy /api/${path.join('/')}:`, error);
    return NextResponse.json(
      {
        success: false,
        message: 'Le serveur de base de données est temporairement inaccessible.',
        error: error?.message || String(error),
      },
      { status: 503 }
    );
  }
}
