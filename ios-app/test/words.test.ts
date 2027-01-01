import { describe, expect, it } from 'vitest'
import { inWords } from '../src/stand-ins/words'
import { NOT_ALLOWED } from '@/lib/utils/access'
import { avatarErrorMessage } from '@/lib/utils/avatar'
import { UNSURE } from '@/lib/utils/rpc-outcome'
import { howToGoOn, OLD_PAGE, OTHER_ACCOUNT } from '@/lib/utils/setting'

describe('what the website says about itself', () => {
  it.each([
    [OLD_PAGE, '這個版本的 App 太舊了，這次沒有存。請更新 App 後再試一次。'],
    [OTHER_ACCOUNT, '登入的帳號換了，這次沒有存。請回到上一頁再打開一次。'],
    [NOT_ALLOWED, '你沒有權限做這件事，這次沒有存。請回到上一頁再打開一次。'],
    [UNSURE, '不確定有沒有記到，請先按「重新載入」看看。'],
    [avatarErrorMessage('NOT_ALLOWED'), '不能更換這位成員的照片，他可能已經不在帳本裡，請回到上一頁再打開一次'],
    [howToGoOn('更新匯率', '請按「關閉」'), '你填的還沒有存進去：要改用你填的，請再按一次「更新匯率」；要留著現在的，請回到上一頁。'],
    ['帳本的外幣已經換了，這次沒有存。請關閉後重新打開「設定」。', '帳本的外幣已經換了，這次沒有存。請回到上一頁，再打開「設定」。'],
    ['重新整理', '重新載入'],
    ['請輸入帳本名稱', '請輸入帳本名稱'],
  ])('%s', (text, inApp) => expect(inWords(text)).toBe(inApp))
})
