import { answerApp, isFromApp, preflight } from '@/lib/app-api'
import { createClient, getAuthUser } from '@/lib/supabase/server'

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp']

const noImage = (status: 404 | 503) =>
  new Response(null, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } })

/**
 * An uploaded photo, for its owner and people who share a trip with them (the
 * RPC decides). Signed out, not yours to see, replaced and never existed all
 * get the same 404. The browser keeps a copy but asks here every time, and only
 * hears "unchanged" (304) after the same check. The iPhone app shows no photos and gets none.
 */
export async function GET(request: Request, context: { params: Promise<{ userId: string; version: string }> }) {
  return isFromApp(request) ? answerApp(request, async () => noImage(404)) : photoFor(request, context)
}

export const OPTIONS = preflight('GET', 'authorization')

async function photoFor(request: Request, { params }: { params: Promise<{ userId: string; version: string }> }) {
  const { userId, version } = await params
  if (!UUID.test(userId) || !UUID.test(version) || !(await getAuthUser())) return noImage(404)

  const supabase = await createClient()
  const { data, error } = await supabase.rpc('get_avatar_image', { p_user_id: userId, p_version: version })
  if (error) {
    console.error('Failed to load a member photo', error)
    return noImage(503)
  }
  const photo = (data as { mime: string; image: string }[] | null)?.[0]
  if (!photo || !IMAGE_TYPES.includes(photo.mime)) return noImage(404)

  const etag = `"${version}"`
  const headers = {
    ETag: etag,
    // private: only this person's browser, never a shared cache. no-cache: ask before every use.
    'Cache-Control': 'private, no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  }
  const known = request.headers.get('if-none-match')?.split(',').map(tag => tag.trim().replace(/^W\//, ''))
  if (known?.includes(etag)) return new Response(null, { status: 304, headers })

  return new Response(Buffer.from(photo.image, 'base64'), { headers: { ...headers, 'Content-Type': photo.mime } })
}
