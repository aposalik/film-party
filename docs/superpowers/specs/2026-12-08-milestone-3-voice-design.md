# Milestone 3 Voice — Sistem Tasarımı

**Tarih:** 2026-12-08  
**Durum:** Onaylandı  
**Kapsam:** Chrome tab host ↔ Android viewer arasında çift yönlü, izin kontrollü voice

## 1. Amaç

Milestone 2'de doğrulanan tek `RTCPeerConnection` film akışını, film media'sını bozmadan çift yönlü konuşma ile genişletmek.

Başarı durumu:

- Host ve viewer mikrofonları başlangıçta kapalıdır; izin istenmez.
- Her taraf kendi mikrofonunu açık bir kullanıcı eylemiyle etkinleştirir.
- Movie video, movie audio, host voice ve viewer voice ayrı WebRTC track'leridir.
- Movie ve voice ayrı mute/volume kontrollerine sahiptir.
- Movie pause/seek işlemleri voice görüşmesini kesmez.
- Direct ve TURN bağlantılarında aynı davranış korunur.
- Mikrofon reddi veya kaybı film oturumunu sonlandırmaz.

## 2. Kapsam dışı

- Kamera veya görüntülü görüşme
- İkiden fazla katılımcı ve SFU
- Arka planda sürekli Android mikrofon yayını için foreground service
- Voice kaydı, transkripsiyon veya backend media işleme
- Native macOS file-host voice entegrasyonu
- Özel DSP, server-side mixing veya kusursuz hoparlör echo izolasyonu garantisi

## 3. Seçilen yaklaşım

Tek peer connection üzerinde ayrı Unified Plan transceiver/track'leri kullanılacaktır.

Alternatifler:

- Ayrı voice peer connection, ek ICE/TURN ve reconnect karmaşıklığı nedeniyle reddedildi.
- Voice'u movie audio ile mix etmek, bağımsız kontrol ve echo sınırlarını bozduğu için reddedildi.

Bu yaklaşım mevcut signaling, STUN/TURN ve lifecycle akışını korur. Backend voice media görmez; yalnızca signaling ve küçük voice durum event'lerini relay eder.

## 4. Track modeli

Mantıksal media katmanları:

| Kimlik | Yön | Tür | Amaç |
|---|---|---|---|
| `wt-movie` | host → viewer | video + audio | Tab görüntüsü ve tab sesi |
| `wt-host-voice` | host → viewer | audio | Host mikrofonu |
| `wt-viewer-voice` | viewer → host | audio | Android mikrofonu |

Track sınıflandırması yalnızca sıra numarasına dayanmaz. MediaStream kimliği ve transceiver kaydı birlikte kullanılır. Her peer, teklif oluşturulurken m-line/transceiver rol eşlemesini session içinde saklar.

## 5. Negotiation yaşam döngüsü

Host offerer olarak kalır.

İlk offer oluşturulmadan önce:

1. Movie video `sendonly` transceiver mevcut tab video track'iyle oluşturulur.
2. Movie audio `sendonly` transceiver mevcut tab audio track'iyle oluşturulur.
3. Host voice için track'siz Opus `sendonly` transceiver ayrılır.
4. Viewer voice için track'siz Opus `recvonly` transceiver ayrılır.

Android offer'ı kabul ederken karşılık gelen host voice receiver ve viewer voice sender transceiver'larını kaydeder. Viewer voice sender başlangıçta track taşımaz fakat yön ve codec answer içinde negotiate edilir.

Mikrofon etkinleştirildiğinde aynı türdeki sender üzerinde `replaceTrack(microphoneTrack)` kullanılır. Kapatıldığında `replaceTrack(null)` çağrılır ve local track durdurulur. Normal enable/disable akışı renegotiation başlatmaz.

Bu varsayım Chrome ve `flutter_webrtc` entegrasyon testleriyle doğrulanır. Bir platform track'siz negotiated sender üzerinde `replaceTrack` desteklemezse fallback, yalnızca host'un yeni offer ürettiği kontrollü renegotiation'dır; viewer bağımsız offer üretmez.

## 6. Mikrofon izin ve durum modeli

Her taraf şu local durum makinesini kullanır:

- `off`: izin istenmedi veya mic tamamen kapatıldı
- `requesting`: platform izin/device isteği sürüyor
- `live`: track sender'a bağlı ve açık
- `muted`: track bağlı fakat `enabled=false`
- `denied`: kullanıcı izni reddetti
- `unavailable`: cihaz yok, track sonlandı veya capture başarısız

Kurallar:

- Session başlangıcında durum `off` olur.
- Yalnızca **Mikrofonu aç** eylemi `getUserMedia` çağırır.
- Mute, aktif track'i durdurmaz; hızlı unmute için `enabled` değişir.
- **Mikrofonu kapat** sender'ı boşaltır ve track'i durdurur.
- Leave/room end her local mikrofon track'ini durdurur.
- Tam session retry sonrasında mikrofon otomatik başlamaz; kullanıcı yeniden etkinleştirir.

## 7. Audio constraints ve echo yönetimi

Her iki mikrofon şu intent ile istenir:

- `echoCancellation: true`
- `noiseSuppression: true`
- `autoGainControl: true`
- video: kapalı

Host tarafında:

- Tab audio, mevcut `AudioContext` monitor yolunda kalır.
- Viewer voice ayrı `MediaStreamSource → GainNode → destination` zincirinde çalınır.
- Movie ve viewer voice gain değerleri birbirinden bağımsızdır.

Android tarafında:

- Movie audio ve host voice farklı remote track olarak tutulur.
- `flutter_webrtc` track-level volume API'si ile ayrı ses seviyesi uygulanır.
- Hoparlör varsayılan olarak korunur; kulaklık kullanımı UI'da önerilir.

AEC en iyi çaba davranışıdır; tüm cihaz ve ses seviyelerinde kusursuz izolasyon garanti edilmez.

## 8. Control plane voice durumu

Remote UI göstergelerinin RTP sessizliğine göre tahmin edilmemesi için protokole iki event eklenir:

- Client → backend: `voice.state` payload `{ enabled: boolean, muted: boolean }`
- Backend → peer: `voice.state` payload `{ from: "host" | "viewer", enabled: boolean, muted: boolean }`

Backend:

- Authenticated role bilgisinden `from` alanını üretir.
- Payload boyutunu ve boolean alanları schema ile doğrular.
- Event'i yalnızca karşı role relay eder; persistence yapmaz.
- Peer yoksa event'i sessizce düşürmek yerine mevcut signaling davranışıyla uyumlu `PEER_UNAVAILABLE` döndürür.
- Rate limit voice toggle spam'ini sınırlar.

Voice media, cihaz adı veya permission ayrıntısı bu event'e girmez.

## 9. Chrome extension değişiklikleri

Offscreen document:

- Movie stream ile microphone stream'i ayrı sahiplenir.
- Voice sender/receiver ve stream kimliklerini session içinde kaydeder.
- Viewer voice için ayrı gain graph oluşturur.
- `ENABLE_HOST_MIC`, `SET_HOST_MIC_MUTED`, `DISABLE_HOST_MIC`, `SET_VIEWER_VOICE_VOLUME` mesajlarını işler.
- Mic track `ended` olduğunda sender'ı boşaltır ve durum bildirir.

Service worker/popup:

- Mic eylemleri popup'taki doğrudan kullanıcı gesture'ından başlar.
- Session storage yalnızca mic durumunu tutar; cihaz bilgisi veya stream/track nesnesi tutmaz.
- Popup, film bağlantısı ve voice durumunu ayrı gösterir.
- Permission reddi capture oturumunu kapatmaz.

Manifest'teki mevcut `USER_MEDIA`, `WEB_RTC` ve `AUDIO_PLAYBACK` offscreen nedenleri korunur. Yeni geniş host permission eklenmez.

## 10. Android değişiklikleri

Platform:

- Manifest'e `android.permission.RECORD_AUDIO` eklenir.
- Runtime permission yalnızca mic enable eyleminde istenir.

`WebRtcViewer`:

- Remote movie, host voice ve local viewer voice track'lerini ayrı alanlarda tutar.
- Viewer voice sender'a `replaceTrack` uygular.
- Local track mute/disable/cleanup işlemlerini tek bir voice API arkasında toplar.
- Host voice track volume/mute kontrolünü expose eder.
- Track/device failure event'lerini controller'a stream olarak iletir.

`WatchController`:

- Local ve remote voice state'lerini tutar.
- Permission/device hatalarını film phase'inden bağımsız yönetir.
- Control plane `voice.state` gönderir ve peer state event'ini işler.

UI:

- Watch controls alanına local mic aç/kapat ve mute butonu eklenir.
- Host voice için ayrı mute/volume kontrolü bulunur.
- `off`, `requesting`, `live`, `muted`, `denied`, `unavailable` durumları kısa ve erişilebilir label'larla gösterilir.
- Fullscreen overlay en az local mic mute durumunu gösterir.

## 11. Hata ve reconnect davranışı

- Permission reddi: movie devam eder, mic `denied` olur, tekrar deneme eylemi sunulur.
- Mic cihazı yok: movie devam eder, mic `unavailable` olur.
- Local track sonlandı: sender `null` yapılır, peer'e disabled state gönderilir.
- Remote voice track kaybı: remote voice kontrolü disabled görünür; movie etkilenmez.
- ICE disconnected/failed: mevcut Milestone 2 connection davranışı korunur.
- Tam peer replacement/retry: movie yeniden negotiate edilir; mikrofonlar güvenlik için `off` döner.
- Room end/leave: tüm mic track'leri, gain node'ları ve stream referansları kapatılır.

## 12. Güvenlik ve gizlilik

- Mikrofon hiçbir koşulda otomatik başlamaz.
- Aktif mic görünür ve sürekli bir UI göstergesine sahiptir.
- Permission, cihaz label'ı, SDP, token veya track ID loglanmaz.
- Voice media yalnızca DTLS-SRTP WebRTC yolunda taşınır.
- Backend voice payload kaydetmez veya işler.
- Test logları credential ve SDP içermez.

## 13. Test stratejisi

### Unit/component

- Protocol schema: geçerli/geçersiz `voice.state`, role spoof engeli, boyut/rate limit.
- Backend relay: yalnızca karşı role iletim, peer unavailable ve unauthenticated rejection.
- Chrome: transceiver registry, track sınıflandırma, replace/mute/disable ve cleanup.
- Android: voice state reducer, sender replace, permission denial ve cleanup.
- UI: mic default-off, live/muted/denied state, ayrı remote volume kontrolü.

### Integration

- Track'siz voice transceiver'lar initial offer/answer içinde negotiate edilir.
- Her iki platformda sonradan `replaceTrack` renegotiation olmadan RTP başlatır.
- Movie pause sırasında voice track'leri bağlı kalır.
- Bir taraf mic kapatınca diğer media track'leri etkilenmez.

### E2E kabul matrisi

- Direct ICE: host mic → Android ve Android mic → host
- Forced TURN: aynı çift yönlü voice akışı
- Her iki mic başlangıçta kapalı; enable öncesi permission prompt yok
- Tek taraf permission deny; movie ve diğer taraf voice devam eder
- Local mute/unmute ve remote state göstergesi
- Movie ve voice volume/mute bağımsızlığı
- Mic device/track ended sonrası movie-only devam
- Leave/room end sonrası platform mic göstergesi kapanır
- Log/UI hierarchy içinde credential veya SDP yok

## 14. Teslim sınırı

Milestone 3 tamamlandığında Chrome tab host ve Android viewer arasında çift yönlü voice gerçek cihazda direct ve forced TURN ile doğrulanmış olur. Native macOS file host, adaptive quality ve reconnect iyileştirmeleri sonraki dilimlerde kalır.
