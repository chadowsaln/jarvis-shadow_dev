# أوامر Jarvis V2 واختصارات لوحة المفاتيح الموصى بها

كل الأوامر تُرسَل إلى نسخة Jarvis V2 العاملة (single instance): تشغيل ثانٍ يسلّم الأمر للتطبيق المفتوح ثم يخرج، لذلك يمكن ربط أي أمر بمفتاح في إعدادات النظام.

**المسار الصحيح للبرنامج** (بعد `./build.sh` أو التثبيت عبر الحزمة):

```
/usr/bin/jarvis_v2
```

ويكفي كتابة `jarvis_v2` في أي طرفية لأنه على `PATH`. لا تستخدم مسارًا يحتوي رقم إصدار (مثل
`jarvis_0.1.22_amd64.AppImage`) لأنه يتغيّر مع كل إصدار.

إذا أردت تشغيل نسخة الـ AppImage من المستودع بدل النسخة المثبّتة، فالمسار هو:

```
/home/shadow/jarvis-shadow_dev/showcase/tauri/src-tauri/target/release/bundle/appimage/jarvis_<version>_amd64.AppImage
```

مع استبدال `<version>` برقم الإصدار الحالي (راجع `displayName`/`version` في `showcase/tauri/src-tauri/tauri.conf.json`).

## الأوامر

| الأمر | الوظيفة |
| --- | --- |
| `jarvis_v2 --summon` | إظهار أو إخفاء شخصية Hybrid على الشاشة. |
| `jarvis_v2 --ask` | فتح حوار السؤال السريع. |
| `jarvis_v2 --list` | عرض قائمة المهام والتذكيرات على الشاشة. |
| `jarvis_v2 --talk` | بدء أو إيقاف التحدث الصوتي (نفس زر الكلام). |
| `jarvis_v2 --live` | بدء أو إيقاف مكالمة الشاشة المباشرة (Live Call: صوت + شاشة). |
| `jarvis_v2 --panel` | فتح لوحة التحكم الرئيسية (الإعدادات والسجل والأمان). |
| `jarvis_v2` (بدون وسيط) | على لينكس يفتح اللوحة؛ على ويندوز يستدعي الشخصية ويفتح اللوحة؛ على ماك يستدعي الشخصية. |

ملاحظات:

- على Wayland لا يوفّر النظام اختصارات عامة للتطبيقات، لذا ربط هذه الأوامر في إعدادات سطح المكتب
  هو الطريقة المدعومة (نفس ما يطبّقه التطبيق تلقائيًا على X11).
- الأمر يُقرأ من أي موضع بعد اسم البرنامج، وتُتجاهَل الوسائط الأخرى مثل `--verbose`.
- يجب أن يكون Node.js (>= 22) مثبتًا، لأن الـ sidecar يعمل به.

## اختصارات مقترحة في KDE Plasma 6

`System Settings → Shortcuts → Custom Shortcuts → Edit → New → Global Shortcut → Command/URL`
ثم ضع الأمر في خانة Command واضغط المفتاح في تبويب Trigger:

| المفتاح المقترح | الأمر |
| --- | --- |
| `Meta+J` | `jarvis_v2 --summon` |
| `Meta+Shift+J` | `jarvis_v2 --panel` |
| `Meta+Space` | `jarvis_v2 --ask` |
| `Meta+L` | `jarvis_v2 --list` |
| `Meta+Shift+V` | `jarvis_v2 --talk` |
| `Meta+Shift+L` | `jarvis_v2 --live` |

في Hyprland أضف إلى `~/.config/hypr/hyprland.conf`:

```ini
bind = SUPER, J, exec, jarvis_v2 --summon
bind = SUPER SHIFT, J, exec, jarvis_v2 --panel
bind = SUPER, SPACE, exec, jarvis_v2 --ask
bind = SUPER, L, exec, jarvis_v2 --list
bind = SUPER SHIFT, V, exec, jarvis_v2 --talk
bind = SUPER SHIFT, L, exec, jarvis_v2 --live
```

تأكد من عدم تعارض المفاتيح مع اختصارات موجودة (`kglobalshortcutsrc` / `hyprland.conf`)، وأن
`/usr/bin/jarvis_v2` هو الإصدار الذي تريد تشغيله (`jarvis_v2 --version` غير مدعوم حاليًا، فراجع
الإصدار في اللوحة).

## ملاحظات

- على Wayland لا يسجّل التطبيق اختصارات عامة (يفعل ذلك على X11 فقط)، لذلك الربط في إعدادات سطح
  المكتب هو الحل المدعوم.
- تشغيل ثانٍ يسلّم الوسيط للنسخة العاملة ثم يخرج، فيعمل الأمر سواء كان التطبيق مفتوحًا أم لا.
- `--version` ليس وسيطًا مدعومًا؛ اقرأ الإصدار من اللوحة.
