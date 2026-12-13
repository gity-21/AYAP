/* FPV paneli doğrulama scripti (CLAUDE.md kural 3: çalışan oyunda ölç).
   Edge headless ile oyunu açar, FREE SURVEY başlatır, FPV canvas piksellerini
   ölçer: 3D arka plan geliyor mu (siyah mı), overlay çiziliyor mu.
   Kullanım: node fpv-test.js  →  JSON sonuç + PNG ekran görüntüleri   */
const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const URL = 'http://127.0.0.1:5000/';
const SHOTS = path.join(__dirname, '..', '.shots');

const ARGSETS = [
  // önce gerçek GPU; WebGL yoksa SwiftShader ile tekrar dene
  ['--headless=new', '--enable-unsafe-swiftshader', '--window-size=1680,945'],
  ['--headless=new', '--disable-gpu', '--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
];

const measure = () => {
  const c = window.App && window.App.fpv && window.App.fpv.canvas;
  if (!c) return { err: 'no fpv canvas' };
  const ctx = c.getContext('2d');
  const W = c.width, H = c.height;
  const d = ctx.getImageData(0, 0, W, H).data;
  let sum = 0, non = 0;
  const n = W * H;
  for (let i = 0; i < d.length; i += 4) {
    const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    sum += l;
    if (l > 12) non++;
  }
  return { w: W, h: H, meanLuma: +(sum / n).toFixed(2), nonBlackFrac: +(non / n).toFixed(3) };
};

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const out = { consoleErrors: [], pageErrors: [] };
  let browser = null;
  let page = null;

  for (const args of ARGSETS) {
    browser = await puppeteer.launch({
      executablePath: EDGE, args, defaultViewport: { width: 1680, height: 945 },
    });
    page = await browser.newPage();
    page.on('console', (m) => {
      const t = m.type();
      if (t === 'error' || t === 'warning') out.consoleErrors.push(`[${t}] ${m.text()}`);
      if (m.text().includes('[AYAP]')) out.consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => out.pageErrors.push(String(e)));

    await page.goto(URL, { waitUntil: 'domcontentloaded' });
    try {
      await page.waitForFunction('window.REGOLITH && REGOLITH.state === 1', { timeout: 30000 });
      out.booted = true;
      out.args = args.join(' ');
      break;
    } catch (e) {
      out.booted = false;
      await browser.close();
      browser = null;
    }
  }
  if (!browser || !page) { console.log(JSON.stringify(out, null, 2)); process.exit(1); }

  // FREE SURVEY ile oyunu başlat → state PLAY(2), FPV çizim döngüsü çalışır
  out.startErr = await page.evaluate(() => {
    try { window.REGOLITH.startGame(true); return null; }
    catch (e) { return String((e && e.stack) || e); }
  });
  await page.waitForFunction('window.REGOLITH.state === 2', { timeout: 20000 });
  await new Promise((r) => setTimeout(r, 2600)); // ~150 kare, FPV 5 karede bir çizilir

  out.bootInfo = await page.evaluate(() => ({
    ctxOk: !!window.App.fpv.ctx,
    frameCount: window.App.fpv.frameCount,
    fpvActive: window.App.fpvActive,
    state: window.App.state,
    colliders: window.App.props.colliders.length,
  }));
  out.phaseA_play = await page.evaluate(measure);
  await page.screenshot({ path: path.join(SHOTS, 'fpv-page-play.png') });
  const elA = await page.$('#fpvCanvas2');
  if (elA) await elA.screenshot({ path: path.join(SHOTS, 'fpv-panel-play.png') });

  // Faz B: rover'ı bir kayanın 9 m önüne, kayaya bakacak şekilde ışınla
  out.phaseB = await page.evaluate(() => {
    const A = window.App;
    const cols = A.props.colliders.filter(Boolean).filter((c) => c.x !== undefined);
    if (!cols.length) return { err: 'no colliders' };
    // rover'a en yakın kaya
    let best = null, bd = Infinity;
    for (const c of cols) {
      const d = Math.hypot(c.x - A.rover.pos.x, c.z - A.rover.pos.z);
      if (d < bd) { bd = d; best = c; }
    }
    const dx = best.x - A.rover.pos.x, dz = best.z - A.rover.pos.z;
    const dist = Math.hypot(dx, dz) || 1;
    const ux = dx / dist, uz = dz / dist;
    const px = best.x - ux * 9, pz = best.z - uz * 9;   // kayadan 9 m geriye
    const yaw = Math.atan2(ux, uz);                      // forward +Z ⇒ yaw=atan2(dx,dz)
    A.rover.placeAt(px, pz, yaw);
    return { rock: { x: +best.x.toFixed(1), z: +best.z.toFixed(1), r: best.r },
             rover: { x: +px.toFixed(1), z: +pz.toFixed(1), yaw: +yaw.toFixed(2) } };
  });
  await new Promise((r) => setTimeout(r, 1800));

  // Faz C: YÖN TESTİ — FPV kamerası rover'ın ÖNÜNÜ mü görüyor?
  // Kamera bakış vektörü (matrixWorld 3. kolonunun negatifi) ile rover forward
  // nokta çarpımı: +1 = öne bakıyor (doğru), -1 = arkaya (eski bug).
  // Ayrıca kayaya olan yatay açının kosinüsü: ~1 ise kaya tam karşıda.
  const n0 = await page.evaluate('window.App.fpv.frameCount');
  await page.waitForFunction(
    (n) => window.App.fpv.frameCount >= n + 5,   // en az bir FPV çizimi (5'te bir)
    { timeout: 90000 }, n0
  );
  out.phaseC_direction = await page.evaluate(() => {
    const A = window.App;
    const e = A.fpv.camera.matrixWorld.elements;
    const fx = -e[8], fz = -e[10];                       // kamera bakış yönü (yatay)
    const f = A.rover.forward;
    const dot = (fx * f.x + fz * f.z) / Math.hypot(fx, fz) || 0; // |fwd|=1
    const rx = A.rover.pos.x + f.x * 9, rz = A.rover.pos.z + f.z * 9;
    const tx = rx - A.fpv.camera.position.x, tz = rz - A.fpv.camera.position.z;
    const cosRock = (tx * fx + tz * fz) / (Math.hypot(tx, tz) || 1);
    return { camFwdDotRoverFwd: +dot.toFixed(3), cosAngleToRock: +cosRock.toFixed(3) };
  });

  out.phaseB_rock = await page.evaluate(measure);
  const elB = await page.$('#fpvCanvas2');
  if (elB) await elB.screenshot({ path: path.join(SHOTS, 'fpv-panel-rock.png') });
  await page.screenshot({ path: path.join(SHOTS, 'fpv-page-rock.png') });

  await browser.close();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('TEST FAIL:', e); process.exit(1); });
