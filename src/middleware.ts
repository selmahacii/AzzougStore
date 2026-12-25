import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getBackendUrl } from '@/lib/backend-url';

// ═══════════════════════════════════════════════════════════════
// Next.js Middleware — Frontend-only concerns
//
// Rate limiting, auth enforcement, and business logic live in FastAPI.
// This middleware only:
//   1. Validates the __session cookie for page-level access control
//   2. Injects user headers for the thin /api/auth proxy
//   3. Handles domain → store slug routing (multi-tenant storefronts)
// ═══════════════════════════════════════════════════════════════

const COOKIE_NAME = '__session';

// Edge-safe JWT payload decoder (no crypto — FastAPI does real verification)
function _decodeJwtPayload(token: string): { userId?: string; role?: string; storeId?: string } | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1].length / 4) * 4, '=');
    const decoded = JSON.parse(atob(padded));
    return {
      userId: decoded.sub ?? decoded.userId,
      role: decoded.role,
      storeId: decoded.storeId ?? decoded.store_id ?? null,
    };
  } catch {
    return null;
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Domain cache for multi-tenant routing
const domainCache = new Map<string, { storeId: string; storeSlug: string; expiresAt: number }>();
const DOMAIN_CACHE_TTL = 300_000;
const DOMAIN_MISS_TTL = 60_000;
const DOMAIN_ERROR_TTL = 5_000;
const DOMAIN_LOOKUP_TIMEOUT_MS = 3_000;
const MAIN_DOMAIN = 'azghub.com';

async function resolveDomainToStore(hostname: string): Promise<{ storeId: string; storeSlug: string } | null> {
  // Never attempt lookup on Vercel default domains or localhost — saves edge CPU & avoids 404s
  if (
    !hostname ||
    hostname.endsWith('.vercel.app') ||
    hostname === 'vercel.app' ||
    hostname.startsWith('localhost') ||
    hostname.startsWith('127.0.0.1')
  ) {
    return null;
  }

  // Support subdomain routing (e.g. store-slug.azghub.com)
  let lookupDomain = hostname;
  if (hostname.endsWith(`.${MAIN_DOMAIN}`) && hostname !== `www.${MAIN_DOMAIN}`) {
    lookupDomain = hostname.slice(0, -(MAIN_DOMAIN.length + 1)); // extract the subdomain (slug)
  }

  const cached = domainCache.get(lookupDomain);
  if (cached && Date.now() < cached.expiresAt) {
    if (!cached.storeId) return null; // Cached negative lookup
    return { storeId: cached.storeId, storeSlug: cached.storeSlug };
  }
  try {
    const backendUrl = getBackendUrl();
    const res = await fetch(`${backendUrl}/api/v1/stores/lookup/domain?domain=${lookupDomain}`, {
      headers: { 'x-internal-key': process.env.INTERNAL_API_KEY || 'development_key' },
      signal: AbortSignal.timeout(DOMAIN_LOOKUP_TIMEOUT_MS),
    });
    if (res.ok) {
      const data = await res.json();
      domainCache.set(lookupDomain, { storeId: data.storeId, storeSlug: data.storeSlug, expiresAt: Date.now() + DOMAIN_CACHE_TTL });
      return { storeId: data.storeId, storeSlug: data.storeSlug };
    }
    if (res.status === 404) {
      // Negative cache to prevent spamming backend & burning Vercel CPU
      domainCache.set(lookupDomain, { storeId: '', storeSlug: '', expiresAt: Date.now() + DOMAIN_MISS_TTL });
      return null;
    }
  } catch {
    // unreachable or too slow: handled below like any other backend error
  }
  // Backend error: keep the last known store rather than "forgetting" it.
  const known = cached?.storeId ? cached : { storeId: '', storeSlug: '' };
  domainCache.set(lookupDomain, { ...known, expiresAt: Date.now() + DOMAIN_ERROR_TTL });
  return known.storeId ? { storeId: known.storeId, storeSlug: known.storeSlug } : null;
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const hostname = request.headers.get('host') ?? '';

  // ─── 0. Redirect path-based storefronts to subdomains (e.g. azghub.com/slug -> slug.azghub.com) ───
  const segments = pathname.split('/').filter(Boolean);
  if (
    (hostname === 'azghub.com' || hostname === 'www.azghub.com') &&
    segments.length > 0
  ) {
    const potentialSlug = segments[0];
    const reservedWords = [
      'admin', 'api', 'env', 'login', 'register', 'dashboard', 
      'static', 'assets', '_next', 'lp', 'theme', 
      'uploads', 'images', 'favicon.ico'
    ];
    if (!reservedWords.includes(potentialSlug) && !potentialSlug.includes('.')) {
      const storeMatch = await resolveDomainToStore(potentialSlug);
      if (storeMatch) {
        const remainingPath = pathname.substring(potentialSlug.length + 1);
        const search = request.nextUrl.search;
        return NextResponse.redirect(
          new URL(`https://${storeMatch.storeSlug}.azghub.com${remainingPath}${search}`, request.url)
        );
      }
    }
  }

  // Rewrite /lp/<slug>?store=<slug>&... (or ?store_id=<id>) to the ISR-cached /lp/[storeSlug]/[slug] route
  // so query strings like ?fbclid=... never trigger dynamic SSR.
  if (pathname.startsWith('/lp/')) {
    const lpSlug = pathname.slice(4).replace(/\/+$/, '');
    if (lpSlug && !lpSlug.includes('/')) {
      const storeHint = request.nextUrl.searchParams.get('store') || request.nextUrl.searchParams.get('store_id');
      if (storeHint && !storeHint.includes('/')) {
        return NextResponse.rewrite(
          new URL(`/lp/${encodeURIComponent(storeHint)}/${encodeURIComponent(safeDecode(lpSlug))}`, request.url)
        );
      }
    }
  }

  // Landing pages on <store>.azghub.com: the subdomain already identifies the
  // store, so go straight to the cached page. No backend call per ad click, and
  // a backend outage cannot stop the click from reaching the cache.
  if (pathname.startsWith('/lp/') && hostname.endsWith(`.${MAIN_DOMAIN}`) && hostname !== `www.${MAIN_DOMAIN}`) {
    const lpSlug = pathname.slice(4).replace(/\/+$/, '');
    const subdomain = hostname.slice(0, -(MAIN_DOMAIN.length + 1));
    if (lpSlug && !lpSlug.includes('/') && !subdomain.includes('.')) {
      return NextResponse.rewrite(
        new URL(`/lp/${encodeURIComponent(subdomain)}/${encodeURIComponent(safeDecode(lpSlug))}`, request.url),
      );
    }
  }

  // ─── 1. Domain routing (multi-tenant storefronts) ─────────────
  if (
    hostname && 
    !hostname.startsWith('localhost') && 
    !hostname.startsWith('127.0.0.1') &&
    !hostname.endsWith('.vercel.app') &&
    hostname !== 'vercel.app' &&
    hostname !== 'azghub.com' &&
    hostname !== 'www.azghub.com'
  ) {
    const storeMatch = await resolveDomainToStore(hostname);
    if (storeMatch) {
      const response = NextResponse.next();
      response.headers.set('x-store-id', storeMatch.storeId);
      response.headers.set('x-store-slug', storeMatch.storeSlug);

      if (
        !pathname.startsWith('/api') &&
        !pathname.startsWith('/env') &&
        !pathname.startsWith('/_next') &&
        !pathname.includes('.') &&
        !pathname.startsWith(`/${storeMatch.storeSlug}`)
      ) {
        if (pathname.startsWith('/lp/')) {
          const lpSlug = pathname.slice(4).replace(/\/+$/, '');
          if (lpSlug && !lpSlug.includes('/')) {
            return NextResponse.rewrite(
              new URL(`/lp/${storeMatch.storeSlug}/${encodeURIComponent(safeDecode(lpSlug))}`, request.url),
              { headers: response.headers },
            );
          }
        }

        const productSlug = request.nextUrl.searchParams.get('product');
        if ((pathname === '/' || pathname === '') && productSlug && !productSlug.includes('/')) {
          return NextResponse.rewrite(
            new URL(`/${storeMatch.storeSlug}/p/${encodeURIComponent(productSlug)}`, request.url),
            { headers: response.headers },
          );
        }

        return NextResponse.rewrite(
          new URL(`/${storeMatch.storeSlug}${pathname}`, request.url),
          { headers: response.headers },
        );
      }
      return response;
    }
  }

  // ─── 2. /api/v1/* — inject real user identity, then pass through ────────
  // FastAPI handles auth, rate limiting, and CSRF for all /api/v1/* routes.
  // The proxy at src/app/api/[...path]/route.ts always attaches the internal
  // API key, so without x-user-id, app/api/deps.py's get_current_user falls
  // back to the first SUPER_ADMIN in the DB for EVERY request — misattributing
  // every action (order status changes, etc.) to that account regardless of
  // who is actually logged in. Decode the session cookie here so the real
  // actor is forwarded.
  if (pathname.startsWith('/api/v1/')) {
    const sessionCookie = request.cookies.get(COOKIE_NAME);
    if (sessionCookie?.value) {
      const payload = _decodeJwtPayload(sessionCookie.value);
      if (payload?.userId) {
        const requestHeaders = new Headers(request.headers);
        requestHeaders.set('x-user-id', payload.userId);
        return NextResponse.next({ request: { headers: requestHeaders } });
      }
    }
    return NextResponse.next();
  }

  // ─── 3. /api/auth — thin proxy, no middleware interference ─────
  if (pathname.startsWith('/api/auth')) {
    return NextResponse.next();
  }

  // ─── 4. Inject user headers from cookie for authenticated page routes ──
  // Decode JWT payload without signature verification (FastAPI handles real auth).
  const sessionCookie = request.cookies.get(COOKIE_NAME);
  if (sessionCookie?.value) {
    const payload = _decodeJwtPayload(sessionCookie.value);
    if (payload) {
      const requestHeaders = new Headers(request.headers);
      requestHeaders.set('x-user-id', payload.userId ?? '');
      requestHeaders.set('x-user-role', payload.role ?? '');
      requestHeaders.set('x-user-store-id', payload.storeId ?? '');
      return NextResponse.next({ request: { headers: requestHeaders } });
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    '/api/v1/:path*',
    '/api/auth/:path*',
    '/((?!_next/static|_next/image|favicon\\.ico|robots\\.txt|sitemap\\.xml|manifest\\.json|.*\\.(?:svg|png|jpg|jpeg|gif|webp|avif|ico|css|js|map|woff|woff2|ttf|eot|txt|xml|json|mp4|webm|pdf)$).*)',
  ],
};
