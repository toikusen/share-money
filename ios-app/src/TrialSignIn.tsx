import { EmailSignIn } from './EmailSignIn'

/** Made-up people on this Mac (trial/server.mjs). */
export const TrialSignIn = ({ onTrouble }: { onTrouble: (text: string | null) => void }) =>
  <EmailSignIn onTrouble={onTrouble} note="試用版測試帳號" known="hua@trial.test" />
