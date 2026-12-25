import { cache } from 'react';
import { getBackendUrl } from '@/lib/backend-url';
import type { Store } from '@/lib/types';
import type { Metadata } from 'next';

export interface LpData {
  id: string;
  store_id: string;
  slug: string;
  headline: string;
  subtitle: string;
  badge_text: string;
  cta_label: string;
  cta2_label: string;
  image_url: string | null;
  video_url: string | null;
  cta_headline: string | null;
  cta_subtitle: string | null;
  product_name: string | null;
  product_desc: string | null;
  price: number | null;
  compare_price: number | null;
  primary_color: string;
  template: string;
  benefits: { icon: string; title: string; desc: string }[];
  testimonials: { name: string; location: string; text: string; stars: number; avatar?: string }[];
  steps: { step: string; title: string; desc: string }[];
  stats: { value: number; suffix: string; label: string }[];
  faq: { question: string; answer: string }[];
  gallery: string[];
  phone: string | null;
  views: number;
  orders: number;
  product: {
    id: string;
    name: string;
    slug: string;
    price: number;
    compare_price: number | null;
    main_image: string | null;
    images: string[];
    description: string;
    variants: any[] | null;
    stock: number;
  } | null;
}

/** The backend could not answer (down, timeout, 5xx) — NOT the same as "does not exist". */
export class BackendUnavailableError extends Error {
  constructor(path: string, cause?: unknown) {
    super(`Backend unavailable for ${path}`, { cause });
    this.name = 'BackendUnavailableError';
  }
}

const LP_FETCH_TIMEOUT_MS = 8000;
const LP_STALE_IF_ERROR_SECONDS = 30 * 24 * 3600;

/**
 * GET JSON for landing pages. Returns null only when the backend explicitly
 * says "not found"; any outage throws BackendUnavailableError.
 *
 * The distinction matters because these pages are ISR-cached: returning null
 * on an outage made the page call notFound(), and that 404 was then cached
 * for 5 minutes for every ad click. When a revalidation throws instead, Next
 * keeps serving the last good page.
 */
async function fetchLpJson(path: string, revalidate: number, tags: string[]): Promise<any | null> {
  const url = `${getBackendUrl()}${path}`;
  const attempt = async (ttl: number, timeoutMs: number) => {
    const res = await fetch(url, {
      next: { revalidate: ttl, tags },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  let lastError: unknown;
  for (let i = 0; i < 2; i++) {
    try {
      return await attempt(revalidate, LP_FETCH_TIMEOUT_MS);
    } catch (err) {
      lastError = err;
      // A timeout already cost the full budget — only retry quick failures.
      if ((err as Error)?.name === 'TimeoutError') break;
      if (i === 0) await new Promise((r) => setTimeout(r, 300));
    }
  }
  try {
    // Stale-if-error: with a long TTL the data cache still accepts its last good copy.
    return await attempt(LP_STALE_IF_ERROR_SECONDS, 2000);
  } catch {
    throw new BackendUnavailableError(path, lastError);
  }
}

/** Active stores for landing pages. Throws on outage, never returns an empty list. */
export const fetchStoresForLp = cache(async (): Promise<Store[]> => {
  const json = await fetchLpJson('/api/v1/stores', 300, ['stores']);
  const stores = (json?.data ?? json ?? []) as Store[];
  if (!Array.isArray(stores) || stores.length === 0) {
    throw new BackendUnavailableError('/api/v1/stores', 'empty store list');
  }
  return stores;
});

/** Tracking config must never take the page down: null when unavailable. */
export const fetchMetaConfigForLp = cache(async (storeId: string): Promise<any | null> => {
  try {
    const json = await fetchLpJson(
      `/api/v1/meta-ads/public-config?store_id=${encodeURIComponent(storeId)}`,
      300,
      ['meta-config', `meta-config:${storeId}`],
    );
    return json?.data ?? null;
  } catch (err) {
    console.error('[LP] Meta config unavailable, page rendered without pixel:', err);
    return null;
  }
});

export function getAppBaseUrl() {
  return process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://localhost:3000';
}

export const RESERVED_APP_SLUGS = new Set(['admin', 'login', 'register', 'dashboard']);

export const fetchStoresCached = cache(async (): Promise<Store[]> => {
  const backendUrl = getBackendUrl();
  try {
    const res = await fetch(`${backendUrl}/api/v1/stores`, {
      next: { revalidate: 300, tags: ['stores'] },
    });
    if (!res.ok) return [];
    const json = await res.json();
    return (json.data ?? json ?? []) as Store[];
  } catch {
    return [];
  }
});

export const fetchMetaPublicConfigCached = cache(async (storeId: string): Promise<any | null> => {
  if (!storeId) return null;
  const backendUrl = getBackendUrl();
  try {
    const res = await fetch(
      `${backendUrl}/api/v1/meta-ads/public-config?store_id=${encodeURIComponent(storeId)}`,
      { next: { revalidate: 300, tags: ['meta-config', `meta-config:${storeId}`] } }
    );
    if (!res.ok) return null;
    const json = await res.json();
    return json.data ?? null;
  } catch {
    return null;
  }
});

export const fetchProductBySlugCached = cache(async (storeId: string, productSlug: string): Promise<any | null> => {
  if (!storeId || !productSlug) return null;
  const backendUrl = getBackendUrl();
  try {
    const res = await fetch(
      `${backendUrl}/api/v1/products?store_id=${encodeURIComponent(storeId)}&slug=${encodeURIComponent(productSlug)}`,
      { next: { revalidate: 300, tags: ['products', `product:${storeId}:${productSlug}`] } }
    );
    if (!res.ok) return null;
    const json = await res.json();
    const products = (json.data ?? json ?? []) as any[];
    return products[0] ?? null;
  } catch {
    return null;
  }
});

export const fetchLandingPageCached = cache(async (
  slug: string,
  storeId: string,
  revalidateSeconds = 300,
): Promise<LpData | null> => {
  if (!slug) return null;
  const json = await fetchLpJson(
    `/api/v1/landing-pages/slug/${encodeURIComponent(slug)}?store_id=${encodeURIComponent(storeId)}`,
    revalidateSeconds,
    ['landing-pages', `lp:${storeId}:${slug}`],
  );
  return (json?.data ?? null) as LpData | null;
});

export async function buildStoreMetadata(slug: string, productSlug?: string): Promise<Metadata> {
  const baseUrl = getAppBaseUrl();
  const stores = await fetchStoresCached();
  const activeStore = stores.find((s) => s.slug === slug);

  let title = activeStore?.name || 'AzzougShop Storefront';
  let description = activeStore?.description || (activeStore ? `Bienvenue sur la boutique ${activeStore.name}` : 'Boutique en ligne AzzougShop');
  let image: string | null = activeStore?.logo_url || activeStore?.logo || null;
  let canonicalUrl = activeStore ? `${baseUrl}/${activeStore.slug}` : `${baseUrl}/${slug}`;

  if (activeStore && productSlug) {
    const product = await fetchProductBySlugCached(activeStore.id, productSlug);
    if (product) {
      title = `${product.name} - ${activeStore.name}`;
      description =
        (product.description
          ? String(product.description).replace(/<[^>]+>/g, ' ').trim()
          : `${product.name} disponible sur ${activeStore.name}`) || title;
      image = product.main_image || (product.images && product.images[0]) || image;
      canonicalUrl = `${canonicalUrl}?product=${encodeURIComponent(productSlug)}`;
    }
  }

  return {
    metadataBase: new URL(baseUrl),
    title,
    description,
    alternates: { canonical: canonicalUrl },
    openGraph: {
      title,
      description,
      type: 'website',
      locale: 'fr_FR',
      url: canonicalUrl,
      images: image ? [{ url: image }] : undefined,
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: image ? [image] : undefined,
    },
  };
}

export const fetchStoreInitialProductsCached = cache(async (
  storeId: string,
): Promise<{ data: any[]; categories: string[] } | null> => {
  if (!storeId) return null;
  const backendUrl = getBackendUrl();
  try {
    const res = await fetch(
      `${backendUrl}/api/v1/products?store_id=${encodeURIComponent(storeId)}&pageSize=8&is_active=true&include_categories=true`,
      { next: { revalidate: 300, tags: ['products', `products:${storeId}`] } }
    );
    if (!res.ok) return null;
    const json = await res.json();
    return {
      data: (json.data ?? []) as any[],
      categories: (json.categories ?? []) as string[],
    };
  } catch {
    return null;
  }
});

export const fetchStoreInitialReviewsCached = cache(async (
  storeId: string,
): Promise<{ reviews: any[] } | null> => {
  if (!storeId) return null;
  const backendUrl = getBackendUrl();
  try {
    const res = await fetch(
      `${backendUrl}/api/v1/reviews?store_id=${encodeURIComponent(storeId)}&pageSize=6&approved=true`,
      { next: { revalidate: 300, tags: ['reviews', `reviews:${storeId}`] } }
    );
    if (!res.ok) return null;
    const json = await res.json();
    return {
      reviews: (json.reviews ?? []) as any[],
    };
  } catch {
    return null;
  }
});

export async function resolveStoreForLp(stores: Store[], hint: { storeId?: string; storeSlug?: string }) {
  if (hint.storeId) {
    const matched = stores.find((s) => s.id === hint.storeId) ?? null;
    return { storeId: hint.storeId, matchedStore: matched };
  }
  // The middleware passes the raw subdomain without asking the backend, so also
  // match on the configured domain for stores whose subdomain is not their slug.
  const key = hint.storeSlug?.toLowerCase();
  const matched = key
    ? (stores.find((s) => s.slug?.toLowerCase() === key || s.id === hint.storeSlug) ??
       stores.find((s) => {
         const domain = (s as { domain?: string | null }).domain?.toLowerCase();
         return domain === key || domain === `${key}.azghub.com`;
       }) ??
       null)
    : (stores[0] ?? null);
  return { storeId: matched?.id ?? '', matchedStore: matched };
}

export async function buildLpMetadata(
  slug: string,
  hint: { storeId?: string; storeSlug?: string; revalidateSeconds?: number },
): Promise<Metadata> {
  const baseUrl = getAppBaseUrl();
  const stores = await fetchStoresForLp();
  const { storeId, matchedStore } = await resolveStoreForLp(stores, hint);

  let storeName = matchedStore?.name || 'AzzougShop Landing Page';
  let description = matchedStore?.description || `Découvrez la landing page ${slug}`;
  let image: string | null = matchedStore?.logo_url || (matchedStore as any)?.image_url || null;
  const canonicalUrl = `${baseUrl}/lp/${slug}`;

  if (storeId) {
    const lp = await fetchLandingPageCached(slug, storeId, hint.revalidateSeconds ?? 300);
    if (lp) {
      description = lp.headline || lp.subtitle || description;
      image = lp.image_url || lp.product?.main_image || image;
    }
  }

  return {
    metadataBase: new URL(baseUrl),
    title: `${storeName} | ${slug}`,
    description,
    alternates: { canonical: canonicalUrl },
    openGraph: {
      title: `${storeName} | ${slug}`,
      description,
      type: 'website',
      locale: 'fr_FR',
      url: canonicalUrl,
      images: image ? [{ url: image }] : undefined,
    },
    twitter: {
      card: 'summary_large_image',
      title: `${storeName} | ${slug}`,
      description,
      images: image ? [image] : undefined,
    },
  };
}
