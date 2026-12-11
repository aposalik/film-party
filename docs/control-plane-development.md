# Control Plane geliştirme ve işletim notları

## Kapsam

Control plane, iki kişilik (bir `host`, bir `viewer`) oda yaşam döngüsünü sağlar: HTTP ile oda oluşturma/katılma/sonlandırma; kimlik doğrulamalı WebSocket üzerinden signaling, sohbet, host-authoritative playback ve geçici `voice.state` metadata relay'i.

Backend **medya yakalamaz, decode etmez, mix etmez veya saklamaz**. Film ve voice track'leri istemciler arasında WebRTC ile taşınır; TURN kullanılırsa backend yalnızca kısa ömürlü TURN credential endpoint'ini sunar, media plane TURN sunucusundadır.

## Gereksinimler ve kurulum

- Node.js `>=22.12.0`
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

Backend çalışırken `/` yolu `/test-client` adresine yönlendirir. Bu iki sekmeli geliştirici arayüzü control-plane akışlarını medya olmadan görsel test eder. Ayrıntılar için [`browser-test-client.md`](./browser-test-client.md) belgesine bakın.

### Yapılandırma

- `HOST`: Dinlenecek arayüz. Yerel geliştirme varsayılanı `127.0.0.1`.
- `PORT`: `1..65535` arası HTTP/WebSocket portu; varsayılan `3000`.
- `PUBLIC_BASE_URL`: Davet bağlantılarının public kökü. Yalnızca `http`/`https` kabul edilir; kullanıcı adı/parola, query veya fragment içeremez.
- `TURN_SECRET`: En az 32 karakterlik TURN shared secret. Shell history veya loglara yazılmamalıdır.
- `TURN_URLS`: Virgülle ayrılmış `turn:`/`turns:` URL'leri; URI içinde credential kabul edilmez.
- `TURN_TTL_SECONDS`: `60..86400`; varsayılan `3600`.

`TURN_SECRET` ve `TURN_URLS` birlikte tanımlanır; ikisi de yoksa `/v1/rooms/:roomId/turn-credentials` route'u kaydedilmez. Backend `trustProxy` açmaz; HTTP admission kararları doğrudan bağlantının `request.ip` değeriyle verilir.

## HTTP API

| Metot | Yol | Başarı | Notlar |
|---|---|---:|---|
| `GET` | `/health` | `200` | Tam yanıt: `{"status":"ok","protocolVersion":1}`; `Cache-Control: no-store`. |
| `POST` | `/v1/rooms` | `201` | Host token ve fragment içinde tek kullanımlık viewer daveti üretir. |
| `POST` | `/v1/rooms/join` | `200` | Body: `roomId`, `inviteToken`; viewer token döner. |
| `POST` | `/v1/rooms/:roomId/turn-credentials` | `200` | Host/viewer Bearer token ister; TURN açıksa kısa ömürlü credential döner. |
| `DELETE` | `/v1/rooms/:roomId` | `204` | Yalnızca host Bearer credential'ı kabul edilir. |

Kararlı hata kodları:

- `400 INVALID_REQUEST`: geçersiz UUID/body.
- `401 UNAUTHORIZED`: credential eksik/bozuk/geçersiz veya oda bilinmiyor/bitmiş; oda varlığını açığa çıkarmaz.
- `403 HOST_REQUIRED`: viewer credential'ı ile sonlandırma denemesi.
- Join için `401 INVALID_INVITE`, `404 ROOM_NOT_FOUND`, `409 INVITE_CONSUMED`, `410 INVITE_EXPIRED`.
- `429 RATE_LIMITED`: action'a özel HTTP admission bütçesi tükendi.
- Beklenmeyen hatalar güvenli `500 INTERNAL_ERROR` yanıtına çevrilir.

Aşağıdaki örnek credential bilerek geçersizdir. Gerçek token'ları dokümana, loglara veya shell history'ye yapıştırmayın:

```bash
curl -i -X DELETE http://127.0.0.1:3000/v1/rooms/not-a-uuid \
  -H 'Authorization: Bearer INVALID_EXAMPLE_TOKEN'

curl -i -X POST http://127.0.0.1:3000/v1/rooms/join \
  -H 'content-type: application/json' \
  --data '{"roomId":"not-a-uuid","inviteToken":"INVALID_EXAMPLE_TOKEN"}'
```

## WebSocket protocol v1

Yol: `/v1/rooms/:roomId/socket`

- Query string kabul edilmez.
- Her envelope tam olarak `protocolVersion`, UUID `eventId`, canonical ISO-8601 UTC `sentAt`, `type` ve tipe özgü `payload` alanlarını taşır.
- Şemalar strict'tir: eksik, yanlış tipte veya fazladan alan `INVALID_MESSAGE` üretir ve bağlantı `4400` ile kapanır.
- İlk mesaj, bağlantıdan sonraki 5 saniye içinde `session.authenticate` olmalıdır. Auth öncesinde başka mesaj `4401`; geçersiz credential `4403`; aynı role ait ikinci aktif socket `4409` ile kapanır.
- Oda başına en fazla bir aktif host ve bir aktif viewer vardır.
- SDP/ICE yalnızca karşı role relay edilir; sohbet iki role yayınlanır.
- Viewer playback komutu host'a gider; yalnızca host'un ardışık revision taşıyan state'i authoritative olarak yayınlanır.

### Strict `voice.state` sözleşmesi

Client → backend için tam protocol-v1 envelope örneği:

```json
{
  "protocolVersion": 1,
  "eventId": "00000000-0000-4000-8000-000000000001",
  "sentAt": "2026-12-10T07:30:00.000Z",
  "type": "voice.state",
  "payload": {
    "enabled": true,
    "muted": false
  }
}
```

Backend → karşı peer için tam protocol-v1 envelope örneği:

```json
{
  "protocolVersion": 1,
  "eventId": "00000000-0000-4000-8000-000000000002",
  "sentAt": "2026-12-10T07:30:00.001Z",
  "type": "voice.state",
  "payload": {
    "from": "viewer",
    "enabled": true,
    "muted": false
  }
}
```

Kurallar:

- Client payload'ı yalnızca `enabled` ve `muted` boolean alanlarını içerir. Client'ın `from` eklemesi role spoof girişimidir ve strict schema tarafından reddedilir.
- Backend `from` değerini authenticate edilmiş socket rolünden (`host` veya `viewer`) üretir; client kimliğine güvenmez.
- İnvariant: `enabled == false` iken `muted` yalnızca `false` olabilir. `{ "enabled": false, "muted": true }` geçersizdir.
- Backend yeni server `eventId`/`sentAt` üretir ve event'i yalnızca karşı role gönderir; gönderene echo veya oda broadcast'i yapmaz.
- Karşı peer bağlı/açık değilse gönderen `error.protocol` içinde `PEER_UNAVAILABLE` alır. Voice state store'a yazılmaz ve sonradan bağlanan peer için replay edilmez.
- Auth olmadan `voice.state` gönderilemez. Auth öncesi mesaj kapanış davranışı yukarıdakiyle aynıdır.

### Boyut ve rate limit

`voice.state`, genel frame limitlerine ek olarak socket başına bağımsız dual token bucket kullanır:

- mesaj kapasitesi: `12`, refill: `2 mesaj/saniye`;
- byte kapasitesi: `32 KiB`, refill: `4 KiB/saniye`.

Her kabul edilen event hem mesaj hem byte token'ı tüketir. Bucket aşılırsa backend schema-geçerli `RATE_LIMITED` protocol hatasını best-effort gönderir ve socket'i `4408` ile kapatır. Ayrıca WebSocket inbound `maxPayload` değeri `1,100,000` byte, işleme kuyruğu sınırı `16` frame / `2,200,000` byte ve frame başına socket/room/global bucket'ları vardır. Voice envelope'unun sabit küçük payload'ı bu üst sınırları genişletmez.

### Voice yaşam döngüsü sırası

1. Client WebSocket'i query olmadan açar ve ilk envelope olarak `session.authenticate` yollar.
2. Backend credential'dan role'ü belirler, `session.authenticated` ve güncel `presence.snapshot` üretir.
3. Host initial Unified Plan offer'ı, viewer answer'ı ve iki yönlü ICE relay'i ile film/voice transceiver'ları negotiate edilir.
4. Mikrofon varsayılan olarak kapalıdır. Kullanıcı mic'i açıkça etkinleştirince istemci local track'i bağlar ve auth tamamlandıysa `voice.state {enabled:true, muted:false}` yollar.
5. Mute/unmute aynı track üzerinde yalnızca state değiştirir. Tam disable `voice.state {enabled:false, muted:false}` gönderir ve local track'i durdurur.
6. Retry/leave/room end sırasında istemci mümkünse disabled state'i best-effort yollar; track/sender/stream cleanup bundan bağımsız yürür. Yeni tam oturumda mic yeniden `off` başlar.

Örneklerdeki UUID ve zamanlar sentetiktir; voice envelope credential içermez. `session.authenticate` token'ı, SDP, ICE detayları, TURN username/password, device label ve track ID dokümana veya loga eklenmemelidir.

## Voice metadata gizliliği

`voice.state` yalnızca iki boolean taşır; backend authenticate edilmiş rolü ekler. Bu event permission sonucu, cihaz adı/label'ı, track ID, stream ID veya media sample içermez ve geçmişi saklanmaz.

Backend bağlantı kurulumu için SDP/ICE signaling'i geçici olarak karşı role relay eder; bunları room store, chat history veya başka persistence katmanına yazmaz. Signaling payload'ları loglanmamalı ve dokümana alınmamalıdır. Voice event'i de persistence katmanına yazılmaz. Backend medya track'lerini terminate etmez; media DTLS-SRTP WebRTC yolunda istemciler/TURN arasında kalır.

## Yaşam döngüsü ve kapanış

Host DELETE işlemi oda store'unda atomik olarak `endedAtMs` yazar. Kazanan sonlandırmadan sonra auth, join, sohbet ve playback mutasyonları commit edemez. Bağlı iki role şema-geçerli `room.ended {reason:"host-ended"}` gönderilir, ardından socket'ler temiz biçimde kapatılır.

Retention sweep varsayılan olarak 60 saniyede bir çalışır, injected clock kullanır ve üst üste binmez. Bitmiş oda kayıtları tam 15 dakika tutulur; kullanılmamış davet ve reconnect expiry kuralları da aynı sweep ile temizlenir. Sweep hataları credential/internal ayrıntı olmadan sabit sınıflandırmayla loglanır.

`SIGINT`/`SIGTERM` kapanışı idempotenttir: timer durdurulur, devam eden sweep en fazla 5 saniye beklenir, bağlı client'lara oda başına benzersiz event ID taşıyan `room.ended {reason:"server-restart"}` gönderilip WebSocket'ler `1012` ile kapatılır ve sonra Fastify kapanır. Genel kapanış 10 saniye içinde tamamlanmaz veya `app.close()` hata verirse süreç başarısız (`exitCode=1`) işaretlenir ve kalan HTTP/WebSocket bağlantıları best-effort zorla kapatılır; hata ayrıntıları loglanmaz.

## Admission ve mevcut sınırlar

Create, join, delete ve TURN credential endpoint'leri için action'a uygun per-IP/global admission kontrolleri vardır. Realtime katmanı connection, frame, message-type ve backpressure sınırlarını uygular. IP/room state bounded tutulur.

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

Bu komutlar protocol/control-plane davranışını statik ve otomatik olarak doğrular. Gerçek direct ICE/forced TURN voice kabulü için [`milestone-3-voice-validation.md`](./milestone-3-voice-validation.md) matrisi Task 9'da fiziksel ortamda çalıştırılmalıdır.
