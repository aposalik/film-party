# Milestone 3 Voice — kabul ve kanıt şablonu

> **Durum:** Task 8 şablonu. Aşağıdaki tüm cihazlar arası/manual satırlar **NOT RUN** durumundadır. Task 9 çalıştırılmadan Milestone 3 kabulü veya direct/TURN başarısı iddia edilmez.

## Amaç ve kapsam

Bu belge Chrome tab host ↔ Android viewer çift yönlü voice davranışını direct ICE ve forced TURN altında tekrar üretilebilir biçimde doğrulamak için kullanılır. Otomatik test sonucu, gerçek cihaz medya kabulünün yerine geçmez.

## Durum tanımları

- **PASS:** Beklenen davranış gözlendi, zorunlu kanıt alanları dolduruldu ve kanıt yolu mevcut.
- **FAIL:** Test çalıştırıldı; beklenen davranıştan en az bir sapma gözlendi. Sapma ve tekrar adımları yazılır.
- **BLOCKED:** Test başlatılamadı veya karar verilemedi; dış altyapı/cihaz/izin gibi somut blocker ve sahip/sonraki adım yazılır. Ürün hatası anlamına gelmez.
- **NOT RUN:** Test henüz çalıştırılmadı. Boş kanıt, varsayım veya otomatik test sonucu manual PASS'e çevrilmez.

## Güvenli kanıt ve redaction kuralları

Kanıta veya commit'e şunları **eklemeyin**:

- invite, host/viewer session veya Bearer token;
- TURN username/credential/shared secret;
- SDP offer/answer içeriği;
- ICE candidate satırları, public/private IP ve portlar;
- WebRTC media device label'ları;
- stream/track ID, tam actor/room/event ID.

Gerekirse değerleri `[REDACTED_TOKEN]`, `[REDACTED_SDP]`, `[REDACTED_IP]`, `[REDACTED_DEVICE_LABEL]` ve `[REDACTED_TRACK_ID]` olarak değiştirin. Candidate kanıtında yalnızca pair tipi/protokolü (`host`/`srflx`/`relay`, `udp`/`tcp`) ve bağlantı durumu bırakın; adresleri kırpın. Test cihazlarını `chrome-host-a` ve `android-viewer-a` gibi alias'larla anın. Cihaz model/OS sürümü kabul matrisi için yazılabilir; WebRTC'nin döndürdüğü mikrofon label'ı yazılamaz.

Kanıtlar commit dışı, ignored dizinde tutulur:

```text
_progress/milestone-3-voice/direct/
_progress/milestone-3-voice/turn/
_progress/milestone-3-voice/failures/
```

Her log/screenshot kaydedilmeden önce redaction uygulanır. Ham credential/SDP içeren dosya bu dizine dahi kopyalanmaz.

## Önkoşullar

- [x] Task 8 static gate tamamlandı: `npm test`, `npm run typecheck`, `npm run build`, Android `flutter test`, `flutter analyze --no-pub`, format check ve `git diff --check`.
- [ ] Node.js sürümü `>=22.12.0`; npm dependencies kurulu.
- [ ] Uyumlu Flutter SDK, Android SDK ve `adb` kullanılabilir.
- [ ] Build edilmiş extension `apps/extension/dist` dizininden unpacked olarak Chrome'a yüklenebilir.
- [ ] Android fiziksel cihaz/emülatör backend'e erişebilir; emülatör için localhost eşlemesi `10.0.2.2` olarak doğrulanmıştır.
- [ ] Direct senaryoda aynı oda için iki istemci hazırdır ve seçilen pair `relay` değildir.
- [ ] Forced TURN senaryoda güvenli biçimde yapılandırılmış harici TURN servisi ve direct adayları gerçekten devre dışı bırakan mevcut laboratuvar/ağ konfigürasyonu hazırdır.
- [ ] Kulaklık hazırdır; hoparlörle ayrıca çalışılacaksa AEC sonucunun best-effort olduğu kabul edilmiştir.
- [ ] Chrome ve Android ekran/mic indicator kanıtlarını kaydetmek için saatler senkronizedir.

## Reproducible hazırlık komutları

Repository kökünden production artifact'lerini üretin:

```bash
npm run build
cd apps/android
flutter build apk --release --target-platform android-arm64 --no-pub
cd ../..
```

Backend'i repository script'iyle başlatın:

```bash
npm run dev:backend
```

Android debug çalıştırması gerekiyorsa:

```bash
cd apps/android
flutter run
```

Yerel varsayılanlar `.env.example` içinde `HOST=127.0.0.1`, `PORT=3000`, `PUBLIC_BASE_URL=http://localhost:3000` şeklindedir. TURN için gerçek `TURN_SECRET`, `TURN_URLS` ve gerekirse `TURN_TTL_SECONDS` güvenli ortam/config ile sağlanır; değerler shell komutuna veya bu belgeye yazılmaz.

**Forced TURN notu:** Repository'de relay-only transport policy açan bir script/CLI yoktur. Sadece TURN endpoint'inin `200` dönmesi veya candidate listesinde relay adayının bulunması yeterli değildir. Satırlar ancak seçilen candidate pair gerçekten `relay` ise çalıştırılmış sayılır; bu koşul sağlanamıyorsa durum `BLOCKED` kalır.

## Task 8 otomatik gate kaydı

Bu tablo yalnız statik/otomatik doğrulamayı kaydeder; direct ICE veya forced TURN kabul kanıtı değildir.

| Gate | Sonuç | Sayım/not |
|---|---|---|
| `npm test` | PASS | 18 test dosyası, 235 test |
| `npm run typecheck` | PASS | 4 workspace |
| `npm run build` | PASS | 4 workspace |
| Android `flutter test` | PASS | 134 test; proxy env yalnız local runner sürecinden çıkarıldı |
| Android `flutter analyze --no-pub` | PASS | 0 issue |
| Dart format check | PASS | 25 dosya, 0 değişiklik |
| `git diff --check` | PASS | whitespace hatası yok |
| Task 8 privacy scan | PASS | 5 değişen dosya; secret signature/runtime log addition yok |

Ham komut çıktıları ignored `_progress/milestone-3-task8/` dizinindedir; credential/SDP/device label/track ID içeren manual medya kanıtı değildir.

## Ortak run bilgileri

Her direct ve TURN run için ayrı doldurun.

| Alan | Direct ICE | Forced TURN |
|---|---|---|
| Durum | NOT RUN | NOT RUN |
| Tarih/saat (TZ ile) | — | — |
| Git SHA | — | — |
| Kanıt dizini | `_progress/milestone-3-voice/direct/` | `_progress/milestone-3-voice/turn/` |
| Backend URL (credential/query/fragment yok) | — | — |
| Chrome sürümü | — | — |
| Extension build/manifest sürümü | — | — |
| Host OS ve cihaz alias'ı | — | — |
| Android sürümü/API level | — | — |
| Android cihaz modeli ve alias'ı | — | — |
| Ağ topolojisi | — | — |
| Seçilen candidate pair tipi/protokolü | — | — (`relay` zorunlu) |
| Pair kanıt dosyası | — | — |
| Gözlemci | — | — |
| Blocker/issue bağlantısı | — | — |

## Kabul matrisi

Tüm satırlar Task 9'a kadar **NOT RUN** kalır. Her satır için durum, tarih, gözlenen sonuç ve redacted kanıt yolu doldurulur.

| ID | Senaryo | Beklenen sonuç | Direct | Forced TURN | Kanıt |
|---|---|---|---|---|---|
| V01 | Odayı oluştur ve Android ile katıl; hiçbir mic düğmesine basma | İki mic `off`; permission prompt ve OS mic indicator yok; film video/sesi çalışır | NOT RUN | NOT RUN | — |
| V02 | Host mic'i açık kullanıcı eylemiyle etkinleştir | Chrome izin ister; host voice Android'de duyulur; film sesi sürer | NOT RUN | NOT RUN | — |
| V03 | Android mic'i açık kullanıcı eylemiyle etkinleştir | Android `RECORD_AUDIO` runtime izni ister; viewer voice Chrome'da duyulur | NOT RUN | NOT RUN | — |
| V04 | Host mic mute → unmute | Yalnız host voice kesilir/geri gelir; Android remote state eşleşir; film etkilenmez | NOT RUN | NOT RUN | — |
| V05 | Android mic mute → unmute | Yalnız viewer voice kesilir/geri gelir; Chrome remote state eşleşir; film etkilenmez | NOT RUN | NOT RUN | — |
| V06 | Host mic'i tamamen disable et | Host track kapanır, durum `off`; viewer voice ve film devam eder | NOT RUN | NOT RUN | — |
| V07 | Android mic'i tamamen disable et | Viewer track kapanır, durum `off`; host voice ve film devam eder | NOT RUN | NOT RUN | — |
| V08 | Android'de host voice mute/volume değiştir; sistem film medya sesini ayrıca değiştir | Host voice kontrolü film track'ini değiştirmez; film ve voice düzeyleri bağımsız gözlenir | NOT RUN | NOT RUN | — |
| V09 | Chrome'da Android voice volume değiştir; tab/movie audioyu ayrıca gözle | Viewer voice kontrolü movie/tab audioyu değiştirmez | NOT RUN | NOT RUN | — |
| V10 | Film oynarken pause, kısa konuşma, resume | Pause sırasında iki yönlü voice devam eder; resume playback revision ile sürer | NOT RUN | NOT RUN | — |
| V11 | Android mic iznini reddet | Android `denied`; movie-only oturum devam eder; host tarafı güvenli remote state gösterir | NOT RUN | NOT RUN | — |
| V12 | Chrome mic iznini reddet/revoke et | Chrome `denied`/`unavailable`; movie ve Android voice yolu devam eder | NOT RUN | NOT RUN | — |
| V13 | Aktif local mic track'ini platform/device üzerinden sonlandır (iki taraf ayrı run) | İlgili taraf `unavailable`/disabled; sender temizlenir; movie-only devam eder | NOT RUN | NOT RUN | — |
| V14 | Bağlantı hatası sonrası **Yeniden dene** | Eski mic/peer kaynakları kapanır; yeni oturumda mic `off`, otomatik prompt/capture yok | NOT RUN | NOT RUN | — |
| V15 | Android odadan ayrıl, sonra yeniden katıl | Android mic indicator kapanır; track/stream temizlenir; yeniden katılım `off` başlar | NOT RUN | NOT RUN | — |
| V16 | Host odayı bitir | Her iki mic kapanır; Android `room.ended` akışında kaynakları temizler | NOT RUN | NOT RUN | — |
| V17 | Voice açıkken karşı peer'i geçici olarak erişilemez yap | `PEER_UNAVAILABLE` güvenli işlenir; payload/credential loga sızmaz; cleanup tekrar çalışabilir | NOT RUN | NOT RUN | — |
| V18 | Redacted Chrome/Android/backend log ve UI hierarchy incelemesi | Token, SDP, TURN credential, device label ve track ID yok; mic state/controls erişilebilir | NOT RUN | NOT RUN | — |

## Senaryo kanıt kaydı şablonu

Her matrix satırı için kopyalayın:

```text
ID:
Durum: NOT RUN | PASS | FAIL | BLOCKED
Tarih/saat ve timezone:
Git SHA:
Topoloji: direct | forced-turn
Chrome sürümü:
Android sürümü/API level:
Cihaz alias'ları:
Seçilen candidate pair tipi/protokolü:
Adımlar:
Gözlenen sonuç:
Beklenen sonuçla fark:
Redacted kanıt dosyaları:
Log gizlilik taraması:
Blocker/issue:
Gözlemci:
```

## Log ve gizlilik inceleme kontrol listesi

- [ ] Backend loglarında request sınıflandırması dışında token/body/payload yok.
- [ ] Android debug çıktısında invite token, sanitized backend fragment'i, SDP, candidate, device label veya track ID yok.
- [ ] Chrome service worker/offscreen console çıktısında token, SDP, TURN credential, device label veya track ID yok.
- [ ] Screenshot/UI hierarchy içinde tam invite URL, token, room/actor/event ID veya OS device label yok.
- [ ] Candidate pair kanıtında IP/port redacted; yalnız gerekli pair tipi/protokolü bırakılmış.
- [ ] Mic indicator, default-off ve cleanup zamanı kanıtta görünür.

Bu checklist'in tamamlanması tek başına acceptance değildir; V01–V18 satırlarının sonuç ve kanıtları ayrıca doldurulmalıdır.

## Task 9 sonuç özeti

| Sonuç | Değer |
|---|---|
| Direct ICE | NOT RUN |
| Forced TURN | NOT RUN |
| Permission/failure isolation | NOT RUN |
| Retry/leave/room-end cleanup | NOT RUN |
| Privacy/log review | NOT RUN |
| Genel Milestone 3 kabulü | NOT RUN |
| Açık blocker'lar | — |
