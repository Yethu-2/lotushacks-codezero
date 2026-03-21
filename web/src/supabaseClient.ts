import { createClient } from '@supabase/supabase-js'

export const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim() || ''
export const supabaseAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined)?.trim() || ''

function validateSupabaseConfig(url: string, anonKey: string): string | null {
  if (!url || !anonKey) return 'Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY.'
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return 'VITE_SUPABASE_URL is not a valid URL.'
  }
  if (parsed.protocol !== 'https:') return 'VITE_SUPABASE_URL must start with https://'
  if (!parsed.hostname.endsWith('.supabase.co')) return 'VITE_SUPABASE_URL must end with .supabase.co'
  const host = parsed.hostname.replace(/\.supabase\.co$/i, '')
  if (!host || host.length < 8) return 'Supabase project ref in VITE_SUPABASE_URL looks invalid.'
  if (/^(.)\1{6,}$/.test(host)) return 'Supabase project ref in VITE_SUPABASE_URL looks invalid.'
  if (parsed.pathname && parsed.pathname !== '/' && parsed.pathname !== '') return 'VITE_SUPABASE_URL should not include a path.'
  return null
}

export const supabaseConfigError = validateSupabaseConfig(supabaseUrl, supabaseAnonKey)
export const supabaseConfigured = !supabaseConfigError

export const supabase = createClient(supabaseUrl, supabaseAnonKey)
