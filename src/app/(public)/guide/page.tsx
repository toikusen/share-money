import type { Metadata } from 'next'
import Link from 'next/link'
import { JsonLd } from '@/components/JsonLd'

export const metadata: Metadata = {
  title: '使用教學 | ShareMoney 分帳',
  description: '從建立帳本、邀請成員、記一筆費用到一鍵結算，ShareMoney 分帳的完整使用說明。',
  alternates: { canonical: '/guide' },
}

/** HowTo 結構化資料的步驟,與下面各 Section 的標題對應。 */
const HOW_TO_STEPS = [
  ['一、建立帳本', '一件事開一本帳，建立時選帳本類型與日期區間，類型只影響顯示與表單預設值。'],
  ['二、邀請成員', '按「邀請成員」產生連結傳給同行的人，對方用 Google 帳號登入後加入這本帳。'],
  ['三、記一筆費用', '填名稱、付款時間、金額與付款人，再選這筆由誰分攤：均攤或自訂金額。'],
  ['四、外幣與匯率', '開啟外幣記帳後選幣別，系統帶入即時匯率，建議乘 1.015 把國外交易手續費預抵進去。'],
  ['五、分攤通知與還款確認', '費用送出後立刻計入結算並通知分攤的人；還款要收款的人確認收到才計入。'],
  ['六、一鍵結算', '結算頁算出每個人的淨額，推導出誰該轉給誰，並把轉帳筆數減少。'],
  ['七、即時同步與通知', '同一本帳有人新增費用時其他成員畫面即時更新，也可開啟推播通知。'],
] as const

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-8">
      <h2 className="text-base font-bold text-ink mb-2">{title}</h2>
      <div className="text-sm text-ink-2 leading-relaxed flex flex-col gap-2.5">{children}</div>
    </section>
  )
}

export default function GuidePage() {
  return (
    <main className="max-w-2xl mx-auto px-5 py-10">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'HowTo',
          name: '怎麼用 ShareMoney 分帳',
          description: '從建立帳本到一鍵結算的七個步驟。',
          inLanguage: 'zh-TW',
          totalTime: 'PT5M',
          step: HOW_TO_STEPS.map(([name, text], i) => ({
            '@type': 'HowToStep',
            position: i + 1,
            name,
            text,
          })),
        }}
      />

      <h1 className="text-xl font-bold text-ink mb-2">ShareMoney 使用教學</h1>
      <p className="text-sm text-ink-3 mb-8">
        一群人一起花錢，最麻煩的從來不是付錢，而是事後算錢。這頁說明怎麼用 ShareMoney
        把一趟旅行、一頓聚餐、一整個月的室友公費記清楚，最後用較少的轉帳次數結清。
      </p>

      <Section title="一、建立帳本">
        <p>
          帳本是所有費用的容器。一件事開一本帳：一趟東京五日遊、一次社團迎新、一間房子的水電網路，
          彼此不會混在一起，結算時也只會算同一本帳裡的成員。
        </p>
        <p>
          建立時先選帳本類型——旅遊、社團活動、公司活動、聚餐、日常／合租、其他。類型只影響顯示圖示與表單預設值，
          不會改變任何金額計算：選「旅遊」預設是多天日期區間並開啟外幣，選「聚餐」預設單日、不開外幣，
          選「日常／合租」預設不指定日期。這些預設你都可以當場改掉，改過之後切換類型也不會被蓋回去。
        </p>
        <p>
          日期是選填的。填了起訖日期，帳本頁會多出一張「每日支出」長條圖，看得出哪一天花最兇，天數多時可以左右滑；
          長期性的帳本（例如室友公費）就留空不指定。
        </p>
      </Section>

      <Section title="二、邀請成員">
        <p>
          在帳本頁按「邀請成員」會產生一組邀請連結，把連結傳給同行的人，對方用 Google 帳號登入後就會加入這本帳。
          連結只對這本帳有效，沒有拿到連結的人看不到你們的費用。
        </p>
        <p>
          成員加入後就能記帳、也能被列為分攤對象。已經記過的費用不會因為新成員加入而重新分攤——
          誰參與哪一筆，是記帳當下選定的。
        </p>
      </Section>

      <Section title="三、記一筆費用">
        <p>每筆費用要填四件事：名稱、付款時間、金額、由誰付款。付款人預設是你自己，可以改成任何一位成員——
          幫別人代填也沒問題。備註可留空。
        </p>
        <p>
          接著選這筆要由誰分攤。預設「均攤」：勾選的成員平均分，除不盡的餘數會落在第一位成員身上，
          所以三個人分 100 元會是 33.34 / 33.33 / 33.33，總和永遠等於原金額，不會因為四捨五入而少掉一分。
        </p>
        <p>
          如果不是平均分——例如兩個人吃到飽、一個人只喝飲料——切到「自訂金額」逐一輸入，
          系統會即時顯示已分配與剩餘金額，湊不齊時不會讓你送出。
        </p>
      </Section>

      <Section title="四、外幣與匯率">
        <p>
          出國時費用是外幣計價的。帳本開啟「使用外幣記帳」後，選定幣別（日圓、韓元、美元、越南盾等），
          系統會自動帶入當下的即時匯率，你也可以手動改成信用卡帳單上的實際匯率。
        </p>
        <p>
          記帳時可以直接輸入日圓金額，畫面上同時顯示換算後的台幣。所有結算都以台幣為基準計算，
          外幣只是輸入與顯示的方便，不會產生第二套帳。改匯率會讓整本帳的台幣金額一起重算。
        </p>
        <p>
          海外刷卡的帳單匯率通常比即時匯率高約 1.5%（國外交易手續費），
          所以建帳時把匯率乘 1.015 最省事，之後不用再管。實際差多少，
          <Link href="/articles/japan-trip-split-example" className="text-accent hover:underline mx-1">
            日本行那篇
          </Link>
          有兩種匯率的對照表。
        </p>
      </Section>

      <Section title="五、分攤通知與還款確認">
        <p>
          費用送出後立刻計入結算，不需要任何人核准。別人把你列為分攤對象時，你會收到通知；
          覺得「這筆我沒吃到」「金額好像記錯了」，請記帳的人修改或刪除那一筆，結算會馬上跟著更新。
          誰新增、修改或刪除了什麼，都可以在帳本的操作紀錄裡查到。
        </p>
        <p>
          還款不一樣：對方記錄還款給你之後，要等你確認收到，這筆還款才會計入結算。確認過的還款不能再刪除。
        </p>
      </Section>

      <Section title="六、一鍵結算">
        <p>
          結算頁會先算出每個人的淨額（自己墊付的總額減掉自己該分攤的總額），再推導出「誰該轉給誰、轉多少」，
          並且盡量減少轉帳筆數——三個人互相欠來欠去，通常兩筆轉帳就能結清。
          演算法細節寫在<Link href="/settlement" className="text-accent hover:underline">結算原理</Link>。
        </p>
        <p>
          轉完帳後按「記錄我已付款」，這筆還款會以一筆結算紀錄寫回帳本，照結算頁的金額付完就會顯示結清，
          不需要手動刪掉任何費用。結算金額一律是整數元，不到 1 元的零頭留在帳上，不用另外付。
        </p>
      </Section>

      <Section title="七、即時同步與通知">
        <p>
          同一本帳裡有人新增費用，其他成員的畫面會即時更新，不用重新整理。
          開啟推播通知後，有人把你加進一筆帳、改了和你有關的金額或分攤、刪掉那筆帳、有還款要你確認，
          或整本帳全部結清時，會收到提醒。手機暫時沒有網路也沒關係，三天內連上就收得到。
          通知可以隨時在設定頁關掉。
        </p>
      </Section>

      <div className="border-t border-line pt-6 mt-10 text-sm text-ink-3">
        還有問題？看<Link href="/faq" className="text-accent hover:underline mx-1">常見問題</Link>
        或直接<Link href="/login" className="text-accent hover:underline mx-1">登入開一本帳試試</Link>。
      </div>
    </main>
  )
}
