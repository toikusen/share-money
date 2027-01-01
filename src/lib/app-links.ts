import { APPLE_CLIENT_ID } from '@/lib/apple'

/**
 * Which links of this website open the iPhone app, as Apple asks for it. The team
 * is read from the environment: it gets public here, but not in the repository.
 */
export function appLinks(): Response {
  const headers = { 'cache-control': 'no-store' }
  const team = process.env.APPLE_SIGNIN_TEAM_ID?.trim() ?? ''
  if (!/^[A-Z0-9]{10}$/.test(team)) return new Response(null, { status: 404, headers })
  // The first that fits counts. /join/invalid is where a link that is no good any more leads.
  const components = [{ '/': '/join/invalid', exclude: true }, { '/': '/join/*' }, { '/': '/claim/*' }]
  return Response.json({ applinks: { details: [{ appIDs: [`${team}.${APPLE_CLIENT_ID}`], components }] } }, { headers })
}
