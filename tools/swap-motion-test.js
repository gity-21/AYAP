/* Takas modu hareket testi: FPV kamera pozu her kare güncellenmeli.
   Rover'ı döndür, ardışık karelerde kamera matrix'ini örnekle.         */
const puppeteer = require('puppeteer-core');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const URL = 'http://127.0.0.1:5000/';

(async () => {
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
  await page.evaluate('window.App.toggleViewSwap()');

  // Rover'ı yerinde döndür: mast yaw'ı 5 kare boyunca her kare değişiyor.
  out.samples = await page.evaluate(() => new Promise((resolve) => {
    const A = window.App;
    const cols = [];
    let i = 0;
    const iv = setInterval(() => {
      A.rover.mastYaw = i * 0.15;               // mast her örnekte döner
      A.rover.head.rotation.x = i * 0.03;
      A.rover.sync();
      A.rover.head.updateMatrixWorld(true);
      const c = A.fpv.camera;
      cols.push({
        i,
        px: +c.position.x.toFixed(3),
        pz: +c.position.z.toFixed(3),
        fov: +c.fov.toFixed(1),
        aspect: +c.aspect.toFixed(3),
      });
      if (++i >= 6) { clearInterval(iv); resolve(cols); }
    }, 180);
  }));

  // Konum değişimi: mastYaw değişince kamera pozunun da kare kare değişmesi gerek
  const xs = out.samples.map((s) => s.px);
  const zs = out.samples.map((s) => s.pz);
  out.movedFrames = xs.filter((v, i) => i > 0 && (v !== xs[i - 1] || zs[i] !== zs[i - 1])).length;
  out.expectMoving = 5;   // 6 örnekten ilki hariç hepsi değişmeli
  out.aspectFullscreen = out.samples.every((s) => Math.abs(s.aspect - 1680 / 945) < 0.01);
  await browser.close();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('TEST FAIL:', e); process.exit(1); });
