export const revalidate = 300;
export const dynamicParams = true;

export async function generateStaticParams() {
  return [];
}

import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import {
  buildLpMetadata,
  fetchLandingPageCached,
  fetchMetaPublicConfigCached,
  fetchStoresCached,
  resolveStoreForLp,
} from '@/lib/server-fetchers';
import { LpPageShell } from '@/components/storefront/lp-page-shell';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string; lpSlug: string }>;
}): Promise<Metadata> {
  const { slug: storeSlug, lpSlug } = await params;
  return buildLpMetadata(lpSlug, { storeSlug, revalidateSeconds: 300 });
}

export default async function TenantLpPage({
  params,
}: {
  params: Promise<{ slug: string; lpSlug: string }>;
}) {
  const { slug: storeSlug, lpSlug } = await params;
  const stores = await fetchStoresCached();
  const { storeId, matchedStore } = await resolveStoreForLp(stores, { storeSlug });

  if (!storeId) {
    return notFound();
  }

  const [lp, metaAdsConfig] = await Promise.all([
    fetchLandingPageCached(lpSlug, storeId, 300),
    fetchMetaPublicConfigCached(storeId),
  ]);

  if (!lp) {
    return notFound();
  }

  return (
    <LpPageShell
      lp={lp}
      matchedStore={matchedStore}
      metaAdsConfig={metaAdsConfig}
      slug={lpSlug}
    />
  );
}
