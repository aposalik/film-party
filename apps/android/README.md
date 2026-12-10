# Watch Together Android Viewer — Milestone 3

Flutter tabanlı Android izleyici; Chrome uzantısının paylaştığı film video/ses akışını alır ve host ile çift yönlü WebRTC ses kanalı kurar. Kamera ve kayıt özelliği yoktur.

## Gereksinimler

- Flutter/Dart: `pubspec.yaml` ile uyumlu Flutter SDK (Dart `^3.13.4`)
- Android SDK ve bir Android emülatörü veya fiziksel cihaz
- Çalışan Watch Together backend ve build edilmiş Chrome host/extension

## Kurulum ve çalıştırma

Repository kökünden backend ve extension artifact'lerini hazırlayın:

```bash
npm install
npm run build
npm run dev:backend
```

Başka bir terminalde Android uygulamasını başlatın:

```bash
cd apps/android
flutter pub get
flutter run
```

Paketler yerel önbellekte zaten varsa `flutter pub get --offline` kullanılabilir.

Backend bilgisayarda `http://localhost:3000` üzerinde çalışıyorsa **Android emülatörü localhost düzeltmesi** açık kalmalıdır. Uygulama `localhost` ve `127.0.0.1` adreslerini `10.0.2.2` olarak değiştirir. Fiziksel cihazda bilgisayarın LAN adresini kullanın ve ağ/güvenlik duvarı erişimini ayrıca yapılandırın.

## Davet biçimleri ve token güvenliği

Normal backend daveti:

```text
http(s)://host[:port]/join/<roomId>#token=<invite>
```

Uygulama bağlantısı:

```text
watchtogether://join?backend=<url>&room=<uuid>#token=<invite>
```

Fragment içindeki token yalnızca join isteği için ayrıştırılır. Normal `/join/<room>` davetindeki query/fragment sanitized backend alanından kaldırılır; custom-scheme içindeki backend fragment'i de backend alanına alınmaz. Token backend URL'sine, ekrana veya loglara taşınmaz.

Deep link testi için yer tutucuları gerçek değerlerle değiştirin; gerçek daveti dokümana veya paylaşılan terminal çıktısına kaydetmeyin:

```bash
adb shell am start \
  -a android.intent.action.VIEW \
  -d 'watchtogether://join?backend=http%3A%2F%2F10.0.2.2%3A3000&room=<room>#token=<invite>' \
  com.watchtogether.android
```

## Mikrofon gizliliği ve ses kontrolleri

- Mikrofon her yeni oturumda **Kapalı** başlar. Odaya katılmak, film akışını başlatmak veya retry yapmak mikrofonu otomatik açmaz ve runtime permission istemez.
- Manifest'te `android.permission.RECORD_AUDIO` tanımlıdır; `flutter_webrtc` runtime iznini yalnızca kullanıcı oturum içindeki **Mikrofonu aç** düğmesine açıkça bastığında ister.
- İzin reddedilirse durum **İzin reddedildi** olur; film video/sesi ve kontrol bağlantısı devam eder. Kullanıcı daha sonra aynı düğmeyle yeniden deneyebilir.
- Yerel mikrofonun altı durumu vardır: **Kapalı** (`off`), **İzin bekleniyor** (`requesting`), **Açık** (`live`), **Sessiz** (`muted`), **İzin reddedildi** (`denied`) ve **Kullanılamıyor** (`unavailable`).
- **Sessize al / Sesi aç**, aktif track'i durdurmadan mic mute durumunu değiştirir. Güç düğmesi mikrofonu tamamen kapatır, sender'dan ayırır ve track'i durdurur.
- **Sunucu** mute düğmesi ve ses düzeyi slider'ı yalnızca host voice track'ini etkiler. Film sesi ayrı remote track'tir; Android medya sesiyle yönetilir. Film pause/seek işlemleri voice kanalını durdurmaz.
- Odayı terk etme, host'un odayı bitirmesi, bağlantı retry'ı veya uygulama cleanup'ı yerel mikrofon track'ini kapatır. Tam retry sonrasında mikrofon yine **Kapalı** başlar ve yeniden açık kullanıcı eylemi gerekir.
- AEC, noise suppression ve auto gain control best-effort constraint olarak istenir. Cihaz/ROM/hoparlör düzeyine göre kusursuz yankı engelleme garanti edilmez; doğrulama ve kullanım sırasında kulaklık önerilir.

## Direct ICE ve TURN doğrulaması

Build ve yerel direct aday doğrulaması için kullanılan repository komutları:

```bash
npm run build
npm run dev:backend
cd apps/android
flutter run
```

Yerel varsayılan `.env.example`, `HOST=127.0.0.1`, `PORT=3000` ve TURN kapalı olacak biçimdedir. TURN fallback testi için backend'in desteklediği `TURN_SECRET`, `TURN_URLS` ve isteğe bağlı `TURN_TTL_SECONDS` değerlerini güvenli ortam/config üzerinden birlikte sağlayın; credential'ı komut satırına veya shell history'ye yazmayın. Ardından aynı `npm run dev:backend` ve `flutter run` komutlarını kullanın.

Repository'de `iceTransportPolicy=relay` açan bir CLI/script yoktur. **Forced TURN** kabulü, Task 9'daki mevcut laboratuvar/ağ konfigürasyonuyla direct adayların devre dışı bırakılmasını ve seçilen candidate pair'in `relay` olduğunun WebRTC tanılamasında doğrulanmasını gerektirir; yalnızca TURN endpoint'inin açık olması forced TURN kanıtı değildir. Tam matris için [`../../docs/milestone-3-voice-validation.md`](../../docs/milestone-3-voice-validation.md) belgesini kullanın.

## Statik doğrulama

Repository kökünden:

```bash
npm test
npm run typecheck
npm run build
cd apps/android
flutter analyze --no-pub
flutter test
flutter build apk --debug --no-pub
cd ../..
git diff --check
```

Bazı geliştirme makinelerinde proxy değişkenleri Flutter'ın yerel test runner bağlantısını proxy'ye yönlendirebilir. Yalnızca local Flutter test süreci için proxy ortamını dışarıda bırakın:

```bash
cd apps/android
env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
  -u http_proxy -u https_proxy -u all_proxy \
  -u NO_PROXY -u no_proxy \
  flutter test
```

Bu not TLS doğrulamasını kapatmaz; sertifika kontrolünü devre dışı bırakan veya insecure bağlantı açan flag kullanmayın. Testler canlı backend gerektirmez. Direct/TURN medya kabulü fiziksel cihaz/emülatör, Chrome uzantısı, backend ve gerektiğinde harici TURN altyapısı gerektirir.

## Mimari

- `lib/src/invite`: normal/custom davet ayrıştırma, fragment sanitization ve emülatör adres dönüşümü
- `lib/src/protocol`: protocol-v1 mesaj modelleri; `voice.state` için shared schema ile uyumlu exact-key envelope/payload, UUID `eventId` ve canonical UTC `sentAt` doğrulaması
- `lib/src/network`: join/TURN HTTP API ve önce kimlik doğrulayan WebSocket istemcisi
- `lib/src/webrtc`: film, host voice ve viewer mic için ayrı Unified Plan track/transceiver yaşam döngüsü
- `lib/src/controller`: bağlantı, playback, chat, voice durumu ve oturum cleanup koordinasyonu
- `lib/src/ui`: katılım, film kontrolleri ve erişilebilir voice durum/kontrol yüzeyi

## Bilinen sınırlar

- TURN endpoint'i `404` dönerse STUN/direct ICE ile devam edilir; NAT koşullarında bağlantı kurulamayabilir.
- Bağlantı hatasında **Yeniden dene** tam oturumu temizleyip yeniden kurar; gizlilik nedeniyle mikrofonu otomatik geri açmaz.
- Cleartext HTTP yalnızca Android ağ güvenlik yapılandırmasındaki yerel geliştirme adresleri için açıktır. Üretimde HTTPS/WSS kullanılmalıdır.
- Uygulama film sesi için ayrı bir gain slider sunmaz; film sesi Android sistem medya seviyesiyle, host voice ise uygulama içindeki ayrı mute/volume kontrolleriyle yönetilir.
