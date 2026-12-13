/* Görünüm takası (V) doğrulama: büyük ekran FPV / mini panel chase.
   node swap-test.js  →  JSON + .shots/swap-*.png                       */
const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const URL = 'http://127.0.0.1:5000/';
const SHOTS = path.join(__dirname, '..', '.shots');

const measure = () => {
  const c = window.App.fpv.canvas;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let sum = 0, non = 0;
  for (let i = 0; i < d.length; i += 4) {
    const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    sum += l; if (l > 12) non++;
  }
  return { meanLuma: +(sum / (d.length / 4)).toFixed(2), nonBlackFrac: +(non / (d.length / 4)).toFixed(3) };
};

// Mini panelin ORTASI bir karelik piksel imzası (mast vs chase ayırt etmek için)
const signature = () => {
  const c = window.App.fpv.canvas;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let h = 0;
  for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0;
  return String(h);
};

const waitFpvFrames = (n) => `new Promise(res => {
  const start = window.App.fpv.frameCount;
  const iv = setInterval(() => {
    if (window.App.fpv.frameCount >= start + ${n}) { clearInterval(iv); res(true); }
  }, 100);
})`;

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const out = { pageErrors: [] };
  const browser = await puppeteer.launch({
    executablePath: EDGE,
    args: ['--headless=new', '--enable-unsafe-swiftshader', '--window-size=1680,945'],
    defaultViewport: { width: 1680, height: 945 },
  });
  const page = await browser.newPage();
  page.on('pageerror', (e) => out.pageErrors.push(String(e)));

  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('window.REGOLITH && REGOLITH.state === 1', { timeout: 60000 });
  await page.evaluate('window.REGOLITH.startGame(true)');
  await page.waitForFunction('window.REGOLITH.state === 2', { timeout: 30000 });

  // Normal mod: mini panel mast görüntüsü
  await page.evaluate(waitFpvFrames(2));
  out.normal = {
    renderPassCam: await page.evaluate('window.App.engine.renderPass.camera === window.App.engine.camera ? "chase" : "fpv"'),
    swapped: await page.evaluate('window.App.fpvSwapped'),
    panel: await page.evaluate(measure),
    sig: await page.evaluate(signature),
  };
  const el1 = await page.$('#fpvCanvas2');
  if (el1) await el1.screenshot({ path: path.join(SHOTS, 'swap-normal-panel.png') });

  // TAKAS — rover'ı önce bir kayanın 9m önüne ışınla (box hizalama testi)
  await page.evaluate(() => {
    const A = window.App;
    const cols = A.props.colliders.filter(Boolean).filter((c) => c.x !== undefined);
    let best = null, bd = Infinity;
    for (const c of cols) {
      const d = Math.hypot(c.x - A.rover.pos.x, c.z - A.rover.pos.z);
      if (d < bd) { bd = d; best = c; }
    }
    const dx = best.x - A.rover.pos.x, dz = best.z - A.rover.pos.z;
    const dist = Math.hypot(dx, dz) || 1;
    A.rover.placeAt(best.x - (dx / dist) * 9, best.z - (dz / dist) * 9, Math.atan2(dx / dist, dz / dist));
  });
  await page.evaluate('window.App.toggleViewSwap()');
  await page.evaluate(waitFpvFrames(2));
  out.swapped = {
    renderPassCam: await page.evaluate('window.App.engine.renderPass.camera === window.App.fpv.camera ? "fpv" : "chase"'),
    swapped: await page.evaluate('window.App.fpvSwapped'),
    panel: await page.evaluate(measure),
    sig: await page.evaluate(signature),
    // Tam ekran overlay: görünür mü ve üzerinde bracket çizimi var mı?
    overlay: await page.evaluate(() => {
      const ov = document.getElementById('fpvHudOverlay');
      if (!ov) return { present: false };
      const ctx = ov.getContext('2d');
      const d = ctx.getImageData(0, 0, ov.width, ov.height).data;
      let non = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 10) non++;
      return { present: true, visible: ov.style.display !== 'none',
               w: ov.width, h: ov.height, drawnFrac: +(non / (d.length / 4)).toFixed(4) };
    }),
  };
  const el2 = await page.$('#fpvCanvas2');
  if (el2) await el2.screenshot({ path: path.join(SHOTS, 'swap-swapped-panel.png') });
  await page.screenshot({ path: path.join(SHOTS, 'swap-swapped-page.png') });

  // Geri takas
  await page.evaluate('window.App.toggleViewSwap()');
  await page.evaluate(waitFpvFrames(2));
  out.restored = {
    renderPassCam: await page.evaluate('window.App.engine.renderPass.camera === window.App.engine.camera ? "chase" : "fpv"'),
    swapped: await page.evaluate('window.App.fpvSwapped'),
  };

  out.panelImageChanged = out.normal.sig !== out.swapped.sig;
  await browser.close();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('TEST FAIL:', e); process.exit(1); });
