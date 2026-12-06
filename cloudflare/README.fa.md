# takey-auth — بک‌اند ورود و ستاره و دیدگاه سایت «تا کی؟» (TaKey)

این Worker سایت را به GitHub وصل می‌کند تا مرورگر دیگر برای «ستاره‌دادن» و «ثبت دیدگاه» به `api.github.com` درخواست نفرستد. سایت همچنان روی GitHub Pages می‌ماند و Worker روی پلن رایگان `workers.dev` اجرا می‌شود؛ بدون VPS و بدون دیتابیس.

- سایت: `https://taakeey.github.io/` (ریشهٔ سایت سازمان؛ مخزن `TaaKeey/TaaKeey.github.io`).
- مخزن سایت قبلاً `Iran-ian/TaKey` بود و به سازمان `TaaKeey` منتقل شده است.

## چه چیزی کجا ذخیره می‌شود

- `GITHUB_CLIENT_SECRET` فقط به‌صورت Secret در Worker ذخیره می‌شود (`wrangler secret put`) و هرگز در کد یا مخزن نیست.
- توکن هر کاربر فقط در `localStorage` مرورگر خودش است و فقط برای همان کاربر استفاده می‌شود؛ Worker هیچ توکنی را ذخیره یا لاگ نمی‌کند.
- نام Worker: `takey-auth`، آدرس: `https://takey-auth.<subdomain>.workers.dev`.

## تنظیم GitHub App («GoldenRial Connect»)

App مورد استفاده: **GoldenRial Connect** — App ID `6032373`، Client ID `Iv23liIjGwQb13VXOHum`، صفحهٔ عمومی: https://github.com/apps/goldenrial-connect

اگر GitHub هنگام ورود می‌گوید «The redirect_uri is not associated with this application»، یعنی اپ دیگری صدا زده شده یا Callback URL در آن اپ ذخیره نشده است. آدرس Callback باید بایت‌به‌بایت همان `https://taakeey.github.io/auth/callback.html` در بخش «Identifying and authorizing users» باشد (پس از ذخیره، تاریخ `updated_at` اپ تغییر می‌کند).

در صفحهٔ App (Settings → Developer settings → GitHub Apps → GoldenRial Connect):

1. **User authorization callback URL**: `https://taakeey.github.io/auth/callback.html` (باید بایت‌به‌بایت همین باشد).
2. **Account permissions → Starring: Read and write**. (این مجوز «کاربر» است، نه مجوز مخزن؛ ستاره عملی روی حساب کاربر است.)
3. **Repository permissions → Issues: Read and write** و **Metadata: Read-only**.
4. **Expire user authorization tokens** را روشن کنید تا Refresh Token صادر شود (توکن دسترسی ۸ ساعت، Refresh Token ۶ ماه و با هر استفاده چرخشی).
5. **Device Flow** را خاموش بگذارید (طبق طراحی، از Device Flow استفاده نمی‌کنیم).
6. **نصب اپ روی مخزن** (یک‌بار، فقط توسط مالک): GitHub Apps → GoldenRial Connect → **Install App** → نصب روی `TaaKeey/TaaKeey.github.io`. بعد از این نصب، توکن خودِ هر کاربر واردشده Issue و دیدگاه می‌سازد و هیچ توکن دیگری لازم نیست. `TAKEY_BOT_TOKEN` فقط برای دیدگاهِ بدون ورود (مهمان) و پشتیبان است.

## استقرار

راه ساده (GitHub Actions): Secretهای `CLOUDFLARE_API_TOKEN`، `CLOUDFLARE_ACCOUNT_ID` و `GITHUB_CLIENT_SECRET` را در **Settings → Secrets and variables → Actions** مخزن بگذارید. workflow `deploy-worker.yml` با هر push روی `master` یا از تب Actions (Run workflow) اجرا می‌شود، Worker را Deploy می‌کند، Secret را ست می‌کند و آدرس Worker را خودکار در `apiBase` (`index.html` و `auth/callback.html`) می‌نویسد و کامیت می‌کند.

راه دستی:

```bash
cd cloudflare
npm install
npx wrangler deploy
npx wrangler secret put GITHUB_CLIENT_SECRET
```

سپس در `index.html` و `auth/callback.html` مقدار `apiBase` را از `https://takey-auth.SUBDOMAIN.workers.dev` به آدرس واقعی Worker تغییر دهید.

## API

| متد | مسیر | توضیح |
| --- | --- | --- |
| GET | `/health` | سلامت سرویس |
| GET | `/config` | Client ID، App ID، مخزن، Callback و عنوان Issue |
| POST | `/oauth/exchange` | تبدیل `code` + `code_verifier` (PKCE) به توکن‌ها |
| POST | `/oauth/refresh` | تمدید توکن با Refresh Token چرخشی |
| GET | `/api/me` | کاربر واردشده؛ هر حساب معتبر می‌تواند دیدگاه، پاسخ و پیشنهاد ثبت کند |
| GET | `/api/star` | وضعیت ستارهٔ همین کاربر |
| PUT | `/api/star` | ستاره‌دادن واقعی |
| DELETE | `/api/star` | برداشتن ستاره |
| GET | `/api/comments` | فهرست دیدگاه‌های سایت (Issue با عنوان مشخص) |
| POST | `/api/comments` | ثبت دیدگاه (حداکثر ۵۰۰ نویسه) |
| GET | `/api/comments/{number}` | پاسخ‌های یک دیدگاه |
| POST | `/api/comments/{number}/replies` | پاسخ به دیدگاه دیگران |
| GET | `/api/repo` | تعداد ستاره‌ها برای شمارندهٔ عمومی |
| GET | `/api/proposals` | فهرست پیشنهادهای باز (Issueهای «[مشارکت]») |
| GET | `/api/proposals/{number}` | متن کامل یک پیشنهاد |
| POST | `/api/proposals` | ثبت پیشنهاد جدید (نیازمند ورود، حداکثر ۲۰٬۰۰۰ نویسه) |
| POST | `/api/proposals/form` | نشانی فرم Issue پیش‌پر برای حالت بدون توکن سایت (نیازمند ورود) |
| POST | `/api/proposals/{number}/review` | تأیید یا رد پیشنهاد — فقط مالک (`GITHUB_OWNER_LOGIN`) |
| GET | `/api/roadmap` | فهرست بحث‌های رودمپ (Issueهای «[رودمپ]») با وضعیت |
| POST | `/api/roadmap/thread` | ساخت یا یافتن بحث یک مورد (نیازمند ورود؛ Issue با توکن خود کاربر) |
| POST | `/api/roadmap/{number}/state` | تأیید، رد، پیاده‌شده یا بازگشایی یک مورد — فقط مالک |

## ثبت پیشنهاد و دیدگاه با حساب خود کاربر (بدون توکن سایت)

نوشتن در مخزن همیشه با **توکن خودِ کاربر واردشده** انجام می‌شود تا GitHub آن را به نام همان حساب ثبت کند؛ به همین دلیل یک **GitHub App** داریم و فقط یک نصب یک‌باره لازم است:

1. در صفحهٔ اپ (Settings → Developer settings → GitHub Apps → GoldenRial Connect) بخش **Repository permissions → Issues: Read and write** روشن باشد.
2. مالک مخزن یک‌بار اپ را روی `TaaKeey/TaaKeey.github.io` نصب می‌کند (**Install App**). GitHub App دسترسی (`scope`) ندارد؛ دسترسی‌ها از تنظیمات خود اپ می‌آید و این نصب فقط یک‌بار لازم است، نه برای هر کاربر.
3. از آن پس هر کاربری که با GitHub وارد شود با توکن خودش پیشنهاد (Issue)، دیدگاه و پاسخ می‌سازد. `/config` مقدار `proposal_submit` را همیشه `in_page` برمی‌گرداند و `/api/me` برای هر توکن معتبر `can_comment: true` می‌دهد؛ کاربر به صفحهٔ GitHub فرستاده نمی‌شود.
4. `TAKEY_BOT_TOKEN` فقط برای دیدگاه/پاسخ **بدون ورود** (مهمان) و به‌عنوان پشتیبان است، نه برای ساخت پیشنهاد به نام سایت.

اگر نوشتن با توکن کاربر باز هم رد شود (مثلاً اپ نصب نشده باشد یا توکن دسترسی نوشتن نداشته باشد)، صفحه همان فرم Issue پیش‌پر را باز می‌کند تا کاربر «Submit new issue» را بزند.

## رودمپ و چک‌لیست

صفحهٔ `roadmap/` دو فهرست دارد: کارهای پیاده‌شده و کارهای آینده. هر مورد یک Issue با عنوان `[رودمپ] · <slug>` است و وضعیتش از برچسب‌ها خوانده می‌شود:

- `roadmap-approved` → تأییدشده (تیک می‌خورد و بعد پیاده می‌شود).
- `roadmap-rejected` → ردشده (Issue بسته می‌شود).
- `roadmap-done` → پیاده‌شده.
- بدون برچسب → در انتظار تصمیم.

هر کسی با حساب GitHub می‌تواند بحث را باز کند یا در آن بنویسد؛ تأیید/رد فقط با حساب مالک سایت (`GITHUB_OWNER_LOGIN`) است و در خود Issue ثبت می‌شود. پیدا کردن موارد بر اساس پیشوند عنوان انجام می‌شود، پس به ساختن برچسب وابسته نیست.

## مشارکت مردمی

سایت بخش `contribute/` دارد: هر کاربر GitHub یک صفحه، یک محتوای تحلیلی یا یک «پیشنهاد ویرایش» ثبت می‌کند. پیشنهاد به‌صورت Issue با عنوان `[مشارکت] <kind> · <slug>` در مخزن ساخته می‌شود و در نشانی `contribute/#/u/<login>/<slug>` پیش‌نمایش دارد.

- فقط مالک سایت می‌تواند پیشنهاد را تأیید کند؛ Worker با توکن کاربر بررسی می‌کند که login او `GITHUB_OWNER_LOGIN` (پیش‌فرض `Iran-ian`) باشد.
- تأیید یعنی افزودن برچسب `approved`؛ بعد از آن workflow `.github/workflows/apply-contribution.yml` صفحه را از Issue می‌سازد، `contribute/published.json` را به‌روز می‌کند و Issue را می‌بندد.
- «پیشنهاد ویرایش» به‌صورت `contribute/edits/<slug>.md` ذخیره می‌شود و به‌صورت دستی در صفحهٔ اصلی اعمال می‌شود.
- متن پیشنهادها با Markdown خوانده می‌شود و HTML آن‌ها همیشه escape می‌شود؛ هیچ HTML خامی اجرا نمی‌شود.
- تأیید با توکن خود مالک انجام می‌شود (برچسب `approved` و بستن Issue)؛ `TAKEY_BOT_TOKEN` فقط جایگزین است و برای دیدگاه بدون ورود هم استفاده می‌شود.
- برچسب `approved` باید با توکن کاربر (PAT) زده شود تا رویداد `issues.labeled` روی GitHub Actions اجرا شود؛ رویدادهایی که با `GITHUB_TOKEN` ساخته شوند workflow دیگری را اجرا نمی‌کنند.
- نام مالک با `GITHUB_OWNER_LOGIN` تعیین می‌شود و اکنون صریحاً `Iran-ian` است؛ مخزن در سازمان `TaaKeey` قرار دارد (`GITHUB_REPO_OWNER` / `GITHUB_REPO_NAME`).

## امنیت

- CORS فقط `https://taakeey.github.io` را مجاز می‌کند؛ Origin دیگر ۴۰۳ می‌گیرد.
- ورودی‌ها اعتبارسنجی می‌شوند: الگوی `code`، `code_verifier`، `refresh_token`، شمارهٔ Issue و طول دیدگاه.
- توکن‌ها در URL یا لاگ قرار نمی‌گیرند؛ خروجی Worker هرگز `client_secret` را برنمی‌گرداند.
- داده‌ها در سایت با `textContent` نمایش داده می‌شوند، نه `innerHTML`.
- محدودیت نرخ ساده برای مسیرهای نوشتن (هر IP در هر دقیقه) برای کم‌کردن سوءاستفاده.
