# تقرير التدقيق والقياس المرجعي — المرحلة 0 (Phase 0 Audit)
**المشروع:** دمج نظام التحكم الصوتي الكامل داخل JARVIS V2  
**التاريخ:** 2026-12-08  
**الحالة:** مكتمل — تدقيق للقراءة فقط (**0 تعديلات** على الكود المصدري أو إعدادات النظام)  
**المرجع:** [voice-control-integration-plan.md](./voice-control-integration-plan.md)

---

## 1. ملخص تنفيذي لأهم الاكتشافات الحرجة

كشف الفحص الفعلي على جهاز المستخدم ومستودع **JARVIS V2** عن **6 حقائق هندسية حاسمة** لم تكن ظاهرة قبل التدقيق وتؤثر مباشرةً في تصميم المراحل 1–5:

1. **إدخال Wayland عبر `roamies-input` (`libei`) يعمل أصلاً على KDE Plasma 6 بدون `ydotool`:** أرجع الفحص الفعلي `backend: "libei", eis: true, portalVersion: 2, ok: true`، بينما `ydotool` و`wtype` و`xdotool` غير مثبّتة أصلاً.
2. **ثغرة حرجة في `AT-SPI2` على KDE Plasma 6 (وإيجابية كاذبة في `--doctor`):** خاصية الجلسة الفعلية `org.a11y.Status.IsEnabled` قيمتها **`false`** حالياً، ما جعل `atspi-adapter.mjs` يرى **نافذة واحدة فقط** (`xwaylandvideobridge`) و4 خدمات Qt نظامية، رغم أن `--doctor` أعطى `PASS` كاذباً لأنه يفحص `gsettings` الخاص بـ GNOME فقط. وبسبب ذلك فإن `checkLinuxInputTarget()` في `safety.mjs` سيفشل مغلقاً (`BLOCK: can't tell which app has focus`) حتى تُفعّل إتاحة KDE أو يُضاف مسار بديل لقراءة النافذة النشطة من KWin.
3. **قرار محرك STT المحلي محسوم عملياً لصالح Rust (`roamies-voice`):** الجهاز يعمل بـ **7.6 GiB RAM** (المتاح الفعلي ~**1.09 GiB** فقط مع **6.49 GiB Swap** مستهلكة)، ومعالج ثنائي النواة (`i7-7500U`، يدعم `AVX2`/`FMA`/`F16C`)، وبيئة **Python 3.15.2** خالية تماماً من أي مكتبة STT/ML (`faster_whisper`, `ctranslate2`, `onnxruntime`, `torch`, `silero_vad`, `whisper` كلها غير مثبّتة)، بينما Rust (`cargo 1.100.1`) يبني بالفعل `roamies-voice` (26 MB) مع ONNX Runtime (`ort`) عبر `parakeet-rs`.
4. **الميكروفون الافتراضي سماعة Bluetooth (`Pro 10s` عبر PipeWire):** الاستماع عبر `roamies-voice` يعمل بـ PipeWire مباشرةً (`mic_allowed: true`)، لكن فتح/إغلاق قناة التسجيل على `bluez_input` يبدّل ملف Bluetooth بين `A2DP` و`HSP/HFP`، ما يوجب إدارة واعية لدورات فتح/إغلاق الميكروفون وعدم إبقاء التقاط دائم في وضع `SLEEP`.
5. **نموذج `Parakeet` غير منزّل حالياً، ويُحمَّل بشكل دائم عند البدء:** مجلد `~/.gg/sidekick/models/` غير موجود، وفي `voice-win/src/main.rs` يُحمَّل النموذج فور تشغيل `spawn_engine` دون أي آلية تفريغ عند الخمول (`idle unload`).
6. **فجوات عربية وأمنية جاهزة للإصلاح في `Agent Core` و`safety.mjs`:**
   * `agentcore/intent.mjs` يعتمد تعابير نمطية **إنجليزية فقط** ولا يتعرّف على الأوامر أو كلمات الخطر العربية.
   * `RISKY_CLICK` في `safety.mjs` (السطر 82) يدعم 11 لغة لكنه **يخلو تماماً من العربية** (`حذف`، `دفع`، `شراء`، `إرسال`، `تسجيل الخروج`، `نشر`).
   * `LINUX_HANDS_OFF` في `safety.mjs` (الأسطر 465–474) **يحظر صراحةً النقر والكتابة داخل جميع الطرفيات** (`konsole`, `gnome-terminal`, `kitty`, `alacritty`, ...)؛ لذا يجب أن يمر التفاعل الصوتي مع الطرفية عبر أدوات منظّمة ومعتمدة داخل `Agent Core` لا عبر حقن مفاتيح في `Konsole`. كما يفتقر `LINUX_HANDS_OFF` حالياً إلى بعض نوافذ KDE الحساسة (`kwalletmanager`, `polkit-kde-authentication-agent-1`).

---

## 2. القياس المرجعي للعتاد وبيئة التشغيل

| البند | القيمة المُقاسة فعلياً | الأثر الهندسي |
| :--- | :--- | :--- |
| **النظام والواجهة** | `Fedora Linux 45 (KDE Plasma Desktop Edition)` — `XDG_CURRENT_DESKTOP=KDE`, `XDG_SESSION_TYPE=wayland`, `WAYLAND_DISPLAY=wayland-1` | الأولوية لـ **KWin / XDG Portals**؛ تجاهل `wtype` و`hyprctl` كمسار أساسي |
| **المعالج (CPU)** | `Intel Core i7-7500U @ 2.70GHz` — **2 Cores / 4 Threads** (`AVX2`, `FMA`, `F16C`) | تشغيل نماذج STT صغيرة/كمّية (`int8`/`q4`) بـ 2–3 خيوط كحد أقصى لعدم خنق الواجهة |
| **الذاكرة (RAM / Swap)** | الإجمالي `7,799 MiB` — المستخدم `6,707 MiB` — **المتاح `1,092 MiB`** — Swap مستخدم `6,493 / 7,798 MiB` | **حرج:** فرض تفريغ تلقائي عند الخمول وحصرية مطلقة لنموذج واحد (سقف ≤ 350–500 MiB نشط، ≤ 30 MiB خمول) |
| **أكبر العمليات المستهلكة للذاكرة** | `brave` (عدة عمليات ~1.0 GiB)، `antigravity` (~383 MiB)، `language_server` (~233 MiB)، `plasmashell` (~211 MiB)، `freebuff` (~335 MiB)، `kilo` (~188 MiB) | النظام يعمل تحت ضغط ذاكرة حقيقي أثناء التطوير |
| **بيئات التشغيل** | `Node.js v22.23.1` • `Cargo 1.100.1` • `Python 3.15.2` (دون أي حزم STT/ML) | البناء بـ Rust + Node.js بدون Python يزيل مخاطر توافق wheels على Python 3.15 ويحفظ RAM |
| **الثنائيات المبنية حالياً** | `roamies-voice` (26.3 MB)، `roamies-input` (5.5 MB)، `roamies-screen` (2.8 MB)، `jarvis_v2` release (11.4 MB) | البنية التحتية للثنائيات الجانبية جاهزة ومبنية محلياً |

---

## 3. نتائج الفحوصات التشخيصية المباشرة (KDE Plasma Wayland)

### 3.1 فحص `node showcase/tauri/sidecar/computer-control/index.mjs --doctor`
* `PASS`: `AT-SPI accessibility enabled` *(تحذير: فحص GNOME `gsettings` فقط — انظر 3.4)*
* `PASS`: `AT-SPI bus reachable`
* `PASS`: `input helper installed (roamies-input)`
* `PASS`: `RemoteDesktop portal (libei input)`
* `PASS`: `Screenshot portal answers (org.freedesktop.portal.Screenshot)`
* `PASS`: `/dev/uinput writable`، `DBUS_SESSION_BUS_ADDRESS set`، `XDG_RUNTIME_DIR set`
* `FAIL` (اختياريات/احتياطيات غير مثبّتة): `ydotool`، `ydotoold`، `tesseract`، `tesseract eng`
* **خطأ برمجي مُكتشف في `--doctor`:** أبلغ عن `PASS: tesseract ara language data` رغم أن `tesseract` نفسه غير مثبّت (`FAIL`)، كما لم يفحص `org.a11y.Status.IsEnabled` على KDE.

### 3.2 فحص `roamies-input probe`
```json
{
  "backend": "libei",
  "deviceTypes": "keyboard,pointer,touchscreen",
  "eis": true,
  "ok": true,
  "portalVersion": 2,
  "socket": false,
  "text": null,
  "token": false
}
```
* المسار الأساسي **جاهز بالكامل** (`portalVersion: 2`, `eis: true`).
* `token: false` متوقعة قبل أول موافقة مستخدم على نافذة البوابة؛ `text: null` تعني أن الكتابة العربية ينبغي أن تفضّل `AT-SPI EditableText` (`linux_set_text`) كلما توفر.

### 3.3 فحص `roamies-voice --devices`
* **المضيف الصوتي:** `PipeWire` (`capture: "pipewire"`, `mic_allowed: true`).
* **المدخلات المتاحة:**
  1. `bluez_input.41:42:EF:AB:FC:2C` — `Pro 10s` *(الافتراضي حالياً — Bluetooth)*
  2. `alsa_input.pci-0000_00_1f.3.analog-stereo` — `Built-in Audio Analog Stereo`
  3. قنوات Monitor (يجب عدم اختيارها كميكروفون افتراضي).

### 3.4 فحص `AT-SPI2` الحي و`busctl` على KDE Plasma 6
* أمر `busctl --user get-property org.a11y.Bus /org/a11y/bus org.a11y.Status IsEnabled` أرجع: **`b false`**.
* استعلام `atspi-adapter.mjs` (`getApplicationList()` / `getWindowList()`) أرجع **4 تطبيقات نظام Qt 6.11.2 فقط** (`xembedsniproxy`, `gmenudbusmenuproxy`, `kaccess`, `xwaylandvideobridge`) و**نافذة واحدة** (`winCount: 1`).
* **الاستنتاج:** يجب في المرحلة 2:
  1. تصحيح `--doctor` لفحص `org.a11y.Status.IsEnabled` وإرشاد المستخدم لتفعيل الإتاحة في KDE Plasma (`System Settings → Accessibility` أو `busctl` / `QT_ACCESSIBILITY=1`).
  2. بناء بديل لقراءة النافذة النشطة على KDE/KWin والاعتماد القوي على `Click-Hints` و`3×3 Grid` وPlaywright عند غياب شجرة `AT-SPI2`.

---

## 4. تدقيق مسارات الكود ونقاط الدمج الفعلية

| المجال | الملف والأسطر الفعلية | الوضع الحالي | ما يجب تغييره في المراحل 1–4 |
| :--- | :--- | :--- | :--- |
| **دورة حياة `roamies-voice`** | `src-tauri/src/voice.rs` (L31–138, L295–367) | يشغّل الثنائي بـ `--chord`, `--model`, `--mic`, `--take-audio`, `--test-audio` ويعيد تشغيله حتى 3 مرات؛ يعيد توجيه `stream_chunk`/`partial`/`final`/`state`/`level` | تمرير أوامر جديدة (`mode`, `unload`, `set_model`, `tts_speaking`) وتمرير حالة الثقة واللغة إلى `Voice HUD` |
| **محرك الصوت وVAD وLive Call** | `src-tauri/voice-win/src/main.rs` (L84–136, L158–201, L482–505, L672–740) | `streaming: bool` معزول بالفعل عن الإملاء (`stream_start`/`stream_stop` يوقفه ويحرر الميكروفون)؛ لكن `spawn_engine` يحمّل Parakeet فوراً وبلا تفريغ، ويعتمد عتبة مستوى `SPEECH_LEVEL = 0.15` بدلاً من VAD | استبدال التحميل الفوري بتحميل عند الطلب + مؤقّت تفريغ (`idle unload`)؛ دمج Silero VAD (ONNX) + Whisper كمّي عربي/إنجليزي بوابة هلوسات |
| **تنزيل النماذج وSTT السحابي** | `sidecar/voicemodel.mjs` (L11–113)، `sidecar/stt.mjs` (L15–60)، `sidecar/sidekick.mjs` (L2542–2597) | `voicemodel.mjs` يدعم استئناف التنزيل و`SHA-256` لـ Parakeet فقط؛ `sidekick.mjs` يرسل النص مباشرة لـ `onSpoken(text, area)` أو `hearInCloud()` | توسعة `voicemodel.mjs` لتعريف كتالوج نماذج (Whisper كمّي ثنائي اللغة افتراضياً + Parakeet اختياري حصري)؛ إدخال حارس الأوضاع (`SLEEP`/`COMMAND`/`DICTATION`) قبل `onSpoken` |
| **الصدى والتعايش مع Live Call وTTS** | `sidecar/live/index.mjs` (L14)، `sidecar/live/audio-bridge.mjs`، `sidecar/sidekick.mjs` (L469–471) | يوجد `detectLinuxAec` ومثبّط يمنع TTS العادي أثناء `liveController.isActive()` | إضافة إشارة `tts_speaking` إلى `roamies-voice` لتعليق الالتقاط التنفيذي أثناء نطق TTS (أو Barge-in مضبوط)، والتحقق من `liveController.isActive()` قبل أي أمر صوتي |
| **الموجّه السريع والأمان** | `sidecar/agentcore/intent.mjs` (L5–51)، `sidecar/safety.mjs` (L82–88, L465–492)، `sidecar/agentcore/permissions.mjs` (L62–109)، `approval-channel.mjs` (L39–120) | `intent.mjs` إنجليزي فقط؛ `RISKY_CLICK` بلا مصطلحات عربية؛ `LINUX_HANDS_OFF` يمنع جميع الطرفيات؛ `permissions.mjs` جاهز ببصمة `SHA-256` و`TTL=60s` | دعم العربية والمصطلحات البرمجية في `intent.mjs` مع مسار حتمي يمر بـ `router`/`safety`/`executor`؛ إضافة العربية لـ `RISKY_CLICK` وKDE لـ `LINUX_HANDS_OFF`؛ إضافة رمز تأكيد ديناميكي + ربط سياق النافذة بـ `approvalContext` |
| **واجهة Overlay ونقرات XWayland** | `showcase/roamies/host.js` (L3–100, L497–562)، `src-tauri/src/linux.rs` | `refreshHitRects()` تجمع مستطيلات البطاقات و`liveCallRect()` وترسلها عبر `invoke('set_hit_rects', { rects })` | إضافة `voiceHudRect()` و`actionToastRect()` إلى `refreshHitRects()`، وإبقاء `Click-Hints` و`3×3 Grid` في وضع `click-through` بالكامل |

---

## 5. نتائج حزمة الاختبارات المرجعية (Baseline)

تم تشغيل جميع الاختبارات القائمة دون أي تعديل في المصدر:

| الحزمة | الأمر | النتيجة |
| :--- | :--- | :--- |
| **Sidecar (80 ملف اختبار)** | `cd showcase/tauri/sidecar && npm test` | **PASS (Exit 0)** — جميع الاختبارات ناجحة (بما فيها `safety`, `agentcore`, `permissions`, `agentapproval`, `hitrects`, `atspi-adapter`, `libei-backend`, `stt`, `voicearabic`, `live-*`) |
| **Rust Voice Helper** | `cd showcase/tauri/src-tauri/voice-win && cargo test` | **PASS — 26/26** (بما فيها اختبار الحصرية `stream_mode_is_mutually_exclusive_with_dictation_and_releases_mic_on_stop`) |
| **Rust Linux Input Helper** | `cd showcase/tauri/src-tauri/input-linux && cargo test` | **PASS — 5/5** |

---

## 6. مصفوفة المخاطر والقرارات المحسومة قبل المرحلة 1

| الخطر المكتشف | الخطورة | التخفيف المعتمد |
| :--- | :---: | :--- |
| **استنفاد الذاكرة (7.6 GiB RAM / 1.09 GiB متاح)** | **عالية** | اعتماد Rust المدمج داخل `roamies-voice` (لا Python runtime)، نموذج Whisper كمّي واحد (`q4`/`int8`)، تحميل عند الطلب وتفريغ بعد 60–120 ثانية خمول |
| **`org.a11y.Status.IsEnabled = false` على KDE 6** | **عالية** | إصلاح `--doctor`، إرشاد تفعيل إتاحة KDE، إضافة KWin fallback للنافذة النشطة، وتفعيل `Click-Hints` + `3×3 Grid` كبديل من الدرجة الأولى |
| **تبديل Bluetooth HFP/A2DP (`Pro 10s`)** | **متوسطة** | عدم إبقاء الميكروفون مفتوحاً في `SLEEP`؛ استخدام `--talk` / Push-to-Talk افتراضياً وإتاحة اختيار الميكروفون المدمج كبديل سريع |
| **حظر `Konsole` في `LINUX_HANDS_OFF`** | **متوسطة** | الحفاظ على الحظر الأمني لـ GUI typing في الطرفيات؛ توجيه الأوامر الطرفية الصوتية عبر أدوات `Agent Core` المعتمدة والموافقة الصريحة |
| **غياب العربية في `RISKY_CLICK` و`intent.mjs`** | **عالية** | إضافة الكلمات العربية الحساسة في `safety.mjs` و`intent.mjs` مع اختبارات وحدة إلزامية في `safety.test.mjs` و`agentcore.test.mjs` |

---

## 7. خلاصة الجاهزية للانتقال إلى المرحلة 1

* **بوابة المرحلة 0 مُجتازة بالكامل:** لا تعديلات في الكود، جميع الاختبارات المرجعية خضراء (`80/80` JS + `31/31` Rust)، والبيئة الحقيقية مُقاسة وموثّقة.
* **الخطوة التالية (المرحلة 1):** تنفيذ نواة الصوت المحلية (Silero VAD + Whisper كمّي عربي/إنجليزي + تفريغ تلقائي عند الخمول + كتم أثناء TTS + قاموس المصطلحات البرمجية) داخل `roamies-voice` و`voicemodel.mjs` مع اختبارات `--test-audio` عربية وإنجليزية ومختلطة.
