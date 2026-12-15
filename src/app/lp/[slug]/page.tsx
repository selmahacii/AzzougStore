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
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  return buildLpMetadata(slug, { revalidateSeconds: 300 });
}

export default async function LpPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;

  const stores = await fetchStoresCached();
  const { storeId, matchedStore } = await resolveStoreForLp(stores, {});

  if (!storeId) {
    return notFound();
  }

  const [lp, metaAdsConfig] = await Promise.all([
    fetchLandingPageCached(slug, storeId, 300),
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
      slug={slug}
    />
  );
}
