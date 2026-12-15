'use client';

import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAppStore } from '@/store/app-store';
import type { User, Store } from '@/lib/types';

interface HydrateStoreProps {
  initialUser: User | null;
  initialStores: Store[];
  activeStoreSlug?: string | null;
  initialProductsData?: { data: any[]; categories: string[] } | null;
  initialReviewsData?: { reviews: any[] } | null;
  initialProduct?: any | null;
}

/**
 * Senior Architect Note: Instant Hydration Pattern.
 * Prevents UI flicker and redundant client-side API calls by seeding Zustand and
 * React Query with ISR-cached data fetched on the server.
 */
export function HydrateStore({
  initialUser,
  initialStores,
  activeStoreSlug,
  initialProductsData,
  initialReviewsData,
  initialProduct,
}: HydrateStoreProps) {
  const initialized = useRef(false);
  const queryClient = useQueryClient();

  const seedQueryCache = (storeId?: string | null) => {
    if (!storeId) return;
    if (initialProductsData) {
      const keyProducts = ['store-products', storeId, 'active', 8];
      if (!queryClient.getQueryData(keyProducts)) {
        queryClient.setQueryData(keyProducts, {
          success: true,
          data: initialProductsData.data,
          categories: initialProductsData.categories,
        });
      }
      if (Array.isArray(initialProductsData.categories)) {
        const keyCats = ['store-categories', storeId];
        if (!queryClient.getQueryData(keyCats)) {
          queryClient.setQueryData(keyCats, {
            categories: initialProductsData.categories,
          });
        }
      }
    }
    if (initialReviewsData) {
      const keyReviews = ['store-reviews', storeId, 6];
      if (!queryClient.getQueryData(keyReviews)) {
        queryClient.setQueryData(keyReviews, {
          reviews: initialReviewsData.reviews,
        });
      }
    }
    if (initialProduct?.slug) {
      const keyDetail = ['store-product-detail', storeId, initialProduct.slug];
      if (!queryClient.getQueryData(keyDetail)) {
        queryClient.setQueryData(keyDetail, initialProduct);
      }
    }
  };

  // ── Synchronous pre-render seed ──────────────────────────────
  if (!initialized.current) {
    try {
      if (initialUser) {
        useAppStore.setState({ user: initialUser, isAuthenticated: true });
      }
      let resolvedStoreId: string | null = null;
      if (initialStores.length > 0) {
        useAppStore.setState({ allStores: initialStores });

        if (activeStoreSlug) {
          const targetStore = initialStores.find(s => s.slug === activeStoreSlug);
          if (targetStore) {
            resolvedStoreId = targetStore.id;
            useAppStore.setState({ activeStore: targetStore, currentTheme: targetStore.theme_config ?? null, appView: 'storefront' });
          } else {
            resolvedStoreId = initialStores[0]?.id ?? null;
            useAppStore.setState({ activeStore: initialStores[0], currentTheme: initialStores[0]?.theme_config ?? null });
          }
        } else {
          const persisted = useAppStore.getState().activeStore;
          const isPersistedValid = persisted && initialStores.some(s => s.id === persisted.id);
          if (!isPersistedValid) {
            const first = initialStores[0];
            resolvedStoreId = first?.id ?? null;
            useAppStore.setState({ activeStore: first, currentTheme: first?.theme_config ?? null });
          } else {
            const freshStore = initialStores.find(s => s.id === persisted!.id) || persisted;
            resolvedStoreId = freshStore?.id ?? null;
            useAppStore.setState({ activeStore: freshStore, currentTheme: freshStore?.theme_config ?? null });
          }
        }
      }
      seedQueryCache(resolvedStoreId);
      if (typeof window !== 'undefined') {
        const host = window.location.hostname;
        if (host === 'azghub.com' || host === 'www.azghub.com') {
          useAppStore.setState({ appView: 'admin' });
        }
      }
    } catch (err) {
      console.warn('[HydrateStore] SSR seed skipped:', err);
    }
    initialized.current = true;
  }

  // ── Post-mount sync (defeats Zustand persist middleware overwrite) ──────────
  useEffect(() => {
    if (initialUser) {
      useAppStore.setState({ user: initialUser, isAuthenticated: true });
    }
    let resolvedStoreId: string | null = null;
    if (initialStores.length > 0) {
      useAppStore.setState({ allStores: initialStores });

      if (activeStoreSlug) {
        const targetStore = initialStores.find(s => s.slug === activeStoreSlug);
        if (targetStore) {
          resolvedStoreId = targetStore.id;
          useAppStore.setState({ activeStore: targetStore, currentTheme: targetStore.theme_config ?? null, appView: 'storefront' });
        }
      } else {
        const current = useAppStore.getState().activeStore;
        const isValid = current && initialStores.some(s => s.id === current.id);
        if (!isValid) {
          const first = initialStores[0];
          resolvedStoreId = first?.id ?? null;
          useAppStore.setState({ activeStore: first, currentTheme: first?.theme_config ?? null });
        } else {
          const fresh = initialStores.find(s => s.id === current!.id) || current;
          resolvedStoreId = fresh?.id ?? null;
          useAppStore.setState({ activeStore: fresh, currentTheme: fresh?.theme_config ?? null });
        }
      }
    }
    seedQueryCache(resolvedStoreId);
    const host = window.location.hostname;
    if (host === 'azghub.com' || host === 'www.azghub.com') {
      useAppStore.setState({ appView: 'admin' });
    }
  }, [initialUser, initialStores, activeStoreSlug, initialProductsData, initialReviewsData, initialProduct]);

  return null;
}
