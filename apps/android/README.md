# Watch Together Android Viewer — Milestone 2

Flutter tabanlı Android izleyici; Chrome uzantısının paylaştığı sekme video/ses akışını WebRTC üzerinden alır. Mikrofon, kamera ve sesli sohbet bu kilometre taşına dahil değildir.

## Gereksinimler

- Flutter: `/Users/abdullahsalik/development/flutter/bin/flutter`
- Android SDK ve bir Android emülatörü veya fiziksel cihaz
- Çalışan Watch Together backend ve Chrome host/extension

## Kurulum ve çalıştırma

```bash
cd apps/android
/Users/abdullahsalik/development/flutter/bin/flutter pub get --offline
/Users/abdullahsalik/development/flutter/bin/flutter run
```

Paketler yerel önbellekte yoksa `flutter pub get` komutunu normal biçimde çalıştırın.

Backend bilgisayarda `http://localhost:3000` üzerinde çalışıyorsa **Android emülatörü localhost düzeltmesi** açık kalmalıdır. Uygulama `localhost` ve `127.0.0.1` adreslerini `10.0.2.2` olarak değiştirir. Fiziksel cihazda bilgisayarın LAN adresini kullanın ve ağ/güvenlik duvarı erişimini ayrıca yapılandırın.

## Davet biçimleri

Normal backend daveti:

```text
http(s)://host[:port]/join/<roomId>#token=<invite>
```

Uygulama bağlantısı:

```text
watchtogether://join?backend=<url>&room=<uuid>#token=<invite>
```

Token yalnızca join isteği için kullanılır; katılım sonrasında ekranda veya loglarda gösterilmez.

## Deep link testi

`<backend>`, `<room>` ve `<invite>` alanlarını gerçek değerlerle değiştirin:

```bash
adb shell am start \
  -a android.intent.action.VIEW \
  -d 'watchtogether://join?backend=http%3A%2F%2F10.0.2.2%3A3000&room=<room>#token=<invite>' \
  com.watchtogether.android
```

## Doğrulama

```bash
/Users/abdullahsalik/development/flutter/bin/flutter analyze
/Users/abdullahsalik/development/flutter/bin/flutter test
/Users/abdullahsalik/development/flutter/bin/flutter build apk --debug
```

Testler canlı backend gerektirmez. Gerçek medya doğrulaması için ayrıca Android cihaz/emülatör + Chrome uzantısı + backend gerekir.

## Mimari

- `lib/src/invite`: normal/custom davet ayrıştırma ve emülatör adres dönüşümü
- `lib/src/protocol`: `packages/protocol` ile aynı v1 zarfı ve mesaj modelleri
- `lib/src/network`: join/TURN HTTP API ve önce kimlik doğrulayan WebSocket istemcisi
- `lib/src/webrtc`: receive-only ses/video peer, SDP cevaplama ve ICE tamponlama
- `lib/src/controller`: bağlantı, playback, chat ve oturum yaşam döngüsü
- `lib/src/ui`: koyu temalı katılım ve izleme ekranları

## Bilinen sınırlar

- Mikrofon, kamera ve voice chat yoktur.
- TURN endpoint'i 404 dönerse STUN-only devam edilir; NAT koşullarında bağlantı kurulamayabilir.
- Otomatik reconnect sınırlıdır; hata ekranındaki **Yeniden dene** yeni bağlantı kurar.
- Cleartext HTTP yalnızca Android ağ güvenlik yapılandırmasındaki yerel geliştirme adresleri için açıktır. Üretimde HTTPS/WSS kullanılmalıdır.
- WebRTC ses seviyesi Android medya sesi üzerinden yönetilir; uygulama ayrı bir ses miksajı yapmaz.
