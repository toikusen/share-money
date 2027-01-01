import type { Metadata } from 'next'
import Link from 'next/link'
import { CONTACT_EMAIL, REPORTS_WITHIN } from '@/lib/site'
import { REMOVE_FROM_APPLE } from '@/lib/utils/apple-left'

export const metadata: Metadata = {
  title: '隱私政策 | ShareMoney',
  description: 'ShareMoney 分帳工具的隱私政策與帳號刪除說明',
  alternates: { canonical: '/privacy' },
}

const UPDATED_AT = '2027-01-01'

function Section({ title, id, children }: { title: string; id?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="mb-7">
      <h2 className="text-base font-bold text-ink mb-2">{title}</h2>
      <div className="text-sm text-ink-2 leading-relaxed flex flex-col gap-2">{children}</div>
    </section>
  )
}

export default function PrivacyPage() {
  return (
    <main className="max-w-2xl mx-auto px-5 py-10">
      <h1 className="text-xl font-bold text-ink mb-1">ShareMoney 隱私政策</h1>
      <p className="text-xs text-ink-3 mb-8">最後更新：{UPDATED_AT}</p>

      <Section title="我們是誰">
        <p>
          ShareMoney 是一個分帳工具，協助你與其他成員記錄共同費用並結算分帳。本政策說明我們如何蒐集、使用與保護你的資料。
        </p>
      </Section>

      <Section title="我們蒐集的資料">
        <ul className="list-disc pl-5 flex flex-col gap-1.5">
          <li>
            <strong className="text-ink">帳號資訊（Google）</strong>：你以 Google 帳號登入時提供的電子郵件地址、顯示名稱與頭像。
          </li>
          <li>
            <strong className="text-ink">帳號資訊（Apple，只在 iPhone App）</strong>：你用 Apple 登入或連結 Apple 時，Apple 給我們的使用者代碼、電子郵件地址和姓名。你選「隱藏我的電子郵件」的話，我們只會拿到 Apple 產生的轉寄信箱，看不到你真正的信箱。姓名只在你的帳號還沒有名字時用來當顯示名稱，之後可以在設定裡改。Apple 不會給我們頭像。
          </li>
          <li>
            <strong className="text-ink">Apple 的授權憑證</strong>：用 Apple 登入或連結後，我們會加密保存一份 Apple 發的憑證，只用來在你刪除帳號時向 Apple 撤銷授權。其他使用者看不到，也不會拿來做別的事。
          </li>
          <li>
            <strong className="text-ink">大頭貼（選填）</strong>：預設使用你的 Google 頭像，你可以改成自己上傳的照片或文字頭像；帳本建立者和他指定的管理者也可以替沒有帳號的臨時成員放照片。照片在你的裝置上裁切縮小後才上傳，不含拍攝地點等資訊。只有同帳本成員看得到，換掉或刪除帳號時會一併刪除。
          </li>
          <li>
            <strong className="text-ink">你輸入的內容</strong>：帳本名稱、費用紀錄、分帳明細與相關備註。
          </li>
          <li>
            <strong className="text-ink">推播訂閱資訊</strong>：若你開啟通知，我們會儲存瀏覽器產生的推播訂閱端點，用於傳送費用相關通知。
          </li>
          <li>
            <strong className="text-ink">手機識別碼（只在 iPhone App）</strong>：你在 iPhone 允許通知後，我們會儲存 Apple 給這支手機的推播代碼、App 版本和儲存時間，只用來傳送通知。這不是廣告識別碼。通知經過 Apple 傳送，手機上的通知不會寫出名字、金額或你們輸入的內容。登出或刪除帳號時會刪除；登出時手機沒有連上網路的話，會等連上後再刪。
          </li>
          <li>
            <strong className="text-ink">收款帳戶（選填）</strong>：你可以在設定中儲存銀行代碼、帳號與戶名，僅用於在結算時向與你同帳本的成員顯示收款方式，方便對方轉帳給你。此資料只有同帳本成員可見，可隨時在設定中刪除；刪除帳號時也會一併永久刪除。我們不會蒐集網路銀行帳號密碼、OTP 或金融卡資訊。
          </li>
          <li>
            <strong className="text-ink">檢舉</strong>：有人檢舉時，我們會記下是誰檢舉、檢舉了哪一項，以及那一項當時的文字（名稱、標題或備註），不含金額和收款帳戶。檢舉成員時，還會記下對方當時用的是哪一種頭像和照片編號，不會另存照片。檢舉後，那一項會對檢舉的人收起來，所以我們也會記下現在還有沒有收起。
          </li>
          <li>
            <strong className="text-ink">封鎖</strong>：你封鎖別人時，我們會記下你封鎖了誰、什麼時候封鎖，並同時送出一筆檢舉，不會告訴對方。解除封鎖或刪除你的帳號時，這筆紀錄就會刪除。
          </li>
        </ul>
        <p>
          我們自己不蒐集精確位置、通訊錄或廣告識別碼，也沒有在服務中安裝分析工具。
          目前全站未載入第三方廣告；未來若啟用，相關資料處理原則見下方「第三方廣告」一節。
        </p>
      </Section>

      <Section title="資料的使用方式">
        <ul className="list-disc pl-5 flex flex-col gap-1.5">
          <li>提供分帳功能：向同一帳本的成員顯示你的名稱、頭像與費用紀錄。</li>
          <li>傳送通知：在有新費用或分帳變動時推播提醒（可隨時在設定中關閉）。</li>
          <li>iPhone App 的通知可以在 iPhone 的「設定」關閉。</li>
          <li>防止不當內容：名稱、費用名稱和備註存檔前會自動比對不當字詞。有人檢舉時，我們會查看被檢舉的內容，並在{REPORTS_WITHIN}處理；不會告訴對方是誰檢舉的。</li>
          <li>收起你不想看的內容：你封鎖的人和檢舉過的內容會對你收起來。只要還有收起的，你收到的通知就不會顯示名字和內容。可以到「設定」改回來。</li>
          <li>我們不會將你的資料出售或提供給第三方作行銷用途。</li>
        </ul>
      </Section>

      <Section title="資料儲存與委託處理">
        <p>
          資料儲存於 Supabase（資料庫與登入驗證）並透過 Cloudflare 提供服務。登入由 Google 或 Apple 驗證（Apple 登入只在 iPhone App），我們不會取得或儲存你的 Google 或 Apple 密碼。
          iPhone App 另外有信箱和密碼登入，只給已經有這種帳號的人用，由 Supabase 驗證。
        </p>
        <p>
          iPhone App 的 Google 登入使用 Google 提供的元件。Google 說明這個元件會處理姓名、電子郵件、電話號碼、大概位置、裝置識別碼和使用情形等資料。
          我們只會從中拿到登入所需的電子郵件、姓名和頭像，其他資料由 Google 依{' '}
          <a href="https://policies.google.com/privacy" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">Google 隱私權政策</a>處理。
        </p>
      </Section>

      <Section title="存在 iPhone 上的資料" id="on-the-phone">
        <p>為了讓你沒有網路時也看得到上次的帳，iPhone App 會在手機上存一份：</p>
        <ul className="list-disc pl-5 flex flex-col gap-1.5">
          <li>帳本清單，和最近打開的 10 本帳本（包含成員名稱、費用、備註和結算）。</li>
          <li>從上次連線讀取算起，最多看 7 天。超過就不再顯示，之後連上網路讀取帳本時會清掉。</li>
          <li>登出、登入失效或換人登入時，全部清掉。你在 App 記帳或改帳時，會先清掉受影響的帳本，再重新讀取。</li>
          <li>手機有設密碼的話，鎖住時讀不到這些檔案。它們也不會放進 iPhone 的備份。</li>
        </ul>
        <p>
          手機一直沒有連上網路時，我們沒辦法清掉上面的資料。所以你在別的裝置刪除帳號，或被移出帳本後，那支手機最多還可能看到 7 天。
        </p>
        <p>
          登入資料存在 iPhone 的鑰匙圈，登出時會刪除。還沒處理完的邀請連結，和送出後沒有收到回應的內容，也會暫時留在 App 裡。
        </p>
      </Section>

      <Section title="第三方廣告" id="advertising">
        <p>
          ShareMoney 未來可能透過 Google AdSense 在公開的文章與教學頁面顯示廣告，
          <strong className="text-ink">目前尚未載入廣告程式，也不會因廣告設定 Cookie</strong>。
          登入、邀請、錯誤、法律文件與登入後帳本不放廣告。
        </p>
        <p>未來啟用第三方廣告時，可能涉及以下資料處理：</p>
        <ul className="list-disc pl-5 flex flex-col gap-1.5">
          <li>
            Google 等第三方供應商會使用 Cookie，根據你先前造訪本網站或其他網站的紀錄放送廣告。
          </li>
          <li>
            使用廣告 Cookie 可讓 Google 及其合作夥伴根據你造訪本網站與網路上其他網站的情況放送廣告。
          </li>
          <li>
            我們<strong className="text-ink">不會</strong>把你的帳號資訊、帳本名稱或費用內容傳送給廣告商，
            也不會用你的帳目資料做廣告鎖定。
          </li>
        </ul>
        <p>
          你可以前往{' '}
          <a href="https://www.google.com/settings/ads" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
            Google 廣告設定
          </a>{' '}
          管理個人化廣告，或到{' '}
          <a href="https://www.aboutads.info/choices/" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
            aboutads.info
          </a>{' '}
          管理第三方供應商的 Cookie。
        </p>
        <p>
          Google 如何在合作夥伴網站使用資料，說明於{' '}
          <a href="https://policies.google.com/technologies/partner-sites" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
            policies.google.com/technologies/partner-sites
          </a>。
        </p>
      </Section>

      <Section title="資料保留與刪除" id="account-deletion">
        <p>
          你可以隨時刪除帳號：在 app 內前往「<strong className="text-ink">設定 → 危險區域 → 刪除帳號</strong>」，確認後立即生效。
        </p>
        <p>刪除帳號時：</p>
        <ul className="list-disc pl-5 flex flex-col gap-1.5">
          <li>你的登入帳號、電子郵件、顯示名稱、頭像、收款帳戶、推播訂閱、手機識別碼和你的封鎖名單會被永久刪除。</li>
          <li>
            你在共同帳本中的費用與分帳紀錄屬於帳本成員共有，會以匿名形式（顯示為「已刪除使用者」）保留，讓其他成員仍能正確結算；這些紀錄不再連到你的名字或登入帳號；你或其他成員自己寫在費用名稱和備註裡的文字會照原樣留著。
          </li>
        </ul>
        <p>
          你的帳號用過 Apple 登入的話，我們會先請 Apple 撤銷授權，再刪除帳號；我們保存的 Apple 憑證會跟著登入帳號一起刪除。
          Apple 沒有確認撤銷時，帳號會先留著，畫面會請你再試一次；你也可以選擇還是要刪除，再自己移除授權：{REMOVE_FROM_APPLE}
        </p>
        <p>
          檢舉處理完滿 90 天後，我們留下的當時文字會在下一次有人檢舉，或我們查看檢舉時刪除。
          檢舉的其他紀錄（誰檢舉、哪一項、當時的帳本和成員名稱）會留著，刪除帳號後也是。
        </p>
        <p>
          若無法登入 app，也可來信 <a href={`mailto:${CONTACT_EMAIL}`} className="underline underline-offset-2">{CONTACT_EMAIL}</a> 申請刪除帳號與資料。
        </p>
      </Section>

      <Section title="兒童隱私">
        <p>本服務不以未滿 13 歲兒童為對象，我們不會刻意蒐集兒童的個人資料。</p>
      </Section>

      <Section title="政策變更">
        <p>本政策如有重大變更，會更新本頁面並修改上方的「最後更新」日期。</p>
      </Section>

      <Section title="聯絡我們">
        <p>
          對本政策或你的資料有任何疑問，請來信{' '}
          <a href={`mailto:${CONTACT_EMAIL}`} className="underline underline-offset-2">{CONTACT_EMAIL}</a>。
        </p>
      </Section>

      <div className="border-t border-line pt-6 mt-10 text-sm text-ink-3">
        另請參閱<Link href="/terms" className="text-accent hover:underline mx-1">服務條款</Link>
        與<Link href="/about" className="text-accent hover:underline mx-1">關於我們</Link>。
      </div>
    </main>
  )
}
