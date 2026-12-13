/* ============================================================
   REGOLITH — The Silence at Anaxagoras
   Bootstrap, loading, menus, and the frame loop.
   ============================================================ */
import * as THREE from 'three';
import { Engine, QUALITY } from './core/engine.js';
import { Input } from './core/input.js';
import { Audio } from './core/audio.js';
import { Save } from './core/save.js';
import { clamp, sstep, lerp } from './core/rng.js';
import { bakeTerrain, Terrain, PLAYABLE_R } from './world/terrain.js';
import { Sky } from './world/sky.js';
import { Props, HOME } from './world/props.js';
import { Dust } from './world/dust.js';
import { makeEarthTextures, makeMoonAlbedo } from './world/textures.js';
import { Rover, DRIVE, EARTH_RTT } from './game/rover.js';
import { CameraRig, CAM } from './game/camera.js';
import { Game, STATION, MASSIF, OPS } from './game/gameplay.js';
import { HUD } from './ui/hud.js';
import { MISSIONS } from './game/lore.js';

const $ = (id) => document.getElementById(id);
const ST = { BOOT: 0, MENU: 1, PLAY: 2, PAUSE: 3, CODEX: 4, HELP: 5, CARD: 6 };

const App = {
  state: ST.BOOT,
  settings: Object.assign({
    quality: guessQuality(), fov: 58, sens: 1.0, invertY: false,
    bloom: true, grain: 1.0, aberr: 1.0, stars: 1.0,
    volSfx: 0.8, volMusic: 0.5, music: true, tc: true, hudOn: true, autoCentre: 1,
    hudScale: 1, realistic: false, comms: false
  }, Save.settings()),
  elapsed: 0, sunAz: 4.35, paused: false
};
window.App = App; // HUD'dan erişim için global yap

function guessQuality() {
  // deviceMemory is Chromium-only, so on Safari and Firefox the core count has
  // to carry the guess by itself rather than silently reading as 4 GB.
  const mem = navigator.deviceMemory || 0;
  const cores = navigator.hardwareConcurrency || 4;
  let tier;
  if (cores >= 8 && (mem === 0 || mem >= 8)) tier = 2;
  else if (cores >= 6 || mem >= 4) tier = 1;
  else tier = 0;
  /* A coarse pointer means a touch screen, not a slow chip — an iPad Pro and a
     touchscreen laptop both report it. This used to return LOW outright, which
     pinned every tablet to seven clipmap levels and a 0.5 m excavation grid no
     matter what the player picked. Take one tier off for the thinner thermal
     budget instead, and let the frame governor do the rest. */
  if (matchMedia('(pointer: coarse)').matches) tier = Math.max(0, tier - 1);
  return ['low', 'medium', 'high'][tier];
}

/* ============================================================
   LOADING
   ============================================================ */
const bar = $('loadfill'), loadtext = $('loadtext');
function progress(p, msg) {
  bar.style.width = (clamp(p, 0, 1) * 100).toFixed(1) + '%';
  if (msg) loadtext.textContent = msg;
}

/* Optional imagery. The game generates everything it needs, so the repo ships
   with no third-party assets.

   Off by default, and deliberately not auto-probing: attempting the four loads
   unconditionally cost every player four 404s in the console on every single
   load, to support a folder that is empty in every copy of this repo. Drop real
   equirectangular maps into assets/tex/ and flip this to true. */
const USE_DISK_TEX = false;
const OPTIONAL_TEX = [
  ['earthDay', 'assets/tex/earth-2k.jpg', true],
  ['earthNight', 'assets/tex/earth-night-2k.jpg', true],
  ['earthClouds', 'assets/tex/earth-clouds-2k.jpg', false],
  ['moonAlbedo', 'assets/tex/moon-2k.jpg', true]
];

function loadTextures() {
  if (!USE_DISK_TEX) return Promise.resolve({});
  const L = new THREE.TextureLoader();
  const one = ([key, url, srgb]) => new Promise((resolve) => {
    L.load(url,
      (t) => {
        t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        t.anisotropy = 8;
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        resolve([key, t]);
      },
      undefined,
      () => resolve([key, null])                 // absent is the normal case
    );
  });
  return Promise.all(OPTIONAL_TEX.map(one)).then((pairs) => {
    const tex = {};
    for (const [k, t] of pairs) if (t) tex[k] = t;
    return tex;
  });
}

async function boot() {
  progress(0.01, 'telemetri bağlantısı kuruluyor…');

  const engine = new Engine($('stage'), App.settings.quality);
  App.engine = engine;
  await new Promise(r => setTimeout(r, 30));

  /* ---- bake the basin, yielding to the browser so the bar animates ---- */
  progress(0.02, 'havza şekillendiriliyor');
  const gen = bakeTerrain(progress);
  const baked = await new Promise((resolve) => {
    // rAF alone would stall the whole load if the tab is backgrounded before
    // the bake finishes, so race it against a timer and take whichever fires.
    const schedule = (fn) => {
      let fired = false;
      const go = () => { if (!fired) { fired = true; fn(); } };
      requestAnimationFrame(go);
      setTimeout(go, 26);
    };
    const pump = () => {
      // Nobody is watching a hidden tab, and its timers are throttled to ~1 Hz,
      // so chunking there would stall the load indefinitely. Just finish.
      const budget = document.hidden ? 1e9 : 14;
      const t0 = performance.now();
      let res;
      do { res = gen.next(); } while (!res.done && performance.now() - t0 < budget);
      if (res.done) resolve(res.value); else schedule(pump);
    };
    schedule(pump);
  });

  progress(0.76, 'görüntüler oluşturuluyor');
  const tex = await loadTextures();
  // fill in whatever was not supplied on disk
  if (!tex.earthDay || !tex.earthNight || !tex.earthClouds) {
    Object.assign(tex, makeEarthTextures(), tex);   // existing entries win
  }
  if (!tex.moonAlbedo) tex.moonAlbedo = makeMoonAlbedo();
  progress(0.90, 'görüntüler aktarılıyor');

  progress(0.94, 'keşif aracı kuruluyor');
  const terrain = new Terrain(engine.renderer, baked, engine.quality, engine.caps);
  terrain.uniforms.uAlbedoTex.value = tex.moonAlbedo;
  engine.scene.add(terrain.group);

  const sky = new Sky(engine.renderer, engine.scene, tex, engine.quality);
  const props = new Props(engine.scene, terrain, engine.quality);
  props.buildHome();
  props.buildStation(STATION.x, STATION.z);
  // survey pylons the previous crew left behind
  [[-60, 180], [-150, 40], [60, -140], [190, 60], [-250, -110]].forEach((p, i) =>
    props.buildPylon(p[0], p[1], i));
  // the lattice breaking surface in a few places
  [[-118, -64, 1.3], [86, -152, 1.0], [-206, 96, 1.15], [24, 118, 0.9], [-40, -218, 1.25]]
    .forEach(([x, z, s]) => props.buildLatticeNode(x, z, s));
  props.buildLatticeNode(MASSIF.x + 6, MASSIF.z - 4, 2.1, true);

  const dust = new Dust(engine.scene, terrain, terrain.uniforms.uSunDir, engine.quality.dust);
  const rover = new Rover(terrain, engine.scene);
  rover.panelTarget = 0;
  const rig = new CameraRig(engine.camera, terrain);
  const audio = new Audio();
  const hud = new HUD(audio);
  hud.bakeMap(terrain);

  const input = new Input($('stage'));
  const game = new Game({
    terrain, rover, props, dust, sky, audio, hud, engine, rig, scene: engine.scene, input
  });
  game.tc = App.settings.tc;

  // ── Sensör Görüntüsü: 3D FPV Setup ──
  // Sahnede render edilen her şey linear HDR'dir (FinalShader ton eşlemeyi
  // üstlenir), bu yüzden FPV render target'ından okunan ham yarı tanımlı
  // pikseller [<0..>1] aralığının dışına rahatça taşar. readRenderTargetPixels
  // HalfFloat bir hedeften Float32Array'e okur, ama birkaç sürücü bu kombinasyonda
  // NaN/0 döndürür — siyah panel buydu. Bunun yerine sahneyi HDR'ye render ederiz,
  // sonra aynı renderer ile tam ekran bir dörtgen üzerinde ACES+gamma çalıştırıp
  // UnsignedByte bir hedefe indirmesini isteriz: 8 bitlik readback her yerde
  // çalışır ve piksel verisi JS'e hiç uğramadan yer değiştirir.
  const FPV_W = 420, FPV_H = 250;
  const oldFpv = $('fpvCanvas');
  const freshCanvas = document.createElement('canvas');
  freshCanvas.id = 'fpvCanvas2';
  freshCanvas.width = FPV_W;
  freshCanvas.height = FPV_H;
  freshCanvas.style.cssText = 'width:100%;display:block;background:#0a0e14;';
  oldFpv.parentNode.replaceChild(freshCanvas, oldFpv);
  const fpvCtx = freshCanvas.getContext('2d');
  console.log('[AYAP] FPV 2D context:', fpvCtx ? 'OK' : 'FAIL');
  // 3D: HDR sahne hedefi + ton eşlenmiş 8-bit okuma hedefi + kamera
  const fpvHDR = new THREE.WebGLRenderTarget(FPV_W, FPV_H, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
  const fpvRT = new THREE.WebGLRenderTarget(FPV_W, FPV_H, {
    type: THREE.UnsignedByteType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: false,
    stencilBuffer: false,
  });
  // Tam ekran dörtgen: linear HDR'yi aynen FinalShader'in yaptığı gibi aces()
  // + 1/2.2 ile byte aralığına ezer — ana görünümle aynı ton eğrisi.
  const fpvQuadScene = new THREE.Scene();
  const fpvQuadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const fpvQuadMat = new THREE.RawShaderMaterial({
    uniforms: { tHDR: { value: fpvHDR.texture } },
    vertexShader: /* glsl */`
      attribute vec3 position;
      varying vec2 vUv;
      void main(){ vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: /* glsl */`
      precision mediump float;
      varying vec2 vUv;
      uniform sampler2D tHDR;
      vec3 aces(vec3 x){
        const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
        return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
      }
      void main(){
        vec3 col = texture2D(tHDR, vUv).rgb;
        col = aces(max(col, 0.0));
        gl_FragColor = vec4(pow(col, vec3(1.0 / 2.2)), 1.0);
      }`,
    depthTest: false,
    depthWrite: false
  });
  fpvQuadScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), fpvQuadMat));
  const fpvCamera = new THREE.PerspectiveCamera(75, FPV_W / FPV_H, 0.5, 200);
  const fpvPixels = new Uint8Array(FPV_W * FPV_H * 4);
  // Görünüm takasında bounding box'lar bu şeffaf tam ekran canvas'a çizilir
  // (WebGL sahnesinin üstünde, HUD'ın altında; sahnenin kendisi #stage'de).
  const fpvHud = document.createElement('canvas');
  fpvHud.id = 'fpvHudOverlay';
  fpvHud.style.cssText = 'position:fixed;inset:0;z-index:15;pointer-events:none;display:none;';
  document.body.appendChild(fpvHud);
  const syncFpvHud = () => { fpvHud.width = window.innerWidth; fpvHud.height = window.innerHeight; };
  syncFpvHud();
  window.addEventListener('resize', syncFpvHud);
  App.fpvActive = true;
  App.fpvClosestDanger = { dist: Infinity, level: 0 }; // En yakın tehlike takibi
  App.fpv = {
    ctx: fpvCtx, canvas: freshCanvas, frameCount: 0,
    rt: fpvRT, hdr: fpvHDR, quadScene: fpvQuadScene, quadCam: fpvQuadCam,
    camera: fpvCamera, pixels: fpvPixels,
    hudOverlay: fpvHud, syncHud: syncFpvHud
  };

  Object.assign(App, { terrain, sky, props, dust, rover, rig, audio, hud, input, game, tex });

  // ── Görünüm Takası (V): büyük ekran FPV, mini panel 3. şahıs ──
  // Chase kamera FOV'unu CameraRig her karede kendisi yönetir (camera.js
  // update sonundaki fov ölçekleme), o yüzden burada FOV saklamaya gerek
  // yok; sadece RenderPass'in hangi kameraya baktığını değiştiriyoruz.
  App.fpvSwapped = false;
  App.toggleViewSwap = () => {
    App.fpvSwapped = !App.fpvSwapped;
    engine.renderPass.camera = App.fpvSwapped ? fpvCamera : engine.camera;
    fpvHud.style.display = App.fpvSwapped ? '' : 'none';
    if (!App.fpvSwapped) fpvHud.getContext('2d').clearRect(0, 0, fpvHud.width, fpvHud.height);
    else syncFpvHud();
    hud.log(App.fpvSwapped ? 'GÖRÜNÜM — KAMERA DİREĞİ (FPV)' : 'GÖRÜNÜM — TAKİP KAMERASI');
    audio.ui('tick');
  };

  applySettings();
  buildSettingsUI();
  buildHelpUI();
  wireUI();

  App.tick = tick;
  App.startGame = startGame;
  window.REGOLITH = App;                 // debug handle: inspect or drive from the console
  progress(1, 'bağlantı kuruldu');
  await new Promise(r => setTimeout(r, 260));
  $('boot').classList.add('hidden');
  showMenu();
  requestAnimationFrame(frame);
}

/* ============================================================
   MENUS
   ============================================================ */
function showMenu() {
  App.state = ST.MENU;
  $('menu').classList.remove('hidden');
  App.hud.hideHUD();
  App.input.unlock();
  App.input.showTouch(false);
  const saved = Save.read();
  $('btnContinue').hidden = !saved;
  $('menuBrief').innerHTML =
    `Türkiye’nin Ay Araştırma Programı (AYAP) kapsamında <b>GiTY</b> keşif aracı,
     <b>Anaxagoras Havzası</b>’na indiş yaparak otonom navigasyon görevine başlıyor.<br><br>
     Havzayı araştırın. Röle zincirini yeniden kurun. Yerin altında ne olduğunu keşfedin.`;
}

function startGame(freeRoam, loadSaved) {
  App.audio.init(); App.audio.resume();
  App.audio.setVolumes(App.settings.volSfx, App.settings.volMusic);
  App.audio.setMusic(App.settings.music);

  $('menu').classList.add('hidden');
  App.hud.show();
  App.game.reset(freeRoam);
  App.terrain.clearDent();
  App.terrain.clearTrails();
  App.dust.clear();
  App.props.levelPad();

  App.rover.placeAt(HOME.x - 8, HOME.z - 7, 2.3);
  App.rig.setMode(CAM.CHASE, App.rover);

  let resumed = false;
  if (loadSaved) resumed = App.game.load(Save.read());

  App.state = ST.PLAY;
  App.input.lock();
  App.input.showTouch(true);
  App.hud.log('GİTY KEŞİF ARACI — SİSTEMLER NORMAL', 'good');
  App.hud.log('GİTY · AY ARAŞTIRMA PROGRAMI');

  if (!resumed && !freeRoam) {
    setTimeout(() => {
      App.hud.showCard(MISSIONS[0]); App.state = ST.CARD;
      App.input.unlock(); App.input.showTouch(false);
    }, 700);
  } else if (freeRoam) {
    App.hud.log('SERBEST KEŞİF — hedef yok, denetim yok', 'good');
  }
}

/* Where a closing panel should hand control back to. openPanel overwrites
   App.state, so the `state !== ST.MENU` test the close paths used could never
   see MENU: opening CONTROLS or SYSTEMS from the main menu dropped you into
   ST.PLAY and grabbed the pointer, before the game had even started. */
let panelReturn = ST.MENU;

function openPanel(id, state) {
  if (App.state === ST.MENU || App.state === ST.PLAY) panelReturn = App.state;
  App.state = state;
  $(id).classList.remove('hidden');
  App.input.unlock();
  App.input.showTouch(false);
  App.audio.ui('tick');
}
function closePanels() {
  for (const id of ['pause', 'codex', 'help']) $(id).classList.add('hidden');
  if (panelReturn === ST.MENU) showMenu();
  else { App.state = ST.PLAY; App.input.lock(); App.input.showTouch(true); }
}

function wireUI() {
  $('btnPlay').onclick = () => { Save.clear(); startGame(false, false); };
  $('btnContinue').onclick = () => startGame(false, true);
  $('btnFreeRoam').onclick = () => startGame(true, false);
  $('btnControls').onclick = () => openPanel('help', ST.HELP);

  /* ---- AYAP Otonom Sürüş Sistemi ---- */
  const MAP_GRID = 50; // AYAP harita grid boyutu
  const MAP_EXT_AUTO = 1020; // minimap dünya birimi genişliği (hud.js ile aynı)

  // Minimap üzerine tıklayarak hedef belirleme
  App.autoGoalWorld = null; // { x, z } dünya koordinatları

  $('minimap').addEventListener('click', (e) => {
    if (!App.rover || !App.hud) return;
    e.stopPropagation();
    e.preventDefault();

    const canvas = e.target;
    const rect = canvas.getBoundingClientRect();
    const S = 300;
    const clickX = (e.clientX - rect.left) / rect.width * S;
    const clickY = (e.clientY - rect.top) / rect.height * S;

    // Minimap rover-merkezli: piksel → dünya dönüşümü
    const zoom = App.hud.mapZoom || 1.9;
    const span = MAP_EXT_AUTO / zoom;
    const worldX = App.rover.pos.x + (clickX - S / 2) / S * span;
    const worldZ = App.rover.pos.z + (clickY - S / 2) / S * span;

    App.autoGoalWorld = { x: worldX, z: worldZ };
    $('autoStatus').textContent = 'HEDEF: (' + Math.round(worldX) + ', ' + Math.round(worldZ) + ')';
    $('autoStatus').style.color = '#ffb454';

    // Hedefe tıklandıysa ve otonom sürüş aktif değilse butonu vurgula
    if (!App.autoPath) {
      $('btnAutoDrive').className = 'auto-go-btn target';
      $('btnAutoDrive').textContent = 'HEDEFE GİT (O)';
    }
  });

  // Rota hesaplama fonksiyonu
  async function startAutonomousDrive() {
    const btn = $('btnAutoDrive');
    const status = $('autoStatus');

    // Zaten aktifse durdur
    if (App.autoPath) {
      App.autoPath = null;
      App.autoGoalWorld = null;
      App.autoReversing = false;
      btn.textContent = 'OTONOM SÜRÜŞÜ BAŞLAT (O)';
      btn.className = 'auto-go-btn';
      btn.disabled = false;
      status.textContent = 'Haritaya tıklayarak hedef belirleyin';
      status.style.color = '';
      if (App.hud) App.hud.log('OTONOM SÜRÜŞ DURDURULDU');
      return;
    }

    btn.textContent = 'ROTA HESAPLANIYOR...';
    btn.disabled = true;

    try {
      // Rover pozisyonunu grid koordinatına çevir
      let startX = 25, startY = 25;
      if (App.rover && App.rover.pos) {
        startX = Math.max(0, Math.min(MAP_GRID - 1, Math.floor((App.rover.pos.x + 500) / (1000 / MAP_GRID))));
        startY = Math.max(0, Math.min(MAP_GRID - 1, Math.floor((App.rover.pos.z + 500) / (1000 / MAP_GRID))));
      }

      // Hedef: tıklanmış nokta veya rastgele
      let goalX, goalY;
      if (App.autoGoalWorld) {
        goalX = Math.max(0, Math.min(MAP_GRID - 1, Math.floor((App.autoGoalWorld.x + 500) / (1000 / MAP_GRID))));
        goalY = Math.max(0, Math.min(MAP_GRID - 1, Math.floor((App.autoGoalWorld.z + 500) / (1000 / MAP_GRID))));
      } else {
        goalX = Math.floor(Math.random() * MAP_GRID);
        goalY = Math.floor(Math.random() * MAP_GRID);
      }

      const algo = $('algoSelect').value;
      status.textContent = 'OYUN HARİTASI TARANIYOR...';

      // ── Three.js sahnesinden GERÇEK engel haritası çıkart ──
      const SCAN_GRID = 100; // Daha yüksek çözünürlük (100x100)
      const WORLD_SIZE = 1000; // Dünya boyutu (-500..+500)
      const CELL_SIZE = WORLD_SIZE / SCAN_GRID; // 10m per cell
      const custom_grid = [];

      for (let gy = 0; gy < SCAN_GRID; gy++) {
        const row = [];
        for (let gx = 0; gx < SCAN_GRID; gx++) {
          const wx = gx * CELL_SIZE - WORLD_SIZE / 2 + CELL_SIZE / 2;
          const wz = gy * CELL_SIZE - WORLD_SIZE / 2 + CELL_SIZE / 2;

          let is_obstacle = false;
          let rock_val = 0;

          // Oyundaki tüm kayalara (colliders) bak
          if (App.props && App.props.colliders) {
            for (const c of App.props.colliders) {
              if (!c) continue;
              const cr = c.r || 2;
              const cx = c.x;
              const cz = c.z;
              if (cx === undefined || cz === undefined) continue;
              const ddx = cx - wx;
              const ddz = cz - wz;
              // Güvenlik marjı ile kontrol (kaya yarıçapı + hücre boyutu)
              const safeR = cr + CELL_SIZE * 0.8;
              if (ddx * ddx + ddz * ddz < safeR * safeR) {
                is_obstacle = true;
                rock_val = 1.0;
                break;
              }
            }
          }

          // Arazi yüksekliğini al
          const h = App.terrain ? App.terrain.heightAt(wx, wz) : 0;
          row.push({
            elevation: h,
            slope: 0,
            roughness: 0,
            crater: 0,
            rock: rock_val,
            is_obstacle: is_obstacle,
            x: gx,
            y: gy
          });
        }
        custom_grid.push(row);
      }

      // Eğim hesapla — derin kraterler ve dik yamçlar
      for (let gy = 1; gy < SCAN_GRID - 1; gy++) {
        for (let gx = 1; gx < SCAN_GRID - 1; gx++) {
          const dex = (custom_grid[gy][gx + 1].elevation - custom_grid[gy][gx - 1].elevation) / 2;
          const dez = (custom_grid[gy + 1][gx].elevation - custom_grid[gy - 1][gx].elevation) / 2;
          const slope = Math.sqrt(dex * dex + dez * dez);
          custom_grid[gy][gx].slope = slope;
          custom_grid[gy][gx].roughness = Math.min(1.0, slope * 0.3);
          if (slope > 1.5) {
            custom_grid[gy][gx].is_obstacle = true;
            custom_grid[gy][gx].crater = 1.0;
          }
        }
      }

      // Grid koordinatlarını yeniden hesapla (100x100 grid)
      startX = Math.max(0, Math.min(SCAN_GRID - 1, Math.floor((App.rover.pos.x + WORLD_SIZE / 2) / CELL_SIZE)));
      startY = Math.max(0, Math.min(SCAN_GRID - 1, Math.floor((App.rover.pos.z + WORLD_SIZE / 2) / CELL_SIZE)));
      if (App.autoGoalWorld) {
        goalX = Math.max(0, Math.min(SCAN_GRID - 1, Math.floor((App.autoGoalWorld.x + WORLD_SIZE / 2) / CELL_SIZE)));
        goalY = Math.max(0, Math.min(SCAN_GRID - 1, Math.floor((App.autoGoalWorld.z + WORLD_SIZE / 2) / CELL_SIZE)));
      } else {
        goalX = Math.floor(Math.random() * SCAN_GRID);
        goalY = Math.floor(Math.random() * SCAN_GRID);
      }

      const custom_map = { width: SCAN_GRID, height: SCAN_GRID, grid: custom_grid };
      App.autoScanGrid = SCAN_GRID; // Rota takibi için grid boyutunu sakla
      App.autoWorldSize = WORLD_SIZE;

      status.textContent = algo.toUpperCase() + ' ROTA HESAPLANIYOR...';
      console.log('[AYAP] Engel haritası: ' + App.props.colliders.length + ' collider tarandı, grid=' + SCAN_GRID);

      const planRes = await fetch('/api/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ start: [startX, startY], goal: [goalX, goalY], algorithm: algo, custom_map: custom_map })
      });
      if (!planRes.ok) throw new Error('Plan API HTTP ' + planRes.status);

      const data = await planRes.json();
      if (data && data.path && data.path.length > 0) {
        App.autoPath = data.path;
        App.autoTargetIndex = 0;
        App.autoAlgo = algo;
        btn.textContent = 'DURDUR (' + data.path.length + ' ADIM)';
        btn.className = 'auto-go-btn active';
        btn.disabled = false;
        status.textContent = algo.toUpperCase() + ' · ' + data.path.length + ' ADIM · SÜRÜŞ AKTİF';
        status.style.color = 'var(--green)';
        if (data.warning) {
          status.textContent += ' ⚠ TEHLİKELİ';
          status.style.color = '#dc3545';
        }
        if (App.hud) App.hud.log('OTONOM: ' + algo.toUpperCase() + ' · ' + data.path.length + ' ADIM');
      } else {
        btn.textContent = 'ROTA BULUNAMADI';
        status.textContent = 'Hedefe ulaşılamıyor, farklı nokta seçin';
        status.style.color = 'var(--red)';
        setTimeout(() => {
          btn.textContent = 'OTONOM SÜRÜŞÜ BAŞLAT (O)';
          btn.className = 'auto-go-btn';
          btn.disabled = false;
        }, 3000);
      }
    } catch (err) {
      console.error('[AYAP] Otonom surus hatasi:', err);
      btn.textContent = 'HATA: ' + (err.message || 'BAĞLANTI');
      status.textContent = err.message;
      status.style.color = 'var(--red)';
      setTimeout(() => {
        btn.textContent = 'OTONOM SÜRÜŞÜ BAŞLAT (O)';
        btn.className = 'auto-go-btn';
        btn.disabled = false;
      }, 4000);
    }
  }

  $('btnAutoDrive').onclick = startAutonomousDrive;
  // startAutonomousDrive'ı global erişime aç (KeyO kısayolu için)
  App.startAutonomousDrive = startAutonomousDrive;

  // Segmented algoritma seçici — butonlar gizli select'i senkronize eder
  $('algoSegWrap').addEventListener('click', (e) => {
    const btn = e.target.closest('.algo-btn');
    if (!btn) return;
    const val = btn.dataset.val;
    $('algoSelect').value = val;
    $('algoSegWrap').querySelectorAll('.algo-btn').forEach(b => b.classList.remove('on'));
    btn.classList.add('on');
    if (App.audio) App.audio.ui('tick');
  });

  // Engel algılama daima açık (eski BAŞLAT/DURDUR toggle'ı kaldırıldı —
  // sensör pasifken işlevsizdi ve panelde yer kaplıyordu).
  $('btnViewSwap').onclick = () => { if (App.toggleViewSwap) App.toggleViewSwap(); };

  $('btnSettings').onclick = () => openPanel('pause', ST.PAUSE);
  $('btnResume').onclick = closePanels;
  $('btnHelp').onclick = () => { $('pause').classList.add('hidden'); openPanel('help', ST.HELP); };
  $('btnCodexFromPause').onclick = () => { $('pause').classList.add('hidden'); openPanel('codex', ST.CODEX); };
  $('btnAbort').onclick = () => {
    Save.write(App.game.save());
    for (const id of ['pause', 'codex', 'help']) $(id).classList.add('hidden');
    showMenu();
  };
  $('cardGo').onclick = () => {
    App.hud.hideCard();
    App.state = ST.PLAY; App.input.lock(); App.input.showTouch(true);
    App.audio.ui('ok');
  };
  // one close path, so the ESC button and the Escape key cannot diverge
  document.querySelectorAll('[data-close]').forEach(b => b.onclick = closePanels);
  addEventListener('beforeunload', () => { if (App.game && App.state >= ST.PLAY) Save.write(App.game.save()); });
}

/* ---------------- settings ---------------- */
function buildSettingsUI() {
  const body = $('settingsBody');
  const S = App.settings;
  const rows = [];
  const seg = (label, note, opts, get, set) => rows.push(
    { type: 'seg', label, note, opts, get, set });
  const rng = (label, note, min, max, step, get, set) => rows.push(
    { type: 'rng', label, note, min, max, step, get, set });

  seg('RENDER KALİTESİ', 'clipmap, gölgeler, kazı ızgarası, kayalar, parçacıklar',
    ['DÜŞÜK', 'ORTA', 'YÜKSEK', 'ÜST DÜZEY'],
    () => ['low', 'medium', 'high', 'ultra'].indexOf(S.quality),
    // setQuality rebuilds the composer, so the final-pass uniforms are new
    // objects — re-apply the user's settings or grain/aberration silently reset.
    (i) => {
      S.quality = ['low', 'medium', 'high', 'ultra'][i];
      App.engine.setQuality(S.quality);
      applyWorldQuality();
      applySettings();
      persist();
    });
  seg('PARLAMA', 'parlak kaynakların etrafındaki ışık dağılımı', ['KAPALI', 'AÇIK'],
    () => S.bloom ? 1 : 0, (i) => { S.bloom = !!i; App.engine.bloom.enabled = !!i; persist(); });
  seg('SENSÖR GÜRÜLTÜSÜ', 'gölgede artan parazit', ['KAPALI', 'DÜŞÜK', 'TAM'],
    () => S.grain === 0 ? 0 : S.grain < 0.7 ? 1 : 2,
    (i) => { S.grain = [0, 0.5, 1][i]; applySettings(); persist(); });
  seg('KROMATİK ABERASYON', 'çerçeve kenarında lens saçılması', ['KAPALI', 'AÇIK'],
    () => S.aberr ? 1 : 0, (i) => { S.aberr = i ? 1 : 0; applySettings(); persist(); });
  seg('YILDIZ ALANI', 'sinematik mod yıldızları güneş ışığında görünür tutar', ['REALİSTİK', 'SİNEMATİK'],
    () => S.stars > 0.5 ? 1 : 0, (i) => { S.stars = i ? 1 : 0.22; applySettings(); persist(); });
  seg('SÜRÜŞ MODU', 'LRV: 13 km/s, 45 sn sondaj, yarım saat pil ömrü',
    ['OYUN', 'LRV'],
    () => S.realistic ? 1 : 0,
    (i) => {
      S.realistic = !!i; applySettings(); persist();
      App.hud.log(i ? 'PROFILE — LRV · 3.6 m/s · 45 s CORE · EXTENDED PACK' : 'PROFILE — ARCADE');
    });
  seg('SİNYAL GECİKMESİ', 'sürüş komutları Ay’a gidip gelir',
    ['KAPALI', 'DÜNYA 2.6 sn'],
    () => S.comms ? 1 : 0,
    (i) => {
      S.comms = !!i; applySettings(); persist();
      App.hud.log(i ? 'UPLINK — 1.28 s EACH WAY, ROUND TRIP 2.56 s' : 'UPLINK — LOCAL CONTROL');
    });
  seg('HUD BOYUTU', 'tüm gösterge panellerini birlikte ölçekler', ['KÜÇÜK', 'NORMAL', 'BÜYÜK'],
    () => S.hudScale < 0.92 ? 0 : S.hudScale > 1.08 ? 2 : 1,
    (i) => { S.hudScale = [0.82, 1, 1.18][i]; applySettings(); persist(); });
  seg('KAMERA OTO-MERKEZ', 'takip görünümü aracın arkasına kayar', ['KAPALI', 'YAVAŞ', 'HIZLI'],
    () => S.autoCentre, (i) => { S.autoCentre = i; App.rig.autoCentre = i; persist(); });
  seg('TERS BAKIŞ', '', ['KAPALI', 'AÇIK'],
    () => S.invertY ? 1 : 0, (i) => { S.invertY = !!i; applySettings(); persist(); });
  seg('ÇEKİŞ KONTROLÜ', 'tekerlekler gömülmeden tork sınırlar', ['KAPALI', 'AÇIK'],
    () => S.tc ? 1 : 0, (i) => { S.tc = !!i; App.game.tc = !!i; persist(); });
  seg('MÜZİK', 'jeneratör, re minör, sakin', ['KAPALI', 'AÇIK'],
    () => S.music ? 1 : 0, (i) => { S.music = !!i; App.audio.setMusic(!!i); persist(); });
  rng('GÖRÜŞ AÇISI', 'derece', 42, 82, 1, () => S.fov, (v) => { S.fov = v; App.rig.fovScale = v / 58; persist(); });
  rng('BAKIŞ HASSASİYETİ', '', 0.25, 3, 0.05, () => S.sens, (v) => { S.sens = v; applySettings(); persist(); });
  rng('EFEKT SESİ', '', 0, 1, 0.05, () => S.volSfx, (v) => { S.volSfx = v; App.audio.setVolumes(v, S.volMusic); persist(); });
  rng('MÜZİK SESİ', '', 0, 1, 0.05, () => S.volMusic, (v) => { S.volMusic = v; App.audio.setVolumes(S.volSfx, v); persist(); });

  body.innerHTML = '';
  for (const r of rows) {
    const d = document.createElement('div'); d.className = 'set-row';
    const l = document.createElement('label');
    l.innerHTML = `${r.label}${r.note ? `<small>${r.note}</small>` : ''}`;
    d.appendChild(l);
    if (r.type === 'seg') {
      const s = document.createElement('div'); s.className = 'seg';
      r.opts.forEach((o, i) => {
        const b = document.createElement('button'); b.textContent = o;
        b.onclick = () => { r.set(i);[...s.children].forEach((c, j) => c.classList.toggle('on', j === i)); App.audio.ui('tick'); };
        s.appendChild(b);
      });
      [...s.children].forEach((c, j) => c.classList.toggle('on', j === r.get()));
      d.appendChild(s);
    } else {
      const wrap = document.createElement('div');
      const i = document.createElement('input');
      i.type = 'range'; i.min = r.min; i.max = r.max; i.step = r.step; i.value = r.get();
      const v = document.createElement('span');
      v.style.cssText = 'margin-left:10px;font-size:10px;color:#6fe3f5;min-width:34px;display:inline-block';
      v.textContent = (+r.get()).toFixed(r.step < 1 ? 2 : 0);
      i.oninput = () => { r.set(+i.value); v.textContent = (+i.value).toFixed(r.step < 1 ? 2 : 0); };
      wrap.appendChild(i); wrap.appendChild(v);
      d.appendChild(wrap);
    }
    body.appendChild(d);
  }
}
function persist() { Save.saveSettings(App.settings); }

/* Save the frame that was just drawn. Photo mode hides the HUD already, so what
   lands on disk is what you framed. */
function saveFrame() {
  try {
    const url = App.engine.renderer.domElement.toDataURL('image/png');
    const a = document.createElement('a');
    const t = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.download = `regolith-${t}.png`;
    a.href = url;
    a.click();
    App.hud.log('FRAME SAVED', 'good');
    App.audio.ui('ok');
  } catch (e) {
    App.hud.log('FRAME CAPTURE FAILED', 'bad');
  }
}

/* Push a tier change through to everything that sized itself from it at boot.
   Engine.setQuality only re-fits the framebuffer, the shadow map and the
   composer; the clipmap, the excavation grid, the trail buffer, the sun mask,
   the boulder density and the dust budget all live out here and used to be
   frozen at whatever guessQuality picked on the first run. On a tablet that
   meant RENDER QUALITY moved almost nothing.

   Cheap because bakeTerrain takes no quality argument: the height field is
   tier-independent, so none of this re-bakes the basin. */
function applyWorldQuality() {
  const q = App.engine.quality;
  App.terrain?.setQuality(q);
  App.props?.setQuality(q);
  App.sky?.setQuality(q);
  App.dust?.setMax(q.dust);
}

function applySettings() {
  const S = App.settings, e = App.engine;
  e.final.uniforms.uGrain.value = S.grain;
  e.final.uniforms.uAberr.value = S.aberr;
  e.bloom.enabled = S.bloom;
  App.rig.invertY = S.invertY;
  App.rig.sens = S.sens;
  App.rig.autoCentre = S.autoCentre;
  App.rig.fovScale = S.fov / 58;
  App.sky.starIntensity = S.stars;
  // Apollo's LRV cruised at ~13 km/h; the arcade default is 30. Every speed
  // threshold in the rover, camera and audio is a fraction of this, so the one
  // assignment retunes all of them.
  DRIVE.maxSpeed = S.realistic ? 3.6 : 8.4;
  DRIVE.commsDelay = S.comms ? EARTH_RTT : 0;
  OPS.drillTime = S.realistic ? 45 : 4.2;
  OPS.drainScale = S.realistic ? 0.125 : 1;
  // one knob for every instrument dimension; the stylesheet does the rest
  document.documentElement.style.setProperty('--hud-k', S.hudScale);
  if (App.audio.ready) App.audio.setVolumes(S.volSfx, S.volMusic);
}

function buildHelpUI() {
  $('keysBody').innerHTML = `
    <div class="keygroup"><h4>SÜRÜŞ</h4>
      ${row('İleri / geri', 'W', 'S')}${row('Dönüş', 'A', 'D')}
      ${row('Fren', 'SPACE')}${row('Şasiyi düzelt', 'X')}
    </div>
    <div class="keygroup"><h4>BİLİM</h4>
      ${row('Yer altı radarı', 'G')}${row('Numune kolunu aç / kapat', 'R')}
      ${row('Kol yönlendirme: uzanma', 'W', 'S')}${row('Kol yönlendirme: sallanma', 'A', 'D')}
      ${row('Hedef noktada sondaj', 'LMB')}
      ${row('Röle işareti bırak', 'B')}${row('Güneş panelini aç / kapat', 'T')}
      ${row('Etkileşim (basılı tut)', 'E')}
    </div>
    <div class="keygroup"><h4>SİSTEMLER</h4>
      ${row('Farlar', 'F')}${row('Kamera modu', 'C')}
      ${row('Fotoğraf modu', 'P')}${row('Kodeks', 'TAB')}
      ${row('Duraklat / sistemler', 'ESC')}${row('HUD aç/kapat', 'H')}
    </div>
    <div class="keygroup"><h4>GÖRÜNÜM</h4>
      ${row('Bakış', 'MOUSE')}${row('Yakınlaştır', 'WHEEL')}
      ${row('Foto modunda: uç', 'W', 'A', 'S', 'D')}
      ${row('Foto modunda: yukarı / aşağı', 'Q', 'Z')}${row('Foto modunda: hızlan', 'SHIFT')}
      ${row('Kareyi PNG olarak kaydet', 'K')}
    </div>
    <div class="keygroup"><h4>OPERASYON NOTLARI</h4>
      <div class="keyrow"><span>Yerçekiminin altıda biri demek tutunmanın altıda biri demek. Erken frenleyin.</span></div>
      <div class="keyrow"><span>Radar 78 m’ye ulaşır. Tarayın, sonra sinyale gidin.</span></div>
      <div class="keyrow"><span>Park edin, kolu açın, nişangahı işarete koyun, sondaj yapın.</span></div>
      <div class="keyrow"><span>Gölgeli zemin paneli şarj etmez. Aydınlatma sınırını takip edin.</span></div>
      <div class="keyrow"><span>Kızak sizi şarj eder ve numunelerinizi alır. 400 m ötede.</span></div>
    </div>`;
  function row(label, ...keys) {
    return `<div class="keyrow"><span>${label}</span><b>${keys.map(k => `<kbd>${k}</kbd>`).join(' ')}</b></div>`;
  }
}

/* ============================================================
   FRAME
   ============================================================ */
let last = performance.now(), acc = 0, fpsT = 0, fpsN = 0;

function frame(now) {
  requestAnimationFrame(frame);
  let dt = (now - last) / 1000; last = now;
  if (dt > 0.1) dt = 0.1;
  tick(dt);
}

/** One simulated + rendered frame. Exposed on the debug handle so a headless
    driver can advance the game without relying on rAF. */
function tick(dt) {
  const playing = App.state === ST.PLAY;

  const input = App.input;
  const raw = input.poll();

  /* ---------------- global keys ---------------- */
  if (input.hit('Escape')) {
    if (App.state === ST.PLAY) openPanel('pause', ST.PAUSE);
    else if (App.state === ST.PAUSE || App.state === ST.CODEX || App.state === ST.HELP) closePanels();
  }
  if (input.hit('Tab')) {
    if (App.state === ST.PLAY) { App.hud.refreshCodex(App.game); openPanel('codex', ST.CODEX); }
    else if (App.state === ST.CODEX) closePanels();
  }
  if (input.hit('KeyH') && App.state >= ST.PLAY) {
    App.settings.hudOn = !App.settings.hudOn;
    App.hud.el.hud.style.opacity = App.settings.hudOn ? '' : '0';
  }

  if (playing) stepWorld(dt, raw, input);
  else if (App.state !== ST.BOOT) idleWorld(dt);

  /* ---------------- sun bearing on screen, for the flare ---------------- */
  const sp = _v.copy(App.sky.sunDir).multiplyScalar(4000).add(App.engine.camera.position)
    .project(App.engine.camera);
  const front = App.sky.sunDir.dot(App.engine.camera.getWorldDirection(_v2)) > 0;
  const vis = front && App.sky.sunDir.y > -0.02
    ? clamp(1 - Math.max(Math.abs(sp.x), Math.abs(sp.y)) * 0.42, 0, 1) * clamp(App.sky.sunDir.y * 14, 0, 1)
    : 0;
  App.engine.final.uniforms.uSunUV.value.set(sp.x * 0.5 + 0.5, sp.y * 0.5 + 0.5, vis * 0.9);

  // Takas modunda FPV kamera pozu HER kare güncellenmeli: büyük ekran bu
  // kamerayla render ediyor; aksi halde görüntü 5 karede bir donar ve
  // overlay box'ları görüntüyle uyuşmaz ("lakasız box" bug'ı). Render'dan
  // ÖNCE set edilir ki büyük ekran ve overlay aynı pozu kullansın.
  if (App.fpvSwapped && App.fpv && App.rover && App.state === ST.PLAY) {
    const c = App.fpv.camera, rv = App.rover;
    c.position.set(0, 0.005, 0.174).applyMatrix4(rv.head.matrixWorld);
    rv.head.getWorldQuaternion(_autoQ);
    c.quaternion.copy(_autoQ);
    c.rotateY(Math.PI);
    c.rotateX(-0.08);
    c.aspect = window.innerWidth / Math.max(1, window.innerHeight);
    c.fov = App.rig.fov * App.rig.fovScale;
    c.updateProjectionMatrix();
    c.updateMatrixWorld(true);
  }

  App.engine.render(dt);

  // ── Engel Algılama Sensör Görüntüsü (3D FPV + 2D Overlay) ──
  if (App.fpvActive && App.fpv && App.rover && App.state === ST.PLAY) {
    App.fpv.frameCount++;
    // Takas modunda overlay BÜYÜK ekranda ana HUD'dur → her kare; normal
    // modda mini panel için 5 karede bir yeter (readback tasarrufu).
    const fpvCadence = App.fpvSwapped ? 1 : 5;
    if (App.fpv.frameCount % fpvCadence === 0) {
      let g = App.fpv.ctx;
      if (!g) return;
      let W = 420, H = 250;   // mini panel boyutu; takas modunda overlay'e geçer
      const rover = App.rover;
      const cam = App.fpv.camera;
      const r = App.engine.renderer;

      // ── 1. FPV Kamerayı modeldeki GERÇEK kamera başına monte et ──
      // rover.js build(): mast (0.38, 0.83, 0.72) üstünde head (0, 1.20),
      // stereo gözler + lensler head'in +Z yüzünde. Kamera gözlerin hizasında
      // (merkez, lens düzlemi) oturur ve mast'ın dünyadaki yönünü alır — mast
      // operatör bakışını takip ettiği için panel de kamera direğini izler.
      // Poz her karede güncellenir: takas modunda BÜYÜK ekran bu kamerayla
      // render yapıyor (RenderPass üzerinde); yalnız mini panelin mast
      // görüntüsü takas modunda çizilmez.
      cam.position.set(0, 0.005, 0.174).applyMatrix4(rover.head.matrixWorld);
      rover.head.getWorldQuaternion(_autoQ);
      cam.quaternion.copy(_autoQ);
      // Gözler head +Z'ye bakar; Three kameraları yerel -Z'ye → 180° çevir.
      cam.rotateY(Math.PI);
      cam.rotateX(-0.08); // lens ekseni hafif yukarı; hafif aşağı kompanse
      cam.updateMatrixWorld(true);

      // Panel tamponu: iki dal da aynı flip-arsa mekanizmasını kullanır
      const tmp = App.fpv.tmpCanvas || (App.fpv.tmpCanvas = document.createElement('canvas'));
      if (tmp.width !== W || tmp.height !== H) { tmp.width = W; tmp.height = H; }
      const tctx = tmp.getContext('2d');

      // Takas modunda: büyük ekran pencere aspect'iyle FPV gösteriyor;
      // FOV'u takip kamerasının dinamik değerinden aynala (aynı hız hissi).
      if (App.fpvSwapped) {
        cam.aspect = window.innerWidth / Math.max(1, window.innerHeight);
        cam.fov = App.rig.fov * App.rig.fovScale;
        cam.updateProjectionMatrix();
      } else {
        // ── 2. Sahneyi HDR RenderTarget'a çiz (mini panel mast görüntüsü) ──
        r.setRenderTarget(App.fpv.hdr);
        r.clear();
        r.render(App.engine.scene, cam);
        // ── 3. ACES + gamma'yı GPU'da byte hedefe indir, 8-bit oku ──
        r.setRenderTarget(App.fpv.rt);
        r.render(App.fpv.quadScene, App.fpv.quadCam);
        r.setRenderTarget(null);
        r.readRenderTargetPixels(App.fpv.rt, 0, 0, W, H, App.fpv.pixels);
        const src = App.fpv.pixels;
        // GL alttan üste satır sıralar; canvas üstten üste ister → Y ekseni flip.
        // Tamponun kendisi ImageData olmadığından, flip'li View'u canvas'a tek
        // drawImage ile bastırıyoruz (piksel piksel döngüye gerek yok).
        const img = tctx.createImageData(W, H);
        new Uint8ClampedArray(img.data.buffer).set(src);
        tctx.putImageData(img, 0, 0);
        g.save();
        g.translate(0, H); g.scale(1, -1);
        g.drawImage(tmp, 0, 0);
        g.restore();
      } // !fpvSwapped — mini panelin mast görüntüsü bitti

      // ── Görünüm takası: mini panel 3. şahıs (chase) görüntü verir ──
      if (App.fpvSwapped) {
        const savedTM = r.toneMapping;
        r.toneMapping = THREE.ACESFilmicToneMapping;   // readback linear HDR'yi byte'a ezer
        r.setRenderTarget(App.fpv.hdr);
        r.render(App.engine.scene, App.engine.camera); // ana (chase) kamera
        r.setRenderTarget(App.fpv.rt);
        r.render(App.fpv.quadScene, App.fpv.quadCam);  // ACES + gamma
        r.setRenderTarget(null);
        r.toneMapping = savedTM;
        r.readRenderTargetPixels(App.fpv.rt, 0, 0, W, H, App.fpv.pixels);
        const s2 = App.fpv.pixels;
        const img2 = tctx.createImageData(W, H);
        new Uint8ClampedArray(img2.data.buffer).set(s2);
        tctx.putImageData(img2, 0, 0);
        g.save();
        g.translate(0, H); g.scale(1, -1);
        g.drawImage(tmp, 0, 0);
        g.restore();
        g.fillStyle = 'rgba(111,227,245,0.75)';
        g.font = '10px ui-monospace, monospace';
        g.fillText('TAKİP KAMERASI', 8, 16);
      }

      // ── Takas modunda overlay BÜYÜK ekrana taşınır: kaya bracket'ları,
      // krater/şev taraması, vignette, banner ve nişangah şeffaf tam ekran
      // fpvHudOverlay canvas'ına çizilir; mini panel yalnız takip görüntüsü
      // + etiketiyle kalır. Box boyutları projeksiyon ölçeğinden geldiği
      // için büyük ekranda doğal biçimde büyür.
      if (App.fpvSwapped) {
        g = App.fpv.hudOverlay.getContext('2d');
        W = window.innerWidth;
        H = window.innerHeight;
        g.clearRect(0, 0, W, H);
      }
      // Overlay fontları panel boyutuna göre seçildi; büyük ekranda panelin
      // yüksekliğine oranla büyütülür (ekranın ~%5'i kadar taban çizgisi).
      const ovFont = (base) => Math.round(base * (App.fpvSwapped ? Math.max(1, H / 250) : 1));

      // ── 4. 2D Overlay: Askeri HUD Bounding Box + Kademeli Uyarı ──
      const rp = rover.pos;
      const rf = rover.forward;
      const rr = rover.right;
      const _time = performance.now() * 0.001;

      // Askeri HUD tarzı köşe bracket çizim fonksiyonu
      const drawBracket = (sx, sy, bw, bh, color, lineW, cornerLen) => {
        g.strokeStyle = color;
        g.lineWidth = lineW;
        const cl = cornerLen || Math.min(bw, bh) * 0.3;
        const x1 = sx - bw / 2, y1 = sy - bh, x2 = sx + bw / 2, y2 = sy;
        g.beginPath();
        // Sol üst köşe
        g.moveTo(x1, y1 + cl); g.lineTo(x1, y1); g.lineTo(x1 + cl, y1);
        // Sağ üst köşe
        g.moveTo(x2 - cl, y1); g.lineTo(x2, y1); g.lineTo(x2, y1 + cl);
        // Sol alt köşe
        g.moveTo(x1, y2 - cl); g.lineTo(x1, y2); g.lineTo(x1 + cl, y2);
        // Sağ alt köşe
        g.moveTo(x2 - cl, y2); g.lineTo(x2, y2); g.lineTo(x2, y2 - cl);
        g.stroke();
      };

      // Tehlike seviyesi belirleme fonksiyonu
      const getDangerLevel = (dist) => {
        if (dist <= 4) return { level: 3, color: '#ff3333', label: '⛔ TEHLİKE', blink: true };
        if (dist <= 6) return { level: 2, color: '#ff6600', label: '⚠ DİKKAT', blink: false };
        if (dist <= 10) return { level: 1, color: '#ffb454', label: 'DİKKAT — YAVAŞLA', blink: false };
        return { level: 0, color: '#28a745', label: null, blink: false };
      };

      let detected = 0;
      let closestDist = Infinity;
      let closestDanger = null;

      // ── Kaya/Engel tespiti ──
      // Her collider küre varsayılır: merkezi projekte edilir, yarıçapı
      // view-space derinlikten ekran ölçeğine çevrilir. Böylece box'ın boyutu
      // kameradan gerçek uzaklıkla küçülür — sabit "80/mesafe" yamaları yerine.
      if (App.props && App.props.colliders) {
        const _p = new THREE.Vector3();
        const vFov = (cam.fov * Math.PI) / 180;         // dikey FOV, radyan
        const halfH = Math.tan(vFov * 0.5);             // derinlik=1'de yarı yükseklik
        for (const c of App.props.colliders) {
          if (!c) continue;
          const cx = c.x, cz = c.z;
          if (cx === undefined || cz === undefined) continue;

          const dx = cx - rp.x;
          const dz = cz - rp.z;
          const dist = Math.sqrt(dx * dx + dz * dz);
          if (dist > 80 || dist < 0.3) continue;

          // Kaba arka testi: rover'a göre dünya ekseninde arkada, net kamera
          // boşluğundan uzaksa (ok doğrultusunda -2 m'den geride) tamamen atla.
          const localForward = dx * rf.x + dz * rf.z;
          if (localForward < -2) continue;

          const rad = c.r || 1.5;
          const gy = App.terrain ? App.terrain.heightAt(cx, cz) : 0;
          // Kayalar gömülü çizilir (y -= size*0.24); tepe noktası onu yakalar,
          // merkez ise silüetin ortasına yakın kalır.
          _p.set(cx, gy + rad * 0.1, cz);
          // Merkezi elle view-space'e taşı: derinlik, yarıçap ölçeği için lazım.
          _v3.copy(_p).applyMatrix4(cam.matrixWorldInverse);
          const depth = -_v3.z;
          if (depth < cam.near * 0.5) continue;           // kamera boşluğunda/arkasında
          if (depth - rad > 200) continue;                // fpv far düzlemi
          const pxScale = (H * 0.5) / (halfH * depth);    // 1 dünya metre = px
          const sr = rad * pxScale;                       // kürenin ekran yarıçapı
          if (sr < 3) continue;                           // 3 px'in altı gürültü

          _p.project(cam);
          if (_p.z < -1 || _p.z > 1) continue;
          const screenX = ((_p.x + 1) / 2) * W;
          const screenY = ((1 - _p.y) / 2) * H;
          // Küre, kutunun kenarındayken görülebiliyor: ekran sınırı tam değil,
          // yarıçap payıyla süz. Kutunun tamamı ekran dışıysa çizme.
          const bw = Math.max(14, sr * 2.2), bh = Math.max(12, sr * 2.0);
          if (screenX + bw / 2 < 0 || screenX - bw / 2 > W ||
            screenY + bh < 0 || screenY - bh > H) continue;

          const danger = getDangerLevel(dist);

          // Yanıp sönme efekti
          const visible = !danger.blink || Math.sin(_time * 8) > -0.3;
          if (!visible) { detected++; continue; }

          const alpha = danger.level >= 2 ? 0.95 : danger.level === 1 ? 0.8 : 0.55;
          g.globalAlpha = alpha;

          // Bracket bounding box çiz — tepe merkezli: ay = merkezY - bh
          const lw = danger.level >= 2 ? 2.5 : danger.level === 1 ? 1.8 : 1;
          drawBracket(screenX, screenY, bw, bh, danger.color, lw);

          // Tehlike durumunda ikinci dış bracket (çift çerçeve efekti)
          if (danger.level >= 2) {
            g.globalAlpha = alpha * 0.4;
            drawBracket(screenX, screenY, bw + 8, bh + 8, danger.color, 1);
            g.globalAlpha = alpha;
          }

          // Etiket: Tür + Mesafe
          g.fillStyle = danger.color;
          g.font = ovFont(danger.level >= 1 ? 10 : 9) + 'px ui-monospace, monospace';
          g.textAlign = 'center';
          const typeName = c.kind === 'rock' ? 'KAYA' : 'ENGEL';
          g.fillText(typeName + ' ' + dist.toFixed(1) + 'm', screenX, screenY - bh - 5);

          // 10m altındaysa uyarı etiketi de göster
          if (danger.label) {
            g.font = 'bold ' + ovFont(9) + 'px ui-monospace, monospace';
            g.fillText(danger.label, screenX, screenY + 12);
          }

          // Hedef çizgisi (merkezden engele)
          if (danger.level >= 1) {
            g.strokeStyle = danger.color;
            g.lineWidth = 0.5;
            g.globalAlpha = 0.25;
            g.setLineDash([2, 4]);
            g.beginPath();
            g.moveTo(W / 2, H * 0.5);
            g.lineTo(screenX, screenY - bh / 2);
            g.stroke();
            g.setLineDash([]);
          }

          g.globalAlpha = 1.0;
          g.textAlign = 'left';
          detected++;

          // En yakın tehlike takibi
          if (dist < closestDist) {
            closestDist = dist;
            closestDanger = danger;
          }
        }
      }

      // ── Eğim/Krater kontrolü ──
      // Tek bir bakış doğrusu yerine FOV'un ortasını örten bir ışın yelpazesi
      // taranır: her ışın boyunca yükseklik profili toplanır. İki yanı yukarıda
      // kalan nokta KRATER, ani düşüş ise ŞEV olarak işaretlenir. Işın başına
      // yalnız en yakın tehlike çizilir; bitişik ışınlar aynı çukuru paylaşır.
      if (App.terrain) {
        const _pc = new THREE.Vector3();
        const BEARINGS = [-0.7, -0.45, -0.25, -0.1, 0, 0.1, 0.25, 0.45, 0.7];
        const marked = [];   // {b, s} — aynı çukura iki bracket çizmemek için
        for (const b of BEARINGS) {
          const cosB = Math.cos(b), sinB = Math.sin(b);
          const dirX = rf.x * cosB - rf.z * sinB;      // ileri'yi zeminde b kadar döndür
          const dirZ = rf.z * cosB + rf.x * sinB;
          const S0 = 3, DS = 1.5, N_S = 26;            // 3 .. 40.5 m
          const hs = new Float32Array(N_S);
          for (let i = 0; i < N_S; i++) {
            const s = S0 + i * DS;
            hs[i] = App.terrain.heightAt(rp.x + dirX * s, rp.z + dirZ * s);
          }
          for (let i = 1; i < N_S - 1; i++) {
            const s = S0 + i * DS;
            const pitLeft = hs[i - 1] - hs[i];         // iki yanı yukarıda mı
            const pitRight = hs[i + 1] - hs[i];
            const steepest = Math.max(hs[i - 1] - hs[i], hs[i] - hs[i + 1]);
            const slopeDeg = Math.atan2(steepest, DS) * 57.29578;
            const isPit = pitLeft > 0.55 && pitRight > 0.35;
            const isCliff = slopeDeg > 28;
            if (!isPit && !isCliff) continue;
            if (marked.some(m => Math.abs(m.b - b) < 0.12 && Math.abs(m.s - s) < 3)) break;
            marked.push({ b, s });

            _pc.set(rp.x + dirX * s, hs[i], rp.z + dirZ * s).project(cam);
            if (_pc.z < -1 || _pc.z > 1) continue;
            const screenX = ((_pc.x + 1) / 2) * W;
            const screenY = ((1 - _pc.y) / 2) * H;
            const baseSize = Math.max(16, 130 / s);

            const danger = getDangerLevel(s);
            const visible = !danger.blink || Math.sin(_time * 8) > -0.3;
            if (!visible) { detected++; break; }

            const alpha = danger.level >= 2 ? 0.9 : danger.level === 1 ? 0.7 : 0.45;
            g.globalAlpha = alpha;

            // Dashed bracket — tabana oturur
            g.setLineDash([4, 3]);
            drawBracket(screenX, screenY + baseSize / 2, baseSize * 2, baseSize, danger.color, danger.level >= 1 ? 2 : 1);
            g.setLineDash([]);

            // Etiket
            g.fillStyle = danger.color;
            g.font = ovFont(danger.level >= 1 ? 10 : 9) + 'px ui-monospace, monospace';
            g.textAlign = 'center';
            g.fillText((isPit ? 'KRATER ' : 'ŞEV ') + s.toFixed(0) + 'm', screenX, screenY - baseSize / 2 - 5);

            if (danger.label) {
              g.font = 'bold ' + ovFont(9) + 'px ui-monospace, monospace';
              g.fillText(danger.label, screenX, screenY + baseSize / 2 + 14);
            }

            g.globalAlpha = 1.0;
            g.textAlign = 'left';
            detected++;

            if (s < closestDist) {
              closestDist = s;
              closestDanger = danger;
            }
            break;   // bu ışında en yakın tehlike yeter
          }
        }
      }

      // ── Tehlike Vignette Efekti ──
      if (closestDanger && closestDanger.level >= 2) {
        const vigAlpha = closestDanger.level === 3
          ? 0.25 + Math.sin(_time * 6) * 0.12
          : 0.12;
        const vigColor = closestDanger.level === 3 ? '255,50,50' : '255,102,0';
        // Kenar vignette: 4 kenardan gradient
        const grd_l = g.createLinearGradient(0, 0, 40, 0);
        grd_l.addColorStop(0, `rgba(${vigColor},${vigAlpha})`); grd_l.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = grd_l; g.fillRect(0, 0, 40, H);
        const grd_r = g.createLinearGradient(W, 0, W - 40, 0);
        grd_r.addColorStop(0, `rgba(${vigColor},${vigAlpha})`); grd_r.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = grd_r; g.fillRect(W - 40, 0, 40, H);
        const grd_t = g.createLinearGradient(0, 0, 0, 25);
        grd_t.addColorStop(0, `rgba(${vigColor},${vigAlpha})`); grd_t.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = grd_t; g.fillRect(0, 0, W, 25);
        const grd_b = g.createLinearGradient(0, H, 0, H - 25);
        grd_b.addColorStop(0, `rgba(${vigColor},${vigAlpha})`); grd_b.addColorStop(1, 'rgba(0,0,0,0)');
        g.fillStyle = grd_b; g.fillRect(0, H - 25, W, 25);
      }

      // ── Merkezi Uyarı Banner ──
      if (closestDanger && closestDanger.level >= 1) {
        const bannerVisible = !closestDanger.blink || Math.sin(_time * 8) > -0.3;
        if (bannerVisible) {
          const bannerY = H - 32;
          const bannerH = 22;
          const bgAlpha = closestDanger.level === 3 ? 0.7 : closestDanger.level === 2 ? 0.5 : 0.35;

          // Banner arka plan
          g.fillStyle = closestDanger.level === 3 ? `rgba(180,20,20,${bgAlpha})`
            : closestDanger.level === 2 ? `rgba(160,70,0,${bgAlpha})`
              : `rgba(160,120,20,${bgAlpha})`;
          g.fillRect(W * 0.15, bannerY, W * 0.7, bannerH);

          // Banner kenar çizgisi
          g.strokeStyle = closestDanger.color;
          g.lineWidth = 1;
          g.strokeRect(W * 0.15, bannerY, W * 0.7, bannerH);

          // Banner metin
          g.fillStyle = closestDanger.color;
          g.font = 'bold ' + ovFont(11) + 'px ui-monospace, monospace';
          g.textAlign = 'center';
          g.fillText(closestDanger.label + '  ▸ ' + closestDist.toFixed(1) + 'm', W / 2, bannerY + 15);
          g.textAlign = 'left';
        }
      }

      // ── HUD Overlay ──
      g.fillStyle = 'rgba(111,227,245,0.75)';
      g.font = ovFont(10) + 'px ui-monospace, monospace';
      g.fillText('● 3D SENSÖR AKTİF', 8, 16);
      g.fillText('MENZIL: 80m', 8, 30);
      g.fillStyle = detected > 0 ? '#ffb454' : 'rgba(111,227,245,0.75)';
      g.fillText('TESPİT: ' + detected, W - 110, 16);
      g.fillStyle = 'rgba(111,227,245,0.75)';
      g.fillText('HIZ: ' + Math.abs(rover.speed).toFixed(1) + ' m/s', W - 110, H - 8);

      // Merkez nişangahı
      g.strokeStyle = 'rgba(111,227,245,0.45)';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(W / 2 - 14, H * 0.5); g.lineTo(W / 2 - 5, H * 0.5);
      g.moveTo(W / 2 + 5, H * 0.5); g.lineTo(W / 2 + 14, H * 0.5);
      g.moveTo(W / 2, H * 0.5 - 14); g.lineTo(W / 2, H * 0.5 - 5);
      g.moveTo(W / 2, H * 0.5 + 5); g.lineTo(W / 2, H * 0.5 + 14);
      g.stroke();
      // Merkez nokta
      g.fillStyle = 'rgba(111,227,245,0.35)';
      g.beginPath(); g.arc(W / 2, H * 0.5, 1.5, 0, 6.2832); g.fill();

      // Scan line efekti
      g.fillStyle = 'rgba(111,227,245,0.02)';
      for (let sy = 0; sy < H; sy += 3) g.fillRect(0, sy, W, 1);

      // Global en yakın tehlike bilgisini güncelle
      App.fpvClosestDanger = { dist: closestDist, level: closestDanger ? closestDanger.level : 0 };
    }
  }

  // Must run in the same task as the draw: the drawing buffer is cleared before
  // the next event loop turn unless preserveDrawingBuffer is on, which costs
  // performance on every frame to serve a key almost nobody presses.
  if (App.wantShot) { App.wantShot = false; saveFrame(); }
  input.endFrame();

  fpsT += dt; fpsN++;
  if (fpsT > 1) { App.fps = fpsN / fpsT; fpsT = 0; fpsN = 0; }
  void acc;
}

/* ---------------- the world when nobody is driving ---------------- */
function idleWorld(dt) {
  App.elapsed += dt;
  App.sunAz += dt * 0.0060;
  App.sky.setSun(App.sunAz, sunAltitude(App.sunAz));
  syncSun();
  // a slow orbit over the basin behind the menus
  const t = App.elapsed * 0.045;
  const cx = Math.cos(t) * 150, cz = Math.sin(t) * 150;
  const cy = App.terrain.heightAt(cx, cz) + 46 + Math.sin(t * 1.7) * 10;
  App.engine.camera.position.set(cx, cy, cz);
  App.engine.camera.lookAt(0, App.terrain.heightAt(0, 0) + 14, 0);
  App.terrain.update(dt, App.engine.camera, App.sky.sunDir);
  App.sky.update(dt, App.engine.camera, App.elapsed);
  App.props.update(dt, App.elapsed, App.engine.camera);
  App.engine.aimShadow(_v.set(cx, cy - 40, cz), App.sky.sunDir);
}

/* Commands in flight to the rover.

   Only the DRIVE axes go through here, not arm aiming and not the camera. That
   is a design call, not a modelling shortcut, and it is worth being explicit
   about: latency is interesting where it forces anticipation — you brake before
   you think you need to, and a boulder you can already see is one you may
   already have hit. Aiming a drill is point-and-hold; the same 2.6 s there is
   friction with no decision in it. The chase camera is not a real camera on a
   real rover at all, so delaying it would buy nothing. */
const cmdQueue = [];

function pumpCommands(now, live) {
  const d = DRIVE.commsDelay;
  if (d <= 0) { cmdQueue.length = 0; return live; }
  cmdQueue.push({ t: now, ...live });
  // Everything stamped before now-d has arrived; the last of those is what the
  // rover is acting on. Nothing yet => the first commands are still crossing.
  let arrived = null;
  while (cmdQueue.length && cmdQueue[0].t <= now - d) arrived = cmdQueue.shift();
  return arrived || { throttle: 0, steer: 0, brake: 0 };
}

/* ---------------- driving ---------------- */
function stepWorld(dt, raw, input) {
  const { rover, terrain, sky, props, dust, game, rig, engine, audio, hud } = App;
  App.elapsed += dt;

  /* ---- sun: at 73° N it circles rather than arcs ---- */
  App.sunAz += dt * 0.0060;
  sky.setSun(App.sunAz, sunAltitude(App.sunAz));
  syncSun();
  if (!App._envT || App.elapsed - App._envT > 6) { App._envT = App.elapsed; sky.markEnvDirty(); }

  /* ---- controls ---- */
  const photo = rig.mode === CAM.PHOTO;
  const sent = pumpCommands(App.elapsed, {
    throttle: photo ? 0 : raw.throttle,
    steer: photo ? 0 : raw.steer,
    brake: photo ? 1 : raw.brake,
  });
  const ctl = { throttle: sent.throttle, steer: sent.steer, brake: sent.brake, tc: game.tc };
  if (photo) { ctl.throttle = 0; ctl.steer = 0; ctl.brake = 1; }

  /* ---- Otonom Sürüş Mantığı ---- */
  if (App.autoPath && App.autoTargetIndex < App.autoPath.length) {
    const GRID_N = App.autoScanGrid || 100;
    const W_SIZE = App.autoWorldSize || 1000;
    const CELL = W_SIZE / GRID_N;

    const targetNode = App.autoPath[App.autoTargetIndex];
    const targetX = targetNode[0] * CELL - W_SIZE / 2 + CELL / 2;
    const targetZ = targetNode[1] * CELL - W_SIZE / 2 + CELL / 2;

    const dx = targetX - rover.pos.x;
    const dz = targetZ - rover.pos.z;
    const dist = Math.sqrt(dx * dx + dz * dz);

    // ── Gerçek zamanlı engel kontrolü: 8m önde kaya/krater var mı? ──
    let obstacleAhead = false;
    if (App.props && App.props.colliders) {
      const fwdCheck = rover.forward;
      const checkX = rover.pos.x + fwdCheck.x * 8;
      const checkZ = rover.pos.z + fwdCheck.z * 8;
      for (const c of App.props.colliders) {
        if (!c) continue;
        const cr = c.r || 2;
        const ox = c.x, oz = c.z;
        if (ox === undefined || oz === undefined) continue;
        const odx = ox - checkX, odz = oz - checkZ;
        if (odx * odx + odz * odz < (cr + 3) * (cr + 3)) {
          obstacleAhead = true;
          break;
        }
      }
      // Krater/şev kontrolü: 8m ilerideki zemin şimdikinden çok alçaksa
      // (düşüş) ya da çok yükseksa (duvar) engel say. Replan haritadaki
      // eğim maliyetiyle bu çukuru zaten dolaşır.
      if (!obstacleAhead && App.terrain) {
        const curH = App.terrain.heightAt(rover.pos.x, rover.pos.z);
        const aheadH = App.terrain.heightAt(checkX, checkZ);
        if (curH - aheadH > 2.5 || aheadH - curH > 3.5) obstacleAhead = true;
      }
    }

    // Tek seferlik yeniden rota: ENGEL temizlendikten SONRA çağrılır.
    // Sadece frenleyip rota yenilemek yetmez — engel hâlâ 8m öndedir ve
    // geri gitmeyi bilmeyen rover sonsuz döngüye girer (eski bug).
    // Güvenlik valfi: rota noktasına ulaşıp ilerleme kaydedince sayaç
    // sıfırlanır; 5 ilerlemesiz denemede otonom sürüş güvenli durur.
    const startReplan = () => {
      App._revAttempts = (App._revAttempts || 0) + 1;
      App.autoPath = null;
      const statusEl = $('autoStatus');
      if (App._revAttempts >= 5) {
        if (App.hud) App.hud.log('✖ ENGELLİ BÖLGE — OTONOM DURDURULDU', 'bad');
        if (statusEl) { statusEl.textContent = '✖ ÇIKIŞ YOK — MANUEL SÜRÜŞ GEREKLİ'; statusEl.style.color = '#dc3545'; }
        const btn = $('btnAutoDrive');
        btn.textContent = 'OTONOM SÜRÜŞÜ BAŞLAT (O)';
        btn.disabled = false;
        btn.className = 'auto-go-btn';
        return;
      }
      if (App.hud) App.hud.log('⚠ HARİTA YENİDEN HESAPLANIYOR');
      if (statusEl) { statusEl.textContent = '⚠ YENİDEN ROTALANIYOR...'; statusEl.style.color = '#ffb454'; }
      if (App.startAutonomousDrive) {
        setTimeout(() => { if (App.startAutonomousDrive) App.startAutonomousDrive(); }, 400);
      }
    };

    // ── D* Lite: engel algılayınca DURMADAN anlık yol güncelleme ──
    // A* ve Hybrid A* dur-geri git-yeniden hesapla; D* Lite ise
    // yürürken arka planda yeni yol hesaplar (incremental replan).
    const isIncrementalAlgo = App.autoAlgo === 'dlite';

    if (obstacleAhead && isIncrementalAlgo && !App._dliteReplanning) {
      // D* Lite: durmadan, arka planda yeniden rotalanma başlat
      App._dliteReplanning = true;
      App._revAttempts = (App._revAttempts || 0) + 1;
      if (App._revAttempts >= 5) {
        if (App.hud) App.hud.log('✖ ENGELLİ BÖLGE — OTONOM DURDURULDU', 'bad');
        App.autoPath = null;
        App._dliteReplanning = false;
        const statusEl2 = $('autoStatus');
        if (statusEl2) { statusEl2.textContent = '✖ ÇIKIŞ YOK'; statusEl2.style.color = '#dc3545'; }
        const btn2 = $('btnAutoDrive');
        btn2.textContent = 'OTONOM SÜRÜŞÜ BAŞLAT (O)'; btn2.disabled = false;
        btn2.className = 'auto-go-btn';
      } else {
        if (App.hud) App.hud.log('D* LITE · ANLIK YOL GÜNCELLENİYOR');
        const statusEl2 = $('autoStatus');
        if (statusEl2) { statusEl2.textContent = 'D* LITE · YOL GÜNCELLENİYOR...'; statusEl2.style.color = '#ffb454'; }
        // Yavaşla ama durma
        ctl.throttle = 0.15; ctl.brake = 0; ctl.steer = 0;
        // Arka planda yeni rota hesapla
        setTimeout(() => {
          if (App.startAutonomousDrive) {
            // Mevcut path'i sil ki startAutonomousDrive "durdur" moduna girmesin
            App.autoPath = null;
            App._dliteReplanning = false;
            App.startAutonomousDrive();
          }
        }, 200);
      }
    } else if (obstacleAhead && !isIncrementalAlgo && !App.autoReversing) {
      // A* / Hybrid A*: dur, geri manevra yap, sonra AYNI YOLA devam et.
      // A* yolu bir kez hesaplar ve değiştirmez — replan yapmaz.
      App.autoReversing = true;
      App._revMinT = App.elapsed + 1.0;
      App._revMaxT = App.elapsed + 6.0;
      ctl.throttle = 0; ctl.brake = 1; ctl.steer = 0;
      if (App.hud) App.hud.log('⚠ ENGEL TESPİT — GERİ MANEVRA');
      const statusEl = $('autoStatus');
      if (statusEl) { statusEl.textContent = '⚠ ENGEL — GERİ MANEVRA...'; statusEl.style.color = '#ff6600'; }
    } else if (App.autoReversing) {
      // A* / Hybrid A*: Geri manevra — arc çizerek geri, sonra AYNI yola devam
      ctl.throttle = -0.55; ctl.brake = 0; ctl.steer = 0.3;
      if ((App.elapsed >= App._revMinT && !obstacleAhead) || App.elapsed >= App._revMaxT) {
        App.autoReversing = false;
        // A*/Hybrid A*: yol değişmez, aynı path'e devam et
        if (App.hud) App.hud.log('A* · AYNI ROTA İLE DEVAM');
        const statusEl = $('autoStatus');
        if (statusEl) {
          statusEl.textContent = App.autoAlgo.toUpperCase() + ' · ROTA DEVAM EDİYOR';
          statusEl.style.color = 'var(--green)';
        }
      }
    } else if (dist < CELL * 1.2) {
      // Hedefe yaklaştı — bir sonraki noktaya geç (ATLAMA YOK, her noktayı takip et)
      App._revAttempts = 0;   // ilerleme var: takılma sayacını sıfırla
      App.autoTargetIndex++;
      if (App.autoTargetIndex >= App.autoPath.length) {
        App.autoPath = null;
        App.autoGoalWorld = null;
        App._dliteReplanning = false;
        $('btnAutoDrive').textContent = "OTONOM SÜRÜŞÜ BAŞLAT (O)";
        $('btnAutoDrive').disabled = false;
        $('btnAutoDrive').className = 'auto-go-btn';
        const statusEl = $('autoStatus');
        if (statusEl) { statusEl.textContent = 'HEDEFE ULAŞILDI ✓'; statusEl.style.color = 'var(--green)'; }
        if (App.hud) App.hud.log("HEDEFE ULAŞILDI ✓");
      }
    } else {
      // Hedefe doğru sür
      const fwd = rover.forward;
      _autoTgt.set(dx, 0, dz).normalize();
      const dot = fwd.dot(_autoTgt);
      _autoCross.copy(fwd).cross(_autoTgt);

      const turnSign = _autoCross.y > 0 ? -1 : (_autoCross.y < 0 ? 1 : 0);
      // Daha hassas direksiyon: düşük hızda daha sert dön
      const steerAmount = Math.min(1.0, (1.0 - Math.max(0, dot)) * 3.0);
      ctl.steer = turnSign * steerAmount;
      // Dönüşte yavaşla, düz yolda hızlan
      ctl.throttle = dot > 0.7 ? 0.7 : (dot > 0.3 ? 0.4 : 0.15);
      ctl.brake = 0;
    }
  }

  App.cmdInFlight = cmdQueue.length;

  if (input.hit('KeyF')) { rover.headlights = !rover.headlights; audio.ui('tick'); hud.log(rover.headlights ? 'LAMPS ON' : 'LAMPS OFF'); }
  if (input.hit('KeyG')) game.doScan();
  if (input.hit('KeyO') && App.startAutonomousDrive) App.startAutonomousDrive();
  if (input.hit('KeyV') && App.toggleViewSwap) App.toggleViewSwap();

  /* ---- arm: R deploys it, then the drive keys aim it ----
     Reusing WASD costs no new bindings and is unambiguous, because you have to
     be stopped to drill anyway. The hill hold keeps the chassis where you left
     it while you line the bit up. */
  if (input.hit('KeyR')) game.toggleArm();
  if (rover.armOut) {
    const spd = dt * 1.5;
    rover.armYaw = clamp(rover.armYaw - raw.steer * spd, -0.95, 0.95);
    rover.armReach = clamp(rover.armReach + raw.throttle * spd * 0.8, 0.55, 1.62);
    ctl.throttle = 0; ctl.steer = 0; ctl.brake = 1;      // chassis is parked while aiming
    // `clicked` as well as `down`: a phone tap can begin and end between two
    // frames, and checking only `down` silently drops it.
    if ((input.mouse.down || input.mouse.clicked) && !game.drill.active) game.startDrill();
  }
  if (input.hit('KeyB')) game.deployRelay();
  if (input.hit('KeyT')) game.togglePanel();
  if (input.hit('KeyC')) { rig.cycle(rover); if (rig.mode === CAM.PHOTO) rig.enterPhoto(rover); audio.ui('tick'); }
  if (input.hit('KeyK')) App.wantShot = true;
  if (input.hit('KeyP')) {
    rig.setMode(rig.mode === CAM.PHOTO ? CAM.CHASE : CAM.PHOTO, rover);
    if (rig.mode === CAM.PHOTO) rig.enterPhoto(rover);
    audio.ui('tick');
  }
  engine.final.uniforms.uLetterbox.value +=
    ((rig.mode === CAM.PHOTO ? 0.22 : 0) - engine.final.uniforms.uLetterbox.value) * Math.min(1, dt * 6);

  rover.lampPower += ((rover.headlights ? 1 : 0) - rover.lampPower) * Math.min(1, dt * 5);

  /* ---- physics ---- */
  if (!photo) {
    rover.hardHit = 0;
    rover.step(dt, ctl, terrain);
    const impact = props.resolve(rover);
    if (impact > 1.6) { game.damage(impact * 1.8, 'BOULDER'); rig.addShake(clamp(impact * 0.16, 0, 1)); }
    if (rover.hardHit > 3.2) {
      game.damage((rover.hardHit - 3.2) * 2.4, 'HARD LANDING');
      rig.addShake(clamp(rover.hardHit * 0.11, 0, 1));
      audio.thud(clamp(rover.hardHit * 0.25, 0.3, 2));
      const p = rover.pos;
      dust.spawn(Math.min(70, 12 + rover.hardHit * 8), p.x, terrain.heightAt(p.x, p.z), p.z,
        clamp(rover.hardHit * 0.30, 0.5, 2.4), 1.3);
    }
    rover.sync();
  }
  rover.updateVisuals(dt, ctl);

  /* ---- tracks + dust from the wheels ---- */
  let slipSum = 0, spinMax = 0, roughSum = 0, contacts = 0;
  for (const w of rover.wheels) {
    spinMax = Math.max(spinMax, Math.abs(w.spinVel));
    if (!w.contact) { w.lastGround.copy(w.worldPos); continue; }
    contacts++;
    slipSum += w.slipLong + w.slipLat;
    roughSum += Math.min(Math.abs(w.compVel) * 0.30, 1);
    // A suspension stop taking a hit is a discrete event, not part of a bed —
    // give it its own transient, panned to the side the wheel is on.
    if (w.compVel > 1.9 && (w._clunk || 0) <= 0) {
      audio.clunk((w.compVel - 1.9) * 0.30, w.side * 0.45);
      w._clunk = 0.22;
    }
    w._clunk = Math.max(0, (w._clunk || 0) - dt);
    const gx = w.worldPos.x, gz = w.worldPos.z;
    const dx = gx - w.lastGround.x, dz = gz - w.lastGround.z;
    const moved = Math.hypot(dx, dz);
    if (moved > 0.10) {
      // One pass must already read as a track; repeats deepen it toward black.
      const strength = clamp(0.52 + w.load / 900 * 0.26 + w.slipLong * 0.30, 0, 0.95);
      terrain.addTrack(w.lastGround.x, w.lastGround.z, gx, gz, 0.44, strength);
      // The rut is real geometry, not a decal: sinkage sets the depth, and the
      // regolith the wheel pushes down comes back up as berms on both flanks.
      const depth = Math.min(0.115, 0.045 + w.sink * 2.0 + w.slipLong * 0.06);
      const steps = Math.min(6, Math.ceil(moved / 0.12));
      for (let s = 1; s <= steps; s++) {
        const f = s / steps;
        terrain.rut(w.lastGround.x + dx * f, w.lastGround.z + dz * f, 0.26, depth, 0);
      }
      w.lastGround.set(gx, w.worldPos.y, gz);
    }
    // Wheelspin excavates. Keep the throttle down in soft ground and you will
    // dig a hole and drop into it, exactly as you would on the real thing.
    if (w.slipLong > 0.22 && Math.abs(rover.speed) < 2.4) {
      terrain.rut(gx, gz, 0.27, 0.06, (w.slipLong - 0.18) * dt * 0.42);
    }
    /* Rooster tails. The grousers fling regolith whether or not the wheel is
       slipping, and at 1/6 g it arcs for twenty metres before it lands — the
       single most recognisable thing about driving on the Moon. */
    const surf = Math.abs(w.spinVel) * 0.335;
    const slip = w.slipLong;
    if (surf > 0.8 && contacts > 0) {
      const rate = (surf * 3.4 + slip * 55) * dt;
      let n = Math.floor(rate);
      if (Math.random() < rate - n) n++;
      if (n > 0) {
        const f = rover.forward;
        const sgn = Math.sign(w.spinVel) || 1;
        dust.spawn(Math.min(n, 4), gx, w.worldPos.y - 0.26, gz,
          0.30 + surf * 0.16 + slip * 1.7, 0.20, -f.x * sgn, -f.z * sgn);
      }
    }
  }
  const speed = rover.vel.length();

  /* ---- lighting the rover: is it in a crater shadow? ---- */
  if (!App._sunVisT || App.elapsed - App._sunVisT > 0.18) {
    App._sunVisT = App.elapsed;
    App._sunVisTarget = terrain.sunVis(rover.pos.x, rover.pos.z, sky.sunDir);
    props.padLight = 1 - terrain.sunVis(HOME.x, HOME.z, sky.sunDir);
  }
  rover.sunVis = lerp(rover.sunVis, App._sunVisTarget ?? 1, Math.min(1, dt * 3));
  engine.sun.intensity = 3.0 * lerp(0.06, 1, rover.sunVis) * clamp(sky.sunDir.y * 12, 0, 1);

  /* ---- hand three's directional shadow map to the terrain shader ----
     The terrain is a custom material, so it is invisible to the built-in
     shadow plumbing; without this the rover and every boulder float. */
  const sh = engine.sun.shadow;
  if (engine.sun.castShadow && sh.map) {
    terrain.uniforms.uRShadow.value = sh.map.texture;
    terrain.uniforms.uRShadowMat.value.copy(sh.matrix);
    terrain.uniforms.uRShadowTexel.value = 1 / sh.mapSize.x;
    terrain.uniforms.uRShadowOn.value = 1;
  } else terrain.uniforms.uRShadowOn.value = 0;

  /* ---- headlight cone into the terrain shader ---- */
  const lampPos = _v.copy(rover.pos).addScaledVector(rover.forward, 1.1).addScaledVector(rover.up, 0.62);
  terrain.uniforms.uLamp.value.copy(lampPos);
  terrain.uniforms.uLampDir.value.copy(rover.forward).addScaledVector(rover.up, -0.30).normalize();
  terrain.uniforms.uLampPow.value = rover.lampPower;

  /* ---- world systems ---- */
  dust.update(dt);
  terrain.update(dt, engine.camera, sky.sunDir);
  sky.update(dt, engine.camera, App.elapsed);
  props.update(dt, App.elapsed, engine.camera);
  game.update(dt, ctl, input);
  rig.update(dt, rover, {
    lookX: raw.lookX, lookY: raw.lookY, zoom: raw.zoom, looking: raw.looking,
    boost: input.down('ShiftLeft', 'ShiftRight'),
    up: input.down('KeyQ'), down: input.down('KeyZ')
  }, photo ? { throttle: raw.throttle, steer: raw.steer } : { throttle: 0, steer: 0 });
  engine.aimShadow(rover.pos, sky.sunDir);

  /* ---- audio mix ---- */
  audio.update(dt, {
    wheelSpin: spinMax, motorLoad: rover.motorLoad, speed,
    slip: clamp(slipSum / 6, 0, 1), rough: clamp(roughSum / 6, 0, 1),
    drilling: game.drill.active, contacts, alarm: game.dangerTone,
    maxSpeed: DRIVE.maxSpeed, spinRef: rover.spinRef
  });
  audio.musicTick(App.elapsed, game.dangerTone);

  /* ---- post ---- */
  engine.final.uniforms.uGlitch.value = Math.max(0,
    engine.final.uniforms.uGlitch.value - dt * 2.2);
  if (game.hull < 40) engine.final.uniforms.uGlitch.value =
    Math.max(engine.final.uniforms.uGlitch.value, (1 - game.hull / 40) * 0.10 * Math.random());
  engine.final.uniforms.uExposure.value = lerp(engine.final.uniforms.uExposure.value,
    1.0 + (1 - rover.sunVis) * 0.55, Math.min(1, dt * 0.9));

  hud.update(dt, game, rover, sky, rig);

  /* ---- autosave ---- */
  if (!App._saveT || App.elapsed - App._saveT > 20) { App._saveT = App.elapsed; Save.write(game.save()); }
}

/** At 73° N the sun never gets high and never sets — it circles the horizon,
    bobbing between about 17° and 31°. Long shadows all day, sweeping like a
    sundial, and a rim wall that keeps its own floor in the dark for hours. */
function sunAltitude(az) {
  return 0.42 + Math.sin(az * 0.5 - 0.4) * 0.12;      // 17° … 31°
}

function syncSun() {
  const { sky, terrain, engine } = App;
  terrain.uniforms.uSunDir.value.copy(sky.sunDir);
  terrain.uniforms.uEarthDir.value.copy(sky.earthDir);
  const lo = clamp(sstep(-0.02, 0.10, sky.sunDir.y), 0, 1);
  terrain.uniforms.uSunCol.value.set(2.62 * lo, 2.46 * lo, 2.22 * lo);
  engine.sun.position.copy(sky.sunDir).multiplyScalar(100);
  engine.fill.intensity = 0.22 + 0.16 * lo;
}

const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3();
/* Otonom sürüş için önceden tahsis edilmiş vektörler (frame başına GC'yi önler) */
const _autoFwd = new THREE.Vector3(), _autoTgt = new THREE.Vector3(), _autoCross = new THREE.Vector3();
const _autoQ = new THREE.Quaternion(); // FPV kamera: mast head dünya yönü

/* ============================================================ */
addEventListener('error', (e) => {
  const t = $('loadtext');
  if (t && !$('boot').classList.contains('hidden')) {
    t.textContent = 'LINK FAILURE — ' + (e.message || 'unknown');
    t.style.color = '#ff5f56';
  }
  console.error(e.error || e.message);
});

boot().catch((err) => {
  console.error(err);
  const t = $('loadtext');
  if (t) { t.textContent = 'LINK FAILURE — ' + err.message; t.style.color = '#ff5f56'; }
});

void PLAYABLE_R; void QUALITY; void Props;
