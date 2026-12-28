// src/lib/actions/avatars.ts
'use server'

import { getCaller } from '@/lib/supabase/caller'
import { createClient } from '@/lib/supabase/server'
import { AVATAR_MAX_BYTES, avatarErrorMessage } from '@/lib/utils/avatar'
import { writeError } from '@/lib/utils/rpc-outcome'
import { revalidatePath } from 'next/cache'

type Result = { success: true } | { error: string; unsure?: true }

async function setAvatar(memberId: string | null, mode: 'google' | 'text' | 'upload', image?: string): Promise<Result> {
  const supabase = await createClient()
  const { user, error: refused } = await getCaller(supabase)
  if (!user) return { error: refused }

  // set_avatar decides who may change whom and what counts as an image.
  const { error } = await supabase.rpc('set_avatar', { p_user_id: memberId ?? user.id, p_mode: mode, p_image: image ?? null })
  if (error) {
    console.error('Failed to set an avatar', error.code, error.message)
    return writeError(error, avatarErrorMessage(error.message))
  }

  // Faces appear across trips, balance and settings pages
  revalidatePath('/', 'layout')
  return { success: true }
}

/** Saves an uploaded photo. memberId: a 臨時成員 of a trip you created or manage, or null for yourself. */
export async function uploadAvatarAction(memberId: string | null, formData: FormData): Promise<Result> {
  const image = formData.get('image')
  if (!(image instanceof File) || image.size === 0) return { error: avatarErrorMessage('INVALID_IMAGE') }
  if (image.size > AVATAR_MAX_BYTES) return { error: avatarErrorMessage('IMAGE_TOO_LARGE') }
  return setAvatar(memberId, 'upload', Buffer.from(await image.arrayBuffer()).toString('base64'))
}

/** Switches to the Google photo or to letters. An uploaded photo is deleted. */
export async function switchAvatarAction(memberId: string | null, mode: 'google' | 'text'): Promise<Result> {
  if (mode !== 'google' && mode !== 'text') return { error: avatarErrorMessage('INVALID_MODE') }
  return setAvatar(memberId, mode)
}
