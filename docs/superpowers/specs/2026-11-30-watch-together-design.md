# Watch Together — Sistem Tasarım Belgesi

- **Tarih:** 2026-11-30
- **Durum:** Tasarım kararları onaylandı; uygulama planı öncesi kullanıcı incelemesinde
- **Hedef platformlar:** macOS host + Android viewer
- **İlk oda kapasitesi:** 2 cihaz

## 1. Amaç

Bu proje, Mac'teki yerel videoyu veya seçilmiş bir Chrome sekmesini internet üzerinden Android telefona canlı aktarırken iki kişinin metin ve sesli iletişim kurmasını sağlayan özel bir watch-together sistemidir.

Sistem Teleparty'nin oynatma senkronizasyonundan farklıdır: karşı tarafın aynı içeriği ayrı bir abonelik veya dosyayla açmasını beklemez. Mac aktif medya kaynağıdır; Android tek bir canlı yayın alır.

### Başarı ölçütleri

- Kullanıcı bir yerel dosyayı veya izin verdiği Chrome sekmesini açıkça seçerek oda başlatabilir.
- Tek kullanımlık davet bağlantısıyla Android istemci odaya katılabilir.
- Film görüntüsü ve sesi Android'e, mikrofon sesi ayrı bir ses hattı olarak çift yönlü iletilir.
- Her iki kullanıcı play, pause ve seek komutu verebilir.
- Mac gerçek oynatma durumunun tek otoritesidir.
- Doğrudan WebRTC bağlantısı tercih edilir; bağlantı kurulamazsa TURN otomatik devreye girer.
- Kalite ağ koşullarına göre 360p, 720p ve 1080p arasında uyarlanır.
- Android bağlantısı 3 saniyeden uzun kesilirse film otomatik duraklatılır.
- Sunucu film dosyasını veya canlı film akışını depolamaz.

## 2. Kapsam

### MVP kapsamı

- macOS host uygulaması
- Chrome Manifest V3 uzantısı
- Android Flutter uygulaması
- Yerel MP4/MOV medya dosyaları; AVFoundation tarafından desteklenen codec'ler
- Desteklenmeyen yerel codec'ler için Mac tarafında decode/transcode adaptörü
- Kullanıcının açıkça başlattığı Chrome tab capture
- HTML5 video için play, pause ve seek kontrolü
- Tek kullanımlık, oturuma özel davet bağlantısı
- İki kişilik oda
- Metin sohbeti
- Çift yönlü sesli görüşme
- Doğrudan WebRTC ve TURN fallback
- Adaptif 360p/720p/1080p yayın
- Bağlantı kopması ve yeniden bağlanma yönetimi

### Sonraki sürüme bırakılanlar

- Kamera görüntülü görüşmesi
- iOS istemcisi
- Windows host
- İkiden fazla katılımcı ve SFU
- Kullanıcı hesapları ve kalıcı arkadaş listesi
- Oturum kaydı
- Mesajların uygulama katmanında uçtan uca şifrelenmesi
- Rastgele masaüstü uygulamalarının uzaktan kontrol edilmesi
- DRM veya HDCP korumasını aşmaya yönelik herhangi bir davranış

## 3. Temiz Oda Ürün Analizi

Teleparty'nin kamuya açık davranışı, her katılımcının içeriği kendi streaming sağlayıcısından oynattığını ve sistemin esas olarak play/pause/seek durumunu senkronize ettiğini gösterir. Siteye özel player adaptörleri, gerçek zamanlı oda durumu, sohbet ve ayrı bir WebRTC görüşme katmanı bu ürün tipinin doğal bileşenleridir.

Bu proje Teleparty kodunu, paketini veya özel protokolünü kopyalamaz. Yalnızca kamuya açık ürün davranışından çıkarılan genel tasarım ilkelerini kullanır.

### Temel teknik sınır

Netflix, Disney+, Prime Video ve benzeri servisler Widevine/HDCP koruması nedeniyle yakalama sırasında siyah görüntü, düşük kalite veya sessiz ses üretebilir. Proje DRM atlatmayı hedeflemez. Garanti edilen kaynaklar şunlardır:

- Kullanıcının kullanım hakkına sahip olduğu yerel dosyalar
- Normal Chrome tab capture ile yakalanabilen korumasız web içeriği

## 4. Mimari İlkeler ve Tasarım Kalıpları

### 4.1 Control plane / media plane ayrımı

- **Control plane:** HTTPS/WebSocket üzerinden oda, presence, signaling, sohbet ve playback komutları.
- **Media plane:** WebRTC üzerinden film, film sesi ve mikrofon sesi.

Backend media paketini sonlandırmaz. TURN gerektiğinde DTLS-SRTP ile şifreli paketleri relay eder.

### 4.2 Ports and Adapters

Mac tarafında iki farklı kaynak aynı `HostSession` sözleşmesini uygular:

- `ChromeTabHostAdapter`
- `NativeFileHostAdapter`

Android ve backend, aktif kaynağın hangisi olduğunu bilmek zorunda değildir. Her iki adaptör aynı signaling, komut ve authoritative-state protokolünü kullanır.

### 4.3 Authoritative state machine

Oda durumu yalnızca Mac host tarafından kesinleştirilir. Android komut üretir; doğrudan yerel UI durumunu doğru kabul etmez.

Durum akışı:

`CREATED → PAIRED → NEGOTIATING → READY ⇄ PLAYING/PAUSED/SEEKING → RECONNECTING | ENDED`

### 4.4 Command pattern ve idempotency

Her playback komutu şunları taşır:

- `commandId`: tekrarları ayıklayan UUID
- `roomId`
- `actorId`
- `baseRevision`: istemcinin bildiği son durum revizyonu
- `type`: `PLAY`, `PAUSE` veya `SEEK`
- `targetPositionMs`: yalnızca seek için
- `sentAt`

Backend üyeliği doğrular ve komutları sıralar. Mac komutu uygular, `revision` değerini artırır ve sonucu authoritative event olarak yayınlar. Eski veya tekrar eden komut güvenli biçimde reddedilir.

### 4.5 Strategy pattern

Ağ kalitesine göre encoder profili değiştirilir:

- 360p: bağlantıyı koruma modu
- 720p: varsayılan hedef
- 1080p: güçlü bağlantı

Kalite geçişlerinde hysteresis kullanılır; kısa dalgalanmalarda çözünürlük sürekli gidip gelmez.

## 5. Sistem Bileşenleri

### 5.1 Chrome Extension — TypeScript, Manifest V3

Sorumluluklar:

- Kullanıcı tıklaması sonrasında `chrome.tabCapture` başlatmak
- Tab video ve sesini ayrı MediaStream track'leri olarak almak
- Mikrofon iznini almak ve ayrı voice track üretmek
- HTML5 video elementini keşfetmek ve playback komutlarını uygulamak
- Oda UI'ını, capture göstergesini ve bağlantı durumunu sunmak
- Backend signaling ve Android ile WebRTC publisher oturumunu yürütmek

Manifest V3 service worker kalıcı media sahibi değildir. Service worker stream ID üretir; Chrome 116+ üzerinde offscreen document bu ID'yi tüketir. Offscreen document `DISPLAY_MEDIA`, `USER_MEDIA` ve `WEB_RTC` nedenleriyle MediaStream ve `RTCPeerConnection` ömrünü yönetir.

Content script, görünür en büyük `HTMLVideoElement` öğesini varsayılan player kabul eder. Birden fazla aday varsa kullanıcı seçim yapar. HTML5 player bulunamazsa tab yayını devam edebilir ancak uzaktan playback kontrolü devre dışı gösterilir.

Tab capture yerel tab sesini susturursa offscreen document bir `AudioContext` ile sesi Mac'in varsayılan çıkışına geri bağlar. Böylece host da filmi duyar; yayınlanan tab sesi mikrofon track'inden ayrı kalır.

### 5.2 Native macOS Host — Swift/SwiftUI

Sorumluluklar:

- Yerel dosya seçimi ve oynatma
- Player timeline ve authoritative state sahipliği
- AVFoundation ile desteklenen dosyaları decode etmek
- Desteklenmeyen container/codec için ayrı decode/transcode adaptörü kullanmak
- VideoToolbox ile donanım destekli H.264 encoding
- Film sesini PCM'e decode edip WebRTC Opus track'ine vermek
- Mikrofonu ayrı voice track olarak yayınlamak
- WebRTC publisher, signaling ve reconnect yönetimi
- Açık capture/streaming göstergeleri

MVP doğrulama matrisi MP4/MOV container ve H.264/H.265 kaynaklarıyla başlar. Android'e giden WebRTC video H.264, film ve voice sesi Opus olur. MKV ve ek codec desteği decode/transcode adaptörünün lisans ve paketleme incelemesinden sonra genişletilir; temel mimari değişmez.

### 5.3 Chrome–Mac yerel koordinasyonu

Chrome Native Messaging yalnızca komut, capability ve oda durumu taşır. Ham video veya ses bu kanal üzerinden geçmez.

- Aynı anda tek host adapter aktiftir.
- Native host yalnızca izin verilen extension ID'den mesaj kabul eder.
- Kaynak değiştirmek mevcut media negotiation'ı kapatıp yenisini başlatır.
- Extension bulunmasa bile yerel dosya modu çalışabilir.
- Native helper bulunmasa bile Chrome tab modu çalışabilir.

### 5.4 Android Client — Flutter

Sorumluluklar:

- Tek kullanımlık deep link ile odaya katılmak
- WebRTC movie video/audio track'lerini hardware decode etmek
- Mikrofonu voice track olarak göndermek
- Movie audio ve voice audio için ayrı volume/mute kontrolleri
- Text chat ve playback kontrol UI'ı
- Authoritative host state'i göstermek
- Reconnect ve quality durumlarını kullanıcıya anlaşılır biçimde göstermek
- Landscape player, portrait chat ve Android picture-in-picture hazırlığı

Android watch ekranı açıkken foreground service ve wake lock kullanır. Uygulama arka plana giderse kamera olmadığı için ses ve bağlantı mümkün olduğu ölçüde korunur; sistem uygulamayı sonlandırırsa normal reconnect akışı çalışır.

### 5.5 Control Backend — TypeScript/Fastify

Sorumluluklar:

- Oda oluşturma ve tek kullanımlık invite üretme
- Host/viewer oturum token'ları
- WebRTC offer/answer/ICE signaling
- Presence
- Playback komut sıralama ve doğrulama
- Ephemeral chat
- Kısa ömürlü TURN credential üretme
- Rate limiting ve room capacity enforcement

MVP tek backend instance ve TTL kontrollü memory store kullanır. Backend yeniden başlarsa aktif odalar sona erer; istemciler bunu açık bir session-ended durumu olarak gösterir. Çoklu instance veya restart-tolerant oda devamlılığı gerektiğinde aynı room-store arayüzü Redis adaptörüyle değiştirilir.

### 5.6 STUN/TURN — coturn

- Direct peer-to-peer ilk tercihtir.
- ICE direct bağlantı kuramazsa TURN otomatik kullanılır.
- UDP tercih edilir; TLS/TCP kısıtlı ağlar için fallback olarak açıktır.
- TURN credentials kısa ömürlüdür ve yalnızca aktif oda için üretilir.
- TURN üzerinden geçen film ve voice paketleri DTLS-SRTP ile şifrelidir.

## 6. Veri Akışları

### 6.1 Oda oluşturma

1. Mac host backend'e oda oluşturma isteği gönderir.
2. Backend ayrı host token ve kriptografik olarak rastgele viewer invite token üretir.
3. Viewer token sunucuda yalnızca hash olarak tutulur.
4. Host, token'ı query string yerine URL fragment içinde taşıyan deep link/QR paylaşır: `https://<domain>/join#token=<viewerToken>`.
5. Android fragment'taki token'ı `POST /v1/rooms/join` JSON body içinde gönderir; token normal HTTP access loguna veya referrer'a girmez.
6. Invite 10 dakika içinde kullanılmazsa sona erer.
7. Android ilk başarılı join sonrasında invite token hemen geçersizleşir.
8. Oda üçüncü cihazı reddeder.

### 6.2 Media bağlantısı

1. Aktif host adapter capture kaynağını ve mikrofonu hazırlar.
2. Host ve Android signaling mesajlarını WebSocket üzerinden değiştirir.
3. ICE direct yol arar; gerekirse TURN relay seçilir.
4. Host movie video, movie audio ve microphone track'lerini gönderir.
5. Android microphone track'ini host'a gönderir.
6. Film durdurulsa bile voice track açık kalır.

### 6.3 Android'den pause komutu

1. Android `PAUSE` command intent gönderir.
2. Backend üyeliği, room state ve command ID'yi doğrular.
3. Komut aktif Mac adapter'a iletilir.
4. Mac gerçek player'ı durdurur.
5. Mac revision artırıp `PLAYBACK_STATE_CHANGED` event'i yayınlar.
6. Her iki UI authoritative `PAUSED` durumunu gösterir.

## 7. Ses Ayrımı ve Echo Yönetimi

Media track'leri mantıksal olarak ayrıdır:

- Movie video: host → viewer
- Movie audio: host → viewer
- Host microphone: host → viewer
- Viewer microphone: viewer → host

Chrome tab modunda yalnızca seçilen tab sesi film audio track'ine girer. Native file modunda yalnızca uygulamanın decode ettiği film sesi bu track'e girer. Viewer voice, movie audio'ya mix edilmeden Mac'te ayrı render edilir.

WebRTC acoustic echo cancellation mikrofonlara uygulanır. Kulaklık kullanımı önerilir; hoparlörle kullanımda AEC iyileştirme sağlar ancak her donanım ve ses seviyesinde kusursuz izolasyon garanti edilmez.

## 8. Güvenlik ve Gizlilik

- Room invite, en az 128 bit entropy içeren capability token'dır.
- Invite tek kullanımlıdır ve kullanılmadan 10 dakika sonra sona erer.
- Host ve viewer için ayrı session token üretilir.
- Invite token URL fragment içinde taşınır; token, session credential ve chat içeriği loglara yazılmaz.
- Oda kapasitesi iki cihazdır.
- Signaling, chat ve control yalnızca TLS üzerinden taşınır.
- WebRTC media DTLS-SRTP ile şifrelenir.
- Movie dosyaları ve canlı movie media backend'e yüklenmez veya kaydedilmez.
- Chat yalnızca aktif room memory store'da ve en fazla son 100 mesaj olarak tutulur.
- Oda sona erdikten 15 dakika sonra oda metadata'sı ve chat bellekten silinir.
- Capture, microphone ve file erişimi kullanıcı etkileşimi ve platform izinleri olmadan başlatılamaz.
- Native Messaging host yalnızca paketlenmiş, izin verilen extension kimliğini kabul eder.
- Recording özelliği yoktur.

MVP'de chat/control uygulama katmanında uçtan uca şifreli değildir; backend plaintext event görebilir. Film ve voice media WebRTC transport encryption ile korunur.

## 9. Dayanıklılık ve Hata Yönetimi

| Olay | Davranış |
|---|---|
| Android bağlantısı 3 saniye kesilir | Film otomatik pause olur; ICE restart başlar. |
| Android geri gelir | Oda 10 dakika korunur; authoritative state yeniden gönderilir. |
| Direct P2P kurulamaz | TURN relay otomatik denenir. |
| TURN da başarısız olur | Film başlamaz; chat/signaling açıksa tanısal bağlantı mesajı gösterilir ve kontrollü retry sunulur. |
| Bandwidth düşer | Bitrate, sonra 1080→720→360 çözünürlük, sonra frame rate düşürülür. Voice önceliği korunur. |
| Capture izni reddedilir | Oda recoverable waiting state'te kalır; eksik izin açıkça gösterilir. |
| Host kaynağı kapanır | Film pause/end olur; Android bilgilendirilir; 10 dakikalık reconnect penceresi korunur. |
| Seek yapılır | Android seeking durumu gösterir; host seek sonrası keyframe ister ve authoritative state yayınlar. |
| Duplicate/stale komut gelir | `commandId` ve `baseRevision` ile güvenli biçimde yok sayılır veya güncel state döndürülür. |
| Backend restart olur | MVP odası sona erer; istemciler yeniden oda oluşturulmasını ister. |

Reconnect retry aralıkları 0,5 s, 1 s, 2 s, 4 s ve en fazla 8 s olarak exponential backoff uygular. Kullanıcı manuel olarak daha erken yeniden deneyebilir.

## 10. Adaptif Kalite

Başlangıç profili 720p/30 fps'dir.

- **360p:** yaklaşık 0,4–1,0 Mbps video
- **720p:** yaklaşık 1,5–3,5 Mbps video
- **1080p:** yaklaşık 3,5–7,0 Mbps video
- **Voice Opus:** bağlantı kalitesine göre yaklaşık 24–48 Kbps

WebRTC congestion control ve receiver feedback bitrate'i yönetir. Profile yükselmek için bağlantının en az 15 saniye stabil olması gerekir; ciddi packet loss veya queue growth görüldüğünde düşüş daha hızlı uygulanır. Voice için ayrı bitrate rezervi ve daha yüksek öncelik vardır.

## 11. API ve Protokol Yüzeyi

### HTTP

- `POST /v1/rooms` — oda ve host session oluşturur
- `POST /v1/rooms/join` — tek kullanımlık invite ile viewer session oluşturur
- `POST /v1/rooms/{roomId}/turn-credentials` — kısa ömürlü TURN credential döndürür
- `DELETE /v1/rooms/{roomId}` — host tarafından odayı kapatır

### WebSocket event sınıfları

- `presence.*`
- `signal.offer`, `signal.answer`, `signal.ice`
- `playback.command`
- `playback.state`
- `chat.message`
- `quality.changed`
- `room.ended`
- `error.protocol`

Her event `protocolVersion`, `eventId`, `roomId`, `actorId`, `sentAt` ve tip güvenli payload içerir. TypeScript tarafında JSON Schema/Zod tek kaynak olur; Swift ve Dart modelleri aynı şemadan üretilir veya contract testleriyle doğrulanır.

## 12. Test Stratejisi

### Unit testler

- Room state machine geçişleri
- Command ordering, revision ve idempotency
- Invite token expiry ve single-use davranışı
- Quality profile hysteresis
- Retry/backoff
- HTML5 player adapter

### Integration testler

- Backend signaling akışı
- Host/viewer authentication ve room capacity
- Forced TURN bağlantısı
- Chrome offscreen document lifecycle
- Native Messaging kimlik doğrulaması
- Flutter WebRTC track mapping

### Uçtan uca test matrisi

- Yerel MP4/H.264 ve MOV/H.265 kaynakları
- Korumasız Chrome HTML5 video
- Direct P2P ve zorlanmış TURN
- Wi-Fi ↔ cellular geçişi
- 360p, 720p ve 1080p kalite geçişleri
- Capture/microphone izin reddi
- Android lock/background/foreground
- Mac app veya source kapanması
- Aynı anda verilen çakışan play/pause/seek komutları
- 30 dakikalık hızlı test ve 2 saatlik soak test

### Kabul kriterleri

- Tipik bağlantıda invite açıldıktan sonra ilk görüntü 10 saniye içinde gelir.
- Direct bağlantı başarısız olduğunda TURN fallback kullanıcı müdahalesi istemez.
- 3 saniyelik viewer kaybında host playback otomatik pause olur.
- Reconnect başarılı olduğunda Android güncel authoritative state'i alır.
- Movie ve microphone ayrı mute/volume kontrolleriyle yönetilir.
- Backend media dosyası veya media payload kaydetmez.
- İki saatlik testte crash, kontrol kilitlenmesi veya sürekli kalite salınımı oluşmaz.

## 13. Dağıtım Modeli

- Backend tek container olarak TLS reverse proxy arkasında çalışır.
- coturn public IP üzerinde ayrı servis olur.
- Android uygulaması ilk aşamada doğrudan test cihazına yüklenir; Play Store dağıtımı MVP doğrulamasından sonradır.
- macOS uygulaması geliştirme sırasında local signing ile çalışır; paylaşım gerekiyorsa Developer ID signing ve notarization sonraki release işidir.
- Chrome extension geliştirme aşamasında unpacked yüklenir; Web Store yayını kişisel kullanım için gerekli değildir.

## 14. Uygulama Sırası

Proje tek seferde tüm özelliklerle yazılmaz. Aşağıdaki dikey dilimler sırayla doğrulanır:

1. **Protocol + room backend:** iki client arasında signaling, chat ve authoritative command/state.
2. **Chrome tab → Android:** tab video/audio, direct WebRTC ve TURN fallback.
3. **Voice:** ayrı microphone track'leri, mute ve echo kontrolü.
4. **Native local-file host:** Swift player, H.264/Opus WebRTC output ve remote controls.
5. **Adaptive quality + reconnect:** 360/720/1080 ladder, ICE restart ve auto-pause.
6. **Polish/security:** invite hardening, permission UX, soak test, packaging.
7. **Video call:** iki yönlü camera track ve Android overlay; MVP sonrası.

Her dilim gerçek Mac ve Android cihazda kabul testini geçmeden sonraki dilime geçmez.

## 15. Ana Riskler ve Azaltmalar

- **DRM capture engeli:** destek dışı olarak açıkça belgelenir; yerel ve korumasız kaynaklara odaklanılır.
- **macOS codec çeşitliliği:** AVFoundation ana yol, decode/transcode adapter ayrı sınırdır; lisans incelemesi olmadan üçüncü taraf codec paketi dağıtılmaz.
- **Extension service worker suspension:** media ve WebRTC ömrü offscreen document'ta tutulur.
- **TURN bandwidth maliyeti:** yalnızca fallback; bitrate sınırları ve usage metriği uygulanır.
- **Echo:** movie/voice track ayrımı, AEC ve kulaklık önerisi.
- **Solo geliştirici kapsamı:** iki kullanıcı, tek aktif kaynak ve voice-first MVP sınırı korunur.
- **WebRTC platform farkları:** ilk vertical slice gerçek cihazda codec negotiation ve forced TURN spike'ı içerir.

## 16. Kaynaklar

- Teleparty public product behavior: https://www.teleparty.com/
- Chrome `tabCapture`: https://developer.chrome.com/docs/extensions/reference/api/tabCapture
- Chrome offscreen documents: https://developer.chrome.com/docs/extensions/reference/api/offscreen
- Screen Capture API: https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia
- WebRTC TURN overview: https://webrtc.org/getting-started/turn-server

## 17. Onaylanmış Kararlar Özeti

- macOS + Android
- Chrome extension + native macOS helper
- Yerel dosya + Chrome tab kaynakları
- Farklı lokasyonlarda internet kullanımı
- İlk sürümde text + voice; video call sonraki aşama
- Her iki kullanıcı playback kontrolü verebilir
- Hybrid P2P broadcaster + TURN fallback
- Swift + Flutter + TypeScript
- Her oturum için tek kullanımlık invite link
- İki cihazlık oda
- Backend media depolamaz
- Adaptif 360p/720p/1080p
- Viewer kopunca 3 saniye sonra auto-pause
