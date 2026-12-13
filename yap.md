# AYAP Projesi — Yapılacaklar ve Mevcut Durum

## Proje Özeti
AYAP: Ay yüzeyinde otonom rover navigasyonu. Flask (Python) backend + Three.js (moon-rover) frontend.
- **Backend**: `app.py`, `planner.py`, `map_processor.py` → Rota hesaplama (A*, D* Lite, Hybrid A*)
- **Frontend**: `static/src/main.js` → 3D rover simülasyonu, otonom sürüş, HUD

---

## TAMAMLANAN İŞLER

### 1. Otonom Sürüş Sistemi
- `main.js` satır ~270-490: `wireUI()` içinde `startAutonomousDrive` fonksiyonu
- Minimap'e tıklayarak hedef seçme (`App.autoGoalWorld`)
- Algoritma seçici dropdown (Hybrid A*, A*, D* Lite)
- `O` tuşu kısayolu
- Minimap üzerinde yeşil rota çizgisi ve kırmızı hedef noktası (`hud.js` satır ~322-360)

### 2. Gerçek 3D Dünyadan Engel Haritası Çıkartma
- `main.js` satır ~347-440: Three.js sahnesinden `App.props.colliders` (kayalar) ve `App.terrain.heightAt` (krater/eğim) taranıyor
- 100x100 grid oluşturuluyor (her hücre 10m)
- `custom_map` olarak Python backend'e gönderiliyor
- `app.py` satır 25-50: `/api/plan` endpoint'i `custom_map` kabul ediyor

### 3. Gerçek Zamanlı Engel Algılama
- `main.js` satır ~835-870: Sürüş döngüsünde rover'ın 8m önünde kaya var mı kontrol ediliyor
- Varsa fren yapıp `startAutonomousDrive()` ile yeniden rota hesaplıyor

### 4. `window.App = App` (satır 35): HUD'dan erişim için global yapıldı

---

## ✅ ÇÖZÜLDÜ: Engel Algılama Sensör Paneli (FPV) — 2026-09-01

### Ne isteniyor?
Sağ panelde (minimap altında) bir canvas'ta rover'ın gördüğü engelleri (kayalar, kraterler) **bounding box** ile gösteren bir sensör ekranı.

### Neden siyah kalıyordu?

**Deneme 1 — İkinci WebGLRenderer:** İki WebGL context aynı scene'i paylaşamaz.
**Deneme 2 — RenderTarget + doğrudan piksel okuma:** Ana renderer linear HDR (NoToneMapping + LinearSRGB) çalışıyor; HalfFloat hedeften okunan değerler 8-bit aralığın dışında → siyah.
**Deneme 3 — Geçici tone mapping değiştirme:** EffectComposer ile çatışıyor.
**Deneme 4 — Aynı canvas'a 2D context alma:** Önceki deneme WebGL context almıştı; bir canvas tek context alır.

### GERÇEK ÇÖZÜM (main.js boot() içi, ~satır 172-240):
1. `<canvas id="fpvCanvas">` DOM'da yepyeni bir canvas ile değiştirilir (temiz 2D context garantisi).
2. Sahne **HalfFloat HDR** bir render target'a çizilir.
3. İkinci, **UnsignedByte** bir target'a tam ekran dörtgen üzerinde **ACES + gamma(1/2.2)** shader'ı ile indirilir (FinalShader ile aynı ton eğrisi).
4. `readRenderTargetPixels` ile 8-bit okunur, Y-flip ile 2D canvas'a `drawImage`.
5. Üstüne 2D overlay: kayalar için bracket bounding box (mesafeye göre yeşil/sarı/turuncu/kırmızı + 4m altı yanıp söner), krater/şev taraması (9 ışın, pit/cliff tespiti), tehlike vignette'i, alt banner, nişangah.

### DOĞRULAMA (2026-09-01, headless Edge + gerçek çalışma):
- `tools/fpv-test.js`: oyunu başlatır, FPV canvas piksellerini ölçer, ekran görüntüsü alır.
- Sonuç: meanLuma **71.6**, non-black **%81.7** — 3D sahne geliyor, overlay çiziliyor (`fpv-panel-rock.png`).
- Önceki "siyah" durumun bir diğer nedeni: son `main.js` kaydı (15:11), son sunucu çalıştırmasından (14:58) SONRAYDI — eski kod test ediliyordu. Cache buster `?v=4`'e yükseltildi.

### KAMERA YÖNÜ + MONTAJ DÜZELTMESİ (2026-09-04):
FPV kamerası önce rover'ın ARKASINA (güneş panellerine) bakıyordu. Sebep: Three.js kameraları
yerel **-Z**'ye bakar, rover'ın ileri yönü ise **+Z** (`rover.js get forward`). Ayrıca kamera
gövde üstü 1.5m gibi uydurma bir noktadaydı; şimdi modeldeki **gerçek kamera başına** monte:
`rover.head.matrixWorld` ile stereo gözlerin hizasına (head +Z yüzü, lens düzlemi) yerleşir ve
head'in dünya quaternion'unu alır — yani panel kamera direğinin (mast) gördüğüdür. Mast
`camera.js:107-108`'ta operatör bakışını izlediği için (mastYaw/mastPitch) FPV de bakış yönünü
takip eder; kamerayı sabit-öne istersen quaternion'u `rover.quat`'tan al.
Doğrulama: kamera bakış × rover forward **1.000**, kayaya açı kosinüsü **0.996**,
non-black **%92**, page error yok (`tools/fpv-test.js` phaseC). Cache buster `?v=5`.

### GÖRÜNÜM TAKASI — V TUŞU (2026-09-04):
**V** tuşu (veya ENGEL ALGILAMA panelindeki `↔ GÖRÜNÜM (V)` butonu): büyük ekran
**FPV (kamera direği)** olur, mini panel **3. şahıs takip** görüntüsü verir; tekrar basınca
eski haline döner. Uygulama: `engine.js` RenderPass artık `engine.renderPass` olarak dışa
açıldı, takas `renderPass.camera = fpvCamera/engine.camera` değişimi (composer yeniden
kurulmaz). FPV kamera takas modunda pencere aspect'ini ve rig'in dinamik FOV'unu alır
(`rig.fov * fovScale`). Mini panel chase görüntüsü için: sahneyi ana kamera ile HDR
target'a render → ACES quad → readback → aynı flip-arsa. Doğrulama `tools/swap-test.js`:
renderPass chase→fpv→chase, panel imzası değişiyor, page error yok. Cache buster `?v=6`.

### OTONOM SIKIŞMA DÖNGÜSÜ DÜZELTMESİ + GERİ MANEVA (2026-09-04, `?v=7`):
**Eski bug:** D* Lite rotasında engel görünce kod sadece fren + replan yapıyordu; engel hâlâ
8 m öndedurduğu için sonsuz "ENGEL TESPİT — YENİDEN ROTALAMA" döngüsü, rover hiç kımıldamıyordu
(geri gitme davranışı yoktu). **Yeni akış:** engel → dur → `autoReversing` durumunda
throttle −0.55 + steer 0.3 ile arc çizerek GERİ manevra (min 1 sn, max 6 sn) → ön temizlenince
TEK seferlik replan → `startAutonomousDrive`. Güvenlik valfi: rota noktasına ulaşınca
`_revAttempts` sıfırlanır; 5 ilerlemesiz denemede "ÇIKIŞ YOK — MANUEL SÜRÜŞ GEREKLİ" ile durur.
Krater/şev gerçek zamanlı kontrolü eklendi: 8 m ileride zemin şimdikinden >2.5 m alçak
(çukur) veya >3.5 m yüksek (duvar) ise engel sayılır. (Planner tarafı zaten haritada
slope>1.5'u obstacle yapıyordu; FPV panel de 9-ışınlı KRATER/ŞEV taraması yapıyor.)
Doğrulama `tools/reverse-test.js`: reversing devreye girdi, rover hız 0 → **−0.9 m/s** ile
gerçekten geri gitti (önceden hiç kımıldamıyordu), page error yok.

### TAKAS MODUNDA OVERLAY BÜYÜK EKRANDA + BAŞLAT BUTONU KALDIRILDI (2026-09-04, `?v=8`):
V ile görünüm takası yapılınca artık **bounding box'lar + sensör HUD'u (bracket'lar, KRATER/ŞEV
taraması, vignette, banner, nişangah, TESPİT/HIZ sayıları) tam ekran** çiziliyor; mini panelde
yalnız takip kamerası görüntüsü + `TAKİP KAMERASI` etiketi kalıyor. Uygulama: boot'ta şeffaf
tam ekran `#fpvHudOverlay` canvas'ı (z-index 15, WebGL üstü/HUD altı, pointer-events:none)
oluşturulur; `fpvSwapped` iken overlay çizim hedefi `g`/`W`/`H` bu canvas'a yönlendirilir,
fontlar `ovFont()` ile ekran oranına büyütülür. Swap kapanınca canvas gizlenir+temizlenir.
İşlevsiz `BAŞLAT/DURDUR` butonu (btnFpvToggle) HTML ve handler'dan kaldırıldı — sensör daima
açık. Doğrulama `tools/swap-test.js`: overlay present+visible, 1680×945, çizim doluluğu
%0.68, page error yok; sayfa görüntüsünde büyük ekranda HUD overlay teyitli.

### TAKAS MODU "SABİT/LAKAŞIK BOX" DÜZELTMESİ (2026-09-04, `?v=9`):
İlk overlay taşıma denemesinde box'lar sabit duruyor ve kayayla uyuşmuyordu. İki kök neden:
(1) FPV kamera pozu panel tasarrufu için 5 karede bir güncelleniyordu ama büyük ekran HER
kare o kamerayla render ediyordu → donuk görüntü, box'lar eski poza göre. Düzeltme: tick()
içinde, `App.engine.render(dt)` ÖNCESİNE per-frame poz güncellemesi bloğu eklendi (takas
modunda): head matrix'ten poz + quaternion, rotateY(PI)/rotateX(-0.08), pencere aspect,
`rig.fov * fovScale`, updateMatrixWorld. (2) Overlay de 5 karede bir çiziliyordu →
`fpvCadence = fpvSwapped ? 1 : 5` ile takas modunda her kareye çekildi.
Doğrulama `tools/swap-motion-test.js`: mastYaw dönerken kamera pozunun 6 örnekte 5'i
değişti (kare kare hareket), aspect 1.778 = tam ekran; `swap-test.js` kaya ışınlama
senaryosunda overlay doluluğu %0.68 → %2.63 (box'lar çiziliyor), page error yok.

---

## ÖNEMLİ DOSYA KONUMLARI

| Dosya | Açıklama |
|---|---|
| `static/src/main.js` | Ana oyun döngüsü, otonom sürüş, FPV sensör kodu |
| `static/src/ui/hud.js` | Minimap çizimi, rota görselleştirme (satır 322-360) |
| `static/src/game/rover.js` | Rover fizik/kontrol (`pos`, `forward`, `right`, `speed`) |
| `static/src/world/props.js` | Kayalar ve collider'lar (satır 150-210) |
| `static/src/core/engine.js` | Three.js renderer, EffectComposer (satır 140-296) |
| `static/index.html` | UI layout, butonlar, FPV panel (satır 118-125) |
| `app.py` | Flask server, `/api/plan` endpoint |
| `planner.py` | A*, D* Lite, Hybrid A* algoritmaları |

## ÖNEMLİ DEĞİŞKENLER
- `App.autoPath` — Hesaplanan rota noktaları [[x,y], ...]
- `App.autoTargetIndex` — Şu an takip edilen rota noktası indexi
- `App.autoGoalWorld` — {x, z} hedef dünya koordinatları
- `App.autoScanGrid` — Grid çözünürlüğü (100)
- `App.autoWorldSize` — Dünya boyutu (1000)
- `App.fpvActive` — Sensör ekranı açık/kapalı
- `App.fpv.ctx` — 2D canvas context (BU SORUNLU - null olabilir)
- `App.props.colliders` — Kaya listesi [{x, z, r, kind}, ...]
- `rover.pos` — THREE.Vector3 konum
- `rover.forward` — THREE.Vector3 ileri yön
- `rover.right` — THREE.Vector3 sağ yön
- `rover.speed` — Hız (m/s)

## FLASK SERVER
```bash
cd c:\Users\yildi\OneDrive\Masaüstü\masaüstü\AYAP\Debneme2\AYAP
.\venv\Scripts\python.exe app.py
```
Port: `http://127.0.0.1:5000`
