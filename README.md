# Video Downloader Telegram Bot

بوت تيليجرام لتحميل الفيديوهات من جميع المنصات الكبرى، مع لوحة تحكم إدارية.

## المميزات

- **تحميل فيديو** من YouTube, TikTok, Instagram, Facebook, Twitter/X
- **استخراج الصوت** بصيغة MP3
- **اختيار الجودة** 360p / 720p / 1080p / Audio
- **نظام Proxy** للمحتوى المقيّد
- **نظام Cookies** لكل منصة
- **Retry logic** — Direct → Proxy → Proxy+Cookies
- **Rate Limiting** — حماية من الاستخدام المكثف
- **ALLOWED_USER_IDS** — تقييد المستخدمين
- **لوحة تحكم Admin** — إحصائيات وسجل التحميلات

## الأوامر

| الأمر | الوصف |
|-------|-------|
| `/start` | رسالة الترحيب |
| `/help` | دليل الاستخدام |
| `/download <رابط>` | تحميل فيديو مع اختيار الجودة |
| `/audio <رابط>` | تحميل صوت MP3 مباشرة |

أو أرسل الرابط مباشرة وستظهر أزرار اختيار الجودة.

## إعداد المتغيرات البيئية

```env
TELEGRAM_BOT_TOKEN=توكن_البوت_هنا
ALLOWED_USER_IDS=123456789,987654321
ADMIN_PASSWORD=كلمة_مرور_لوحة_التحكم
SESSION_SECRET=كلمة_عشوائية
PORT=5000

# اختياري
PROXY_URL=http://user:pass@host:port
COOKIES_DIR=cookies/
```

## هيكل المشروع

```
├── index.js          — نقطة البداية
├── bot.js            — منطق البوت والأوامر
├── downloader.js     — محرك yt-dlp (تحميل + retry + ضغط)
├── db.js             — SQLite (سجل التحميلات + إحصائيات)
├── server.js         — لوحة التحكم (Express)
├── rateLimiter.js    — حماية Rate Limiting
├── cookies/          — ملفات Cookies لكل منصة
│   ├── youtube.txt
│   ├── tiktok.txt
│   ├── instagram.txt
│   └── facebook.txt
├── temp/             — ملفات مؤقتة (تُحذف بعد الإرسال)
└── views/            — قوالب EJS للوحة التحكم
```

## إضافة Cookies

لإضافة cookies لمنصة معينة:
1. ثبّت إضافة "Get cookies.txt LOCALLY" في المتصفح
2. سجّل دخولك في المنصة
3. صدّر الـ cookies بصيغة Netscape
4. ضعها في الملف المناسب داخل مجلد `cookies/`

## التشغيل

```bash
node index.js
```

لوحة التحكم متاحة على `/admin`

## النشر على Railway / Render

لتحضير المشروع للنشر على منصة Railway أو Render:

1. **إنشاء قاعدة بيانات وملفات التكوين:**
   - قم بنسخ ملف `.env.example` إلى `.env` وأضف توكن البوت ومعرفات المشرفين وباقي الإعدادات.
   - احرص على تعيين `USE_WEBHOOK=true` وتحديد `WEBHOOK_URL` ليكون الرابط العام (HTTPS) لنقطة نهاية `/webhook` في تطبيقك.
   - في حال الرغبة بترك البوت على وضع polling يمكنك ترك `USE_WEBHOOK=false`.

2. **استخدام Dockerfile للنشر:**
   - هذا المشروع يتضمن ملف `Dockerfile` جاهز يثبت `yt‑dlp` و `ffmpeg` ويشغل البوت.
   - في منصة Railway: أنشئ خدمة جديدة واختر “Deploy from GitHub” أو ارفع الكود، ستتعرف Railway على ملف Dockerfile تلقائياً. عين المتغيرات البيئية في تبويب Settings.
   - في منصة Render: أنشئ Web Service جديدة من المستودع وحدد Port بنفس قيمة المتغير `PORT` (افتراضياً 5000). ستستخدم Render ملف Dockerfile أيضاً.

3. **تعيين متغيرات البيئة:**
   - `TELEGRAM_BOT_TOKEN` : توكن البوت الرئيسي.
   - `ADMIN_PASSWORD` : كلمة مرور لوحة التحكم.
   - `SESSION_SECRET` : مفتاح عشوائي لجلسات الويب.
   - `ADMIN_IDS` : معرفات مستخدمي تيليجرام الذين لديهم صلاحيات مشرف.
   - `ALLOWED_USER_IDS` : المعرفات المسموح لها استخدام البوت (اختياري).
   - `USE_WEBHOOK` و `WEBHOOK_URL` : لتفعيل نمط الويب هوك.
   - `PROXY_URL` وملفات الـ Cookies حسب الحاجة.

4. **تشغيل محلياً للتجربة:**
   ```bash
   npm install
   node index.js
   ```
   سيفتح البوت على وضع polling ويتوفر السيرفر على `http://localhost:5000` ويمكن الوصول للوحة التحكم من `http://localhost:5000/admin`.

باتباع هذه الخطوات سيكون البوت جاهزاً للعمل بثبات على منصات الاستضافة الاحترافية دون الحاجة إلى حلول مؤقتة كـ “self‑ping”.
