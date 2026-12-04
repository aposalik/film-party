# Control Plane geliştirme ve işletim notları

## Kapsam

Milestone 1, iki kişilik (bir `host`, bir `viewer`) oda yaşam döngüsünü sağlayan backend control plane'i kapsar: HTTP ile oda oluşturma/katılma/sonlandırma; kimlik doğrulamalı WebSocket üzerinden signaling, sohbet ve host-authoritative playback mesajları.

Bu sürüm **medya taşımaz veya yakalamaz**. WebRTC medya track'leri, TURN kimlik bilgileri, Chrome/macOS/Android capture ve istemci uygulamaları bu milestone'da yoktur.

## Gereksinimler ve kurulum

- Node.js `>=22.12`
- npm

```bash
cp .env.example .env
npm install
npm test
npm run typecheck
npm run build
npm run dev:backend
```

`server.ts`, varsa repository kökündeki `.env` dosyasını Node 22'nin yerleşik yükleyicisiyle okur. Mevcut process environment değerleri geçerliliğini korur.

Backend çalışırken `/` yolu `/test-client` adresine yönlendirir. Bu iki sekmeli geliştirici arayüzü host/viewer kontrol akışlarını medya olmadan görsel test eder. Kullanım ve güvenlik ayrıntıları için [`browser-test-client.md`](./browser-test-client.md) belgesine bakın.

### Yapılandırma

- `HOST`: Dinlenecek arayüz. Yerel geliştirme varsayılanı `127.0.0.1`.
- `PORT`: `1..65535` arası HTTP/WebSocket portu.
- `PUBLIC_BASE_URL`: Davet bağlantılarının public kökü. Yalnızca `http`/`https` kabul edilir; kullanıcı adı/parola, query veya fragment içeremez. Reverse proxy arkasında gerçek ve güvenli dış URL kullanılmalıdır.

Backend `trustProxy` açmaz; HTTP admission kararları doğrudan bağlantının `request.ip` değeriyle verilir.

## HTTP API

| Metot | Yol | Başarı | Notlar |
|---|---|---:|---|
| `GET` | `/health` | `200` | Tam yanıt: `{"status":"ok","protocolVersion":1}`; `Cache-Control: no-store`. |
| `POST` | `/v1/rooms` | `201` | Host token ve fragment içinde tek kullanımlık viewer daveti üretir. |
| `POST` | `/v1/rooms/join` | `200` | Body: `roomId`, `inviteToken`; viewer token döner. |
| `DELETE` | `/v1/rooms/:roomId` | `204` | Yalnızca tam `Authorization: Bearer <base64url-token>` host credential'ı kabul edilir. |

Kararlı hata kodları:

- `400 INVALID_REQUEST`: geçersiz UUID/body.
- `401 UNAUTHORIZED`: DELETE credential'ı eksik/bozuk/geçersiz veya oda bilinmiyor/bitmiş; oda varlığını açığa çıkarmaz.
- `403 HOST_REQUIRED`: viewer credential'ı ile sonlandırma denemesi.
- Join için `401 INVALID_INVITE`, `404 ROOM_NOT_FOUND`, `409 INVITE_CONSUMED`, `410 INVITE_EXPIRED`.
- `429 RATE_LIMITED`: action'a özel HTTP admission bütçesi tükendi.
- Beklenmeyen hatalar güvenli `500 INTERNAL_ERROR` yanıtına çevrilir.

Aşağıdaki örnekler bilerek geçersizdir. Gerçek token'ları dokümana, loglara veya shell history'ye yapıştırmayın:

```bash
# Geçersiz UUID -> 400
curl -i -X DELETE http://127.0.0.1:3000/v1/rooms/not-a-uuid \
  -H 'Authorization: Bearer INVALID_EXAMPLE_TOKEN'

# Geçersiz join body/token -> 400
curl -i -X POST http://127.0.0.1:3000/v1/rooms/join \
  -H 'content-type: application/json' \
  --data '{"roomId":"not-a-uuid","inviteToken":"INVALID_EXAMPLE_TOKEN"}'
```

Gerçek credential ile işlem yaparken history tutmayan güvenli bir API istemcisi veya kontrollü secret girişi kullanın; token'ı URL/query/body ile DELETE endpoint'ine taşımayın.

## WebSocket protokolü

Yol: `/v1/rooms/:roomId/socket`

- Query string kabul edilmez.
- İlk mesaj `session.authenticate` olmalı; token yalnızca bu ilk WebSocket mesajında gönderilir.
- Tüm mesajlar `protocolVersion: 1` envelope'u ve şema doğrulaması kullanır.
- Oda başına en fazla bir aktif host ve bir aktif viewer vardır.
- SDP/ICE yalnızca karşı role relay edilir; sohbet iki role yayınlanır.
- Viewer playback komutu host'a gider; yalnızca host'un ardışık revision taşıyan state'i authoritative olarak yayınlanır.
- Mesaj, byte, bağlantı ve backpressure sınırları realtime katmanında uygulanır.

## Yaşam döngüsü ve kapanış

Host DELETE işlemi oda store'unda atomik olarak `endedAtMs` yazar. Kazanan sonlandırmadan sonra auth, join, sohbet ve playback mutasyonları commit edemez. Bağlı iki role şema-geçerli `room.ended {reason:"host-ended"}` gönderilir, ardından socket'ler temiz biçimde kapatılır.

Retention sweep varsayılan olarak 60 saniyede bir çalışır, injected clock kullanır ve üst üste binmez. Bitmiş oda kayıtları tam 15 dakika tutulur; kullanılmamış davet ve reconnect expiry kuralları da aynı sweep ile temizlenir. Sweep hataları credential/internal ayrıntı olmadan sabit sınıflandırmayla loglanır.

`SIGINT`/`SIGTERM` kapanışı idempotenttir: timer durdurulur, devam eden sweep en fazla 5 saniye beklenir, bağlı client'lara oda başına benzersiz event ID taşıyan `room.ended {reason:"server-restart"}` gönderilip WebSocket'ler `1012` ile kapatılır ve sonra Fastify kapanır. Genel kapanış 10 saniye içinde tamamlanmaz veya `app.close()` hata verirse süreç başarısız (`exitCode=1`) işaretlenir ve kalan HTTP/WebSocket bağlantıları best-effort zorla kapatılır; hata ayrıntıları loglanmaz.

## Admission ve mevcut sınırlar

Create, join ve delete için birbirinden bağımsız per-IP ve global token bucket'lar vardır. IP state'i bounded LRU map'te tutulur. Varsayılanlar normal iki kişilik kullanımı etkilemeyecek burst/refill alanı bırakırken sustained room creation büyümesini sınırlar.

Store, scheduler ve admission state'i tek process içi memory'dedir. Birden fazla instance ortak oda/admission state'i paylaşmaz; restart'ta aktif oda verisi kaybolur. Üretim ölçeklemesi için atomik store işlemlerini transaction/Lua/CAS semantiğini koruyan ortak bir backend'e taşımak gerekir.

## Doğrulama

```bash
npm test
npm run typecheck
npm run build
npm test -w @watch-together/backend
npm test -w @watch-together/protocol
npm test -w @watch-together/test-client
git diff --check
git status --short --branch
```

Güncel teslim backend control plane ve geliştirici browser test harness'ini içerir; ürün seviyesi macOS/Android istemcisi veya medya capture/transport implementasyonu içermez.
