# تقرير مشاكل التطبيق (Jarvis V2) وحالة الإصلاح

تاريخ التقرير: 9 ديسمبر 2026 — آخر تحديث: 10 ديسمبر 2026
الفرع: `main` — الجذر: `/home/shadow/jarvis-shadow_dev`

الرموز: ✅ مُصلَح في الكود ومغطّى باختبار وحدة — 🟡 مُصلَح ويحتاج تحقّقًا على جهاز حقيقي — ⛔ لم يُحلّ بعد.

---

## 1. الخرائط والرسومات (Draw / Map) — ✅ (بطاقة `canvas` جديدة)

**المشكلة:** طلب رسم خريطة "Erangel" أنتج خطأً لأن حدود الدول غير موجودة في قاعدة بيانات الخرائط.

**السبب الفعلي:** أداة الرسم (`sidecar/draw.mjs` وما حولها) ترسم أشكالًا هندسية ونصوصًا فوق الشاشة،
وليست محرّك خرائط؛ لا يوجد فيها أي مصدر بيانات جغرافي (GeoJSON) لحدود الدول أو خرائط الألعاب.

**الخطة:**
1. توضيح الحدّ في تعليمة الأداة: الرسم أشكال/مخططات، لا خرائط جغرافية (تعديل وصف أداة `draw`).
2. إن أردنا الخرائط فعليًا: إضافة طبقة اختيارية تقرأ GeoJSON مبسّطًا (حدود عالمية ≈ 250 كيلوبايت)
   وترسمه بـ `draw`، مع مفتاح تشغيل في الإعدادات حتى لا يكبر الـ sidecar بلا داعٍ.
3. اختبار: إحداثيات معروفة (مصر/السعودية) تُنتج مسارًا غير فارغ داخل حدود الشاشة.

**ما تم (10 ديسمبر):** وصف أداة `draw` صار يقول صراحةً إنها ليست محرِّك خرائط: خرائط الألعاب (Erangel،
Miramar) وخرائط الشوارع والأماكن غير الحقيقية لا تُرسم، والبديل بطاقة أو مخطط أو مجسّم. ورسالة الخطأ في
`sidecar/draw.mjs` (`findCountry`) تقول ذلك أيضًا. اختبارات: `test/draw.test.mjs` و`test/toolschema.test.mjs`.
لم تُضف طبقة GeoJSON بعد: تحويل خريطة لعبة إلى رسم ما زال غير مدعوم، لكن الطلب الآن يعطي رسالة واضحة بلا خطأ.

**ما تم (11 ديسمبر):** أُضيفت بطاقة `canvas` — نافذة رسم يتحكم بها النموذج نفسه. الأشكال تُعطى ككسور
من مساحة الرسم (0 إلى 1، x يمينًا، y أسفلًا) فلا تفسد عند تكبير النافذة: `area` (سطح مغلق ملوّن)،
`line` (خط يُرسم تدريجيًا، `width` سماكته)، `dot` (نقطة لمكان)، `text` (اسم بجانب النقطة)، مع `aspect`
و`title`. هكذا تُرسم خرائط الألعاب (Erangel، Miramar) والأماكن المخترعة والمخططات، ولم يبقَ ردّ
«الخريطة غير مدعومة»: رسالة `findCountry` ووصف أداة `draw` يقولان للنموذج إن يرسمها بـ`canvas`.
الملفات: `sidecar/draw.mjs` (المخطط + `checkDraw` + تلوين الأشكال)، `sidecar/tools.mjs` (الوصف)،
`showcase/roamies/ink.js` (`drawCanvas`). اختبارات: `test/draw.test.mjs` (خريطة مرسومة، ورسائل الأخطاء)
و`test/toolschema.test.mjs`.

**معيار النجاح:** طلب "ارسم خريطة إرانجل" أو "خريطة العالم" يعطي رسمًا في نافذة، بلا خطأ وبلا اعتذار.

---

## 2. تقطع الصدى في المكالمة المباشرة (AEC) — 🟡 (وسبب "الكتم لا يعمل" أُصلح)

**المشكلة:** بدون كتم الميكروفون يتقطّع كلام المستخدم لأن النموذج يسمع مخرجاته.

**ما تم:** في `sidecar/live/audio-bridge.mjs` أُضيف `echoTailMs = 350`: يبقى حارس الصدى ممتدًّا بعد
آخر عيّنة من صوت النموذج، ولا يُصفَّر `modelSpeaking` قبل انتهاء الذيل. حُدّث
`test/live-audio-bridge.test.mjs` ونجح.

**الخطة:**
1. اختبار على الجهاز الفعلي (مكبر + ميكروفون) بمكالمة 2–3 دقائق دون كتم؛ قياس عدد مرات التقطّع.
2. إن بقي تقطّع: قياس تأخير الخرج الحقيقي (playback latency) وضبط `echoTailMs` عليه، أو كتم
   الميكروفون تلقائيًا أثناء `modelSpeaking` (السلوك الافتراضي `muteWhileTalking` موجود أصلًا).
3. تسجيل النتيجة في هذا الملف قبل إغلاق البند.

**سبب إضافي أُصلح (10 ديسمبر):** إعداد "كتم الصوت أثناء تحدث JARVIS" كان يُرسَل إلى المساعد
الصوتي كأمر `{"cmd":"mute"}`، لكن `voice-win/src/main.rs` لم يكن يعرف هذا الأمر (كان يُهمَل بصمت؛
التعليق يقول إنه لـ macOS فقط). لذلك لم يُكتم الإخراج على لينكس أبدًا، فيعود صوت النموذج إلى الميكروفون
ويقطع كلام المستخدم. الآن على لينكس يُكتم المخرج الافتراضي عبر `pactl` أثناء التسجيل ويُعاد بعدها،
ولا يُلغى كتم فرضه المستخدم بنفسه. اختبار وحدة جديد في نفس الملف (29 اختبارًا ناجحًا).

**سبب ثالث أُصلح (11 ديسمبر):** مع مكبرات الصوت بلا إلغاء صدى (`aec: none`) كان حارس الصدى يمرّر أي عيّنة
ميكروفون واحدة مستوى طاقتها ‎≥ 0.62. عيّنة واحدة من صدى صوت النموذج تكفي ليظنّ Gemini أن المستخدم قاطعه،
فيرسل `interrupted`، فيُغلق المشغّل (`pw-play`) في منتصف الجملة: صوت النموذج يتقطّع ما دام الميكروفون مفتوحًا،
ويسكن تمامًا عند الكتم (لا صدى ← لا مقاطعة). الإصلاح في `sidecar/live/audio-bridge.mjs`: لا تُمرَّر المقاطعة
إلا بعد `bargeInMs = 240` ملّي ثانية متصلة فوق المستوى (شخص يتكلم)، وأي عيّنة هادئة تُصفّر العدّاد.
عند قبول مقاطعة حقيقية يُسجَّل سطر `live_barge_in` في السجل للتحقق لاحقًا. اختبار: `test/live-audio-bridge.test.mjs`.

**معيار النجاح:** 3 دقائق حوار متبادل دون انقطاع كلام المستخدم.

---

## 3. اختفاء شخصية Hybrid والنوافذ العائمة — 🟡 (الشخصية) / ⛔ (النوافذ)

### 3أ. شخصية Hybrid — سبب وجد في الكود وأُصلح

`showcase/roamies/hybrid3d.js`: كان `render()` يُعيد `false` عند تخطّي إطار بسبب حدّ الـ FPS، بينما
`hybrid.js` (`body()`) يكون قد أخفى نسخة الـ LED لأن WebGL سليم. النتيجة: الإطار يُرسم فارغًا كلما
تخطّى المحرّك إطارًا — أي كل إطار ثانٍ على شاشة 120Hz، و36 إطارًا من كل 60 في Eco Mode (20fps) —
فيظهر الوميض أو الاختفاء الكامل.

**الإصلاح:** صار `render()` يُعيد `true` ما دام على اللوحة صورة سابقة (`drewAny`)، فيُعاد تركيب آخر
إطار بدل تفريغ المنطقة. اختبارا `hybrid.test.mjs` و`looks.test.mjs` ينجحان.

**الخطة:**
1. تشغيل التطبيق على KDE/Wayland والتحقق بصريًا: الشخصية ظاهرة بلا وميض في الوضع العادي وEco Mode.
2. إن بقيت غير ظاهرة إطلاقًا: فحص `ROAMIES_TRACE=1` (مناطق النقر) وتأكيد أن نافذة الـ overlay
   أُنشئت ومرئية، ثم فحص سجل WebGL (`hybrid3d` error) للتأكد أن fallback الـ LED يعمل.

### 3ب. النوافذ العائمة (`--list`، نوافذ الشرح) — لم تُعد إنتاج المشكلة بعد

لم يُعدَّل كود هذه النوافذ تفاديًا لإصلاح أعمى. تحتاج إعادة إنتاج فعلية.

**الخطة:**
1. تشغيل `jarvis_v2 --list` و`--ask` على سطح المكتب وتسجيل: هل تُنشأ النافذة؟ هل تظهر خلف/خارج
   الشاشة؟ هل الـ roster/`ROAMIE_ONLY` يمنعها؟
2. فحص `show_panel`/`to_overlays` في `src-tauri/src/main.rs` وسجلات الـ sidecar وقت الطلب.
3. بعد تحديد السبب: إصلاح + اختبار وحدة للجزء القابل للاختبار (رسالة/حالة)، وتوثيق النتيجة هنا.

---

## 4. الرسم ونوافذ العرض داخل المكالمة المباشرة — ✅

**ما تم:**
- `sidecar/live/tool-bridge.mjs`: أُضيفت `draw` و`see_photo` إلى قائمة الأدوات المسموحة في Live.
- **إصلاح (11 ديسمبر):** وصف `draw` كان يُقصّ عند 600 حرف فيصل إلى النموذج مبتورًا قبل كلمة `canvas`
  والأشكال، فبدت المكالمة كأن الرسم غير ممكن. صار لـ`draw` وصف مكتمل خاص بالمكالمة
  (`LIVE_DRAW_DESCRIPTION`) يشرح `canvas` و`area|line|dot|text` وكسور 0..1، وجملة «لا تقل إن الرسم غير ممكن».
  الأوصاف الأخرى تبقى محدودة عند 600 حرف.
- **إصلاح:** أُضيفت `show_list` و`list_commitments` إلى المسموح في Live، فيمكن فتح نافذة القائمة/المهام
  أثناء المكالمة وقراءتها (مستوى observe، بلا موافقة).
- **إضافة (11 ديسمبر):** بقية نوافذه صارت متاحة في المكالمة أيضًا: `plan_steps` (شريط خطوات المهمة، observe)
  و`set_appearance` (تغيير اللون/العمق، assist). كلاهما لا يغيّر شيئًا عند المستخدم ولا يطلب موافقة؛
  الاختبار يتأكد أن `permission.requiresApproval === false` والمستوى observe/assist لهما.
- **إصلاح:** معرّف نداء الأداة (`toolCallId`) صار يصل إلى الأداة من `tool-bridge`، فلكل رسم داخل المكالمة
  معرّف فريد في طبقة الرسم.
- `sidecar/live/live-protocol.mjs`: تعليمة صريحة بالرسم/العرض أثناء المكالمة، وبطاقة `canvas` للأشكال التي
  لا حدود دولة لها، وبـ`show_list` لنافذة المهام.
- اختبارات `live-tool-bridge` (الوصف الكامل + `canvas` + `show_list` + `toolCallId`) و`npm test` كامل ناجحة،
  و`npm run build` ناجح.

**الخطة:** تحقّق شامل داخل جلسة Gemini Live حقيقية (طلب "ارسم خريطة إرانجل" أثناء المكالمة) والتأكد من
ظهور النافذة فورًا؛ يحتاج تشغيل التطبيق المبني على جهاز به مكبر وميكروفون.

---

## 5. حماية WiFi والشبكة (إضافة) — ✅

**ما تم:** في `sidecar/security/guardian.mjs` أُضيف `auditWifiSecurity()` يكشف: الشبكات المفتوحة،
WEP/WPA1، Evil Twin (نفس SSID بـ BSSID مختلفة)، والإشارة الضعيفة؛ ودُمج في `auditSystemSecurity()`
(score/status/summary/wifi). أُضيف `activeDefense` (معطّل افتراضيًا، ويعمل فقط على findings جديدة
عالية/حرجة) حفاظًا على observe-only كافتراضي. اختبار `test/security-guardian.test.mjs` ناجح.

**الخطة:** اختبار على جهاز فعلي عبر `nmcli` والتأكد من ظهور النتائج في صفحة Security باللوحة.

---

## 6. قسم الأمن: إنذارات كاذبة وضجيج — ✅ (يحتاج إعادة تشغيل)

**ما ظهر في ملف التشخيص (`roamies-diagnostics-2026-12-11`):**
1. إنذار `firewall-disabled` «Firewall became inactive» يتكرّر وجدار firewalld يعمل فعلًا (`FW:firewalld`).
   السبب: قراءة `firewall-cmd --state` تفشل أحيانًا (مهلة D-Bus) فتُفسَّر كـ«لا جدار».
2. `new-listener` يتكرّر كل 3 دقائق لنفس مقبس mDNS الخاص بالمتصفح، لأن المقارنة كانت بالسطر الخام
   وعمودَي `Recv-Q/Send-Q` يتغيّران.
3. منافذ مؤقتة (51603، 51711…) تُسجَّل «Listener on all interfaces» — ضجيج دائم.
4. نفس الإنذار يظهر 3 مرات في الطابع الزمني نفسه، لأن أكثر من تدقيق يعمل معًا.

**الإصلاح (`sidecar/security/guardian.mjs`):** إعادة المحاولة مرة واحدة قبل اعتبار الجدار غير معروف؛
`firewall-disabled` لا يُطلق إلا إذا قُرئ الجدار فعليًا ووجد مطفأً؛ `firewall-unknown` موسوم `unverified`
ولا يطلق إنذارًا؛ مقارنة المقابس بعد حذف عدّادَي الطابور؛ تجاهل المنافذ المؤقتة (32768–60999) وخدمات
سطح المكتب (5353/5355/1900، ونطاق KDE Connect 1714–1764)؛ توحيد التكرار بـ `id`؛ كتم الإنذار المكرّر
لمدة 5 دقائق. على هذا الجهاز: كانت النتيجة 46/risk بـ11 ملاحظة، وصارت 67/warn بـ4 ملاحظات حقيقية
(صلاحيات `~/.config/gh` و`kwalletd`، ملفات autostart، و`rp_filter` مطفأ)، وتدقيقان متتاليان بلا أي إنذار.

**الخطة:** إعادة تشغيل التطبيق والتأكد أن صفحة Security لا تعرض «Firewall inactive» بعد الآن.

---

## 7. تحصين الشبكة والنظام (تحسينات + خطة) — ✅ (قراءة فقط)

**ما أُضيف (11 ديسمبر):**
- `sidecar/security/hardening.mjs` (ملف جديد):
  - `parseSshdConfig`/`readSshdConfig`: يقرأ `sshd_config` و`sshd_config.d/*.conf` بقاعدة sshd نفسها
    (أول قيمة تفوز، وdrop-ins قبل الملف الرئيسي كما يفعل Fedora).
  - `checkSshHardening`: `PermitRootLogin yes` (high)، `PermitEmptyPasswords yes` (critical)،
    `PasswordAuthentication yes` (medium) — **فقط** إذا كان sshd مستمعًا فعلًا، فلا توبيخ على خدمة مطفأة.
  - `readGateway`: البوابة الافتراضية من `ip route show default`.
  - `buildHardeningPlan`/`planText`: خطة مرتبة (الجدار أولًا، ثم إعدادات النواة مع خطوة بقائها بعد
    إعادة التشغيل، ثم SSH والصلاحيات وWiFi)، كل خطوة معها أمرها الدقيق و`verify` وما إذا كانت تحتاج root.
    النص المشور "Review …" أو "Bind …" يبقى نصيحة ولا يُعرض كأمر.
- `guardian.mjs`: ثلاثة إعدادات نواة إضافية (`accept_source_route`, `icmp_echo_ignore_broadcasts`,
  `log_martians`)، دمج فحص SSH وقراءة البوابة في `auditSystemSecurity`، وعدّ `critical` مثل `high` في درجة
  تدقيق الشبكة، وإنذار `gateway-changed` عند تغيّر البوابة (شبكة دخيلة/إجابة DHCP مزيّفة).
- أداة جديدة `security_harden_plan` (observe، بلا موافقة): تعيد الخطة نصًا ولا تشغّل شيئًا. متاحة أيضًا
  داخل Live Call مع سطر تعليمة.
- اختبارات جديدة في `test/security-guardian.test.mjs`: قاعدة أول قيمة، SSH بلا مستمع، الإعدادات
  الإضافية، تغيّر البوابة، وترتيب الخطة وخطوة الاستمرارية ورفض الأوامر التخريبية.

**قياس حقيقي (قراءة فقط) على هذا الجهاز:** 67/warn · 4 ملاحظات (صلاحيات `~/.config/gh` و`kwalletd`،
`rp_filter`، `log_martians`) · SSH غير مستمع فلا ملاحظات SSH · البوابة `192.168.100.1` على `wlp3s0` ·
الخطة 5 خطوات، لا أمر تخريبي فيها.

**لم يُطبَّق شيء على النظام:** أي خطوة تحتاج root تُعرض للمستخدم ليوافق عليها، حسب قاعدة «لا تغيير
إعدادات النظام تلقائيًا».

---

## حالة الفحوصات

- `cd showcase/tauri/sidecar && npm test` → ينجح بالكامل (exit 0) بعد إصلاحات 10 و11 ديسمبر.
- `npm run build` في الـ sidecar → exit 0 (الـ dist للواجهة فقط؛ لا يحتاج تغييرًا لهذه الإصلاحات).
- `cd showcase/tauri/src-tauri/voice-win && cargo test` → 29 اختبارًا ناجحًا.
- فُحص AT-SPI على هذا الجهاز: `linux_list_windows` يعيد النوافذ المفتوحة (Jarvis_v2، المتصفح، …)
  و`linux_list_apps` يعيد 4 تطبيقات، فقراءة الشاشة والنوافذ تعمل.
- أخطاء الإدخال صارت تذكر الطرق الثلاث: مساعد `roamies-input` (portal/libei) على Wayland،
  أو `xdotool` على X11، أو `ydotoold`.
- `test/security-guardian.test.mjs` و`test/live-tool-bridge.test.mjs` و`test/agentapproval.test.mjs`
  (قائمة الأدوات المراجَعة تضم `security_harden_plan`) ناجحة داخل `npm test`.
- التعديلات الحالية (10 و11 ديسمبر) غير مُودَعة في git.

## تحديث 16 ديسمبر 2026

**الإصلاحات التي تم التحقق منها اليوم:**
1. **Web search signal ctx** — `sidecar/tools.mjs`: تمرير `ctx` و `signal` في `wrap()` للأدوات `web_search` و `web_fetch` و `web_fetch.outline` و `web_fetch.follow`؛ اختبار `test/web-tools.test.mjs` (11 اختبارًا) ناجح.
2. **Tactical Map 3-tier + draw.mjs checkDraw** — `showcase/roamies/spatial-hud.js`: ثلاث طبقات (MapLibre GL + Carto/OSM، Canvas Raster، Offline Vector) مع pan/zoom تفاعلي؛ `draw.mjs`: حماية `marks` المفقود و`labels`؛ اختبارات `test/spatial-workspace.test.mjs` و `test/draw.test.mjs` ناجحة.
3. **Live Call AEC + PipeWire** — `sidecar/live/audio-bridge.mjs`: تتبع `modelEnergy`، حارس صدى `echoGuard` (strict/auto/off)، مقياس `interruptedWhileSpeaking`؛ `sidecar/live/index.mjs`: توصيل `selectPreferredInputSource` و `detectLinuxAec` وتكوين `echoGuard` من متغير البيئة؛ اختبار `test/live-audio-bridge.test.mjs` (8 كتل اختبار جديدة) ناجح.
4. **Platform Capabilities Skill + Memory** — `sidecar/platform-guide.mjs` (جديد): مهارة تصريحية `jarvis-platform-capabilities` مع محفزات عربية/إنجليزية، ذاكرة `procedure` نوع `memoryType` بذرة لا تتكرر؛ `sidecar/sidekick.mjs`: استدعاء `seedPlatformCapabilities()` عند البدء؛ اختبار `test/platform-guide.test.mjs` (17 اختبارًا معزولًا) و `test/skills-proactive.test.mjs` و `test/memory-v2.test.mjs` و `test/prompt.test.mjs` و `test/about.test.mjs` ناجحة.
5. **Security new-listener Noise Fix** — `sidecar/security/guardian.mjs`: دالة `isNoisyListener()` تستثني منافذ mDNS (224.0.0.251:5353، ff02::fb:5353)، منافذ معروفة (22/80/443/5353/5355/1900)، نطاق KDE Connect (1714–1764)، ومنافذ مؤقتة (32768–60999) ما لم تكن في `SUSPICIOUS_OUTBOUND_PORTS`؛ `listenerKey()` يزيل `,fd=N` وعدادات الطابور؛ `runAudit()` يفلتر المستمعين الضجيجين، يتتبع `seenListeners` و `seenFindingIds` من الأساس، ويبلغ الانتقالات الجديدة مرة واحدة فقط؛ اختبار `test/security-guardian.test.mjs` يتحقق من أسطر تشخيص 15 ديسمبر (brave mDNS، brave UDP 54599، opencode-cli 49374) = صفر إنذارات، ومفتاح يطابق عبر fd متغير، ومستمع حقيقي غير متوقع (4444) ينبه مرة واحدة في الاستطلاع 2 ولا يتكرر في 3/4.
6. **Overlay refreshHitRects + starts_interaction** — `showcase/roamies/host.js`: استدعاء `refreshHitRects()` فوري بعد `openAsk(m)` وبعد `Roamie.ink?.reminders(m)`، مع `setTimeout(refreshHitRects, 400)` على `list` لتحديث hit-rects على XWayland عند الفتح وبعد التween؛ `src-tauri/src/main.rs`: إضافة `"spatial_hud"` إلى `starts_interaction`.

**فحوصات الأجهزة المتبقية (Hardware checks):**
- `--list` تشغيل سطح المكتب: التحقق من ظهور نافذة القائمة على Wayland/X11.
- مكالمة AEC حقيقية بمكبر صوت: اختبار 2–3 دقائق حوار متبادل، قياس تقطّع `interruptedWhileSpeaking`، ضبط `echoTailMs` إن لزم.
- تحقّق بصري Hybrid: الشخصية تظهر بلا وميض على KDE/Wayland في الوضع العادي وEco Mode.

## ترتيب العمل المقترح

1. تحقّق بصري من Hybrid على KDE/Wayland (بند 3أ).
2. إعادة إنتاج النوافذ العائمة (`--list`) (بند 3ب).
3. اختبار AEC على الجهاز (بند 2) وضبط `echoTailMs`.
4. تجربة الرسم داخل Live حقيقية (بند 4).
5. قرار بشأن طبقة GeoJSON للخرائط (بند 1) قبل أي تنفيذ.
