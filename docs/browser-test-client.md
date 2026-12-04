# İki sekmeli tarayıcı test istemcisi

## Amaç ve kapsam

`/test-client`, Watch Together Milestone 1 control plane'ini iki tarayıcı sekmesinde görsel olarak doğrulamak için hazırlanmış tanılama arayüzüdür. Host ve viewer rollerini, oda yaşam döngüsünü, WebSocket kimlik doğrulamasını, presence, signaling relay, sohbet ve host-authoritative playback akışını çalıştırır.

Bu istemci **medya yakalamaz veya taşımaz**. SDP/ICE düğmeleri yalnızca şema-geçerli kontrol mesajları üretir; gerçek `RTCPeerConnection`, ekran paylaşımı, video veya ses track'i oluşturmaz.

## Çalıştırma

Repository kökünde:

```bash
npm install
npm run dev:backend
```

Ardından `http://127.0.0.1:3000/test-client` adresini açın. Root `/` yolu aynı sayfaya yönlendirir.

`npm run dev:backend`, protocol ve test-client paketlerini önce build eder, ardından backend'i watch modunda başlatır. Test-client kaynaklarını değiştirdikten sonra tarayıcıda yeni çıktıyı görmek için şu komutu yeniden çalıştırın:

```bash
npm run build -w @watch-together/test-client
```

## İki sekmeli akış

1. Host sayfasında **CREATE TEST ROOM** düğmesine basın.
2. WebSocket kimlik doğrulaması tamamlandığında status alanı `AUTHENTICATED` olur.
3. **OPEN VIEWER TAB** ile viewer sekmesini açın. Popup engellenirse **COPY INVITE** ile bağlantıyı kopyalayıp yeni sekmede açın.
4. Presence circuit üzerinde host ve viewer düğümlerinin `CONNECTED` olduğunu doğrulayın.
5. İki sekmeden SDP offer/answer veya ICE probe gönderin; yalnız karşı rolün event console'unda görünmelidir.
6. Chat mesajı gönderin; iki sekmede de aynı mesaj görünür.
7. Viewer sekmesinden play/pause/seek komutu gönderin. Host'ta `AUTO-APPLY VIEWER COMMANDS` açıksa host bir sonraki authoritative revision'ı otomatik yayınlar.
8. Host sekmesinde state alanlarını değiştirip **PUBLISH NEXT REVISION** ile manuel state gönderin.
9. Host sekmesinde **END ROOM** ile iki socket'e `room.ended` gönderildiğini ve bağlantıların kapandığını doğrulayın.

## Credential güvenliği

- Host ve viewer credential'ları yalnız tab memory'sinde tutulur; `localStorage` veya `sessionStorage` kullanılmaz.
- Viewer daveti URL query'sine yazılmaz. Oda invite token'ı fragment içindedir ve viewer bootstrap'tan hemen sonra address bar'dan silinir.
- Event console, `session.authenticate` payload'unu `[redacted]` olarak kaydeder.
- **COPY INVITE**, clipboard'a geçici bir credential yazar; kullandıktan sonra clipboard'ı temizlemek operatörün sorumluluğundadır.
- Control UI Portal üzerinden çalışırken portal erişim query'si viewer tab'a aktarılır; oda token'ı yine yalnız fragment'ta kalır.
- Sunucu HTML/JS/CSS yanıtlarını `no-store`, strict CSP, `no-referrer` ve `nosniff` header'larıyla sunar.

## Arayüz araçları

- **Presence circuit:** iki role ait bağlantı durumunu gösterir.
- **Signal probes:** sentetik fakat protokol-geçerli SDP/ICE mesajları gönderir.
- **Playback authority:** viewer command ve host state revision akışını gösterir.
- **Room chat:** backend'in newest-100 chat sınırını kullanır.
- **Wire event console:** inbound, outbound ve system olaylarını filtreler; en fazla 200 redacted kayıt tutar.

## Doğrulama

```bash
npm test
npm run typecheck
npm run build
git diff --check
```

Test-client paketi link/fragment güvenliğini, credential redaction'ı, event sınırını, playback reducer'ını ve wire envelope yardımcılarını test eder. Backend testleri static asset allowlist, güvenlik header'ları ve root yönlendirmesini doğrular. Canlı smoke akışı host/viewer auth, signaling, chat, playback command/state ve room termination'ı iki gerçek WebSocket bağlantısıyla çalıştırır.

## Bilinen sınırlar

- UI bir ürün istemcisi değil, geliştirici test harness'idir.
- State yalnız in-memory backend process'inde yaşar ve restart'ta kaybolur.
- Gerçek WebRTC negotiation, medya capture/transport, TURN ve mobil/macOS uygulamaları bu kapsamda değildir.
