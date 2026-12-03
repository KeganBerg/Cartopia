/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string
  readonly VITE_SUPABASE_ANON_KEY?: string
  readonly VITE_VAPID_PUBLIC_KEY?: string
  // Set only under vitest (vite.config.ts) to pin the season.
  readonly VITE_TEST_SEASON?: string
  readonly VITE_TEST_SEASON_T?: string
}

// Build id from vite.config.ts; matches /version.json for the same deploy.
declare const __BUILD_ID__: string
declare const __RAVE_HALCYON__: boolean
