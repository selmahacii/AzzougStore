'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { Store } from '@/lib/types';

interface StorefrontDefaults {
  locale?: string;
  store?: Store | null;
}

/**
 * Locale and store to use until the Zustand stores are ready.
 *
 * On the server and during hydration, useAppStore() always returns its initial
 * state (no store, no locale). Without these defaults the landing page HTML
 * would be rendered in French with the wrong brand colour.
 */
const StorefrontDefaultsContext = createContext<StorefrontDefaults>({});

export function StorefrontDefaultsProvider({ locale, store, children }: StorefrontDefaults & { children: ReactNode }) {
  return (
    <StorefrontDefaultsContext.Provider value={{ locale, store }}>
      {children}
    </StorefrontDefaultsContext.Provider>
  );
}

export function useStorefrontDefaults() {
  return useContext(StorefrontDefaultsContext);
}
