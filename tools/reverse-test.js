/* Geri manevra düzeltmesi doğrulama: engel önde → fren + GERİ + tek replan.
   node reverse-test.js  →  JSON davranış kaydı                          */
const puppeteer = require('puppeteer-core');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const URL = 'http://127.0.0.1:5000/';

(async () => {
  const out = { pageErrors: [], samples: [] };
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

  // Senaryo: rover'ı en yakın kayanın 6 m önüne koy (8m kontrol noktası kayanın
  // içinde kalır), sahte bir uzak hedef ver — sıkışma döngüsü tetiklenir.
  out.setup = await page.evaluate(() => {
    const A = window.App;
    const cols = A.props.colliders.filter(Boolean).filter((c) => c.x !== undefined);
    let best = null, bd = Infinity;
    for (const c of cols) {
      const d = Math.hypot(c.x - A.rover.pos.x, c.z - A.rover.pos.z);
      if (d < bd) { bd = d; best = c; }
    }
    const dx = best.x - A.rover.pos.x, dz = best.z - A.rover.pos.z;
    const dist = Math.hypot(dx, dz) || 1;
    const px = best.x - (dx / dist) * 6, pz = best.z - (dz / dist) * 6;
    A.rover.placeAt(px, pz, Math.atan2(dx / dist, dz / dist));
    // Sahte rota: hedef kayanın 40m ötesinde (grid hücresi)
    const gx = Math.max(0, Math.min(99, Math.floor((best.x + (dx / dist) * 40 + 500) / 10)));
    const gz = Math.max(0, Math.min(99, Math.floor((best.z + (dz / dist) * 40 + 500) / 10)));
    A.autoPath = [[gx, gz]];
    A.autoTargetIndex = 0;
    A.autoScanGrid = 100; A.autoWorldSize = 1000;
    return { rockDist: +bd.toFixed(1), roverAt: [+px.toFixed(1), +pz.toFixed(1)] };
  });

  // 14 saniye boyunca 0.5 sn'de bir durum örnekle (geri manevra 1-6 sn sürer,
  // sonra replan; takılırsa sayaç artar)
  for (let i = 0; i < 28; i++) {
    await new Promise((r) => setTimeout(r, 500));
    out.samples.push(await page.evaluate(() => ({
      t: +window.App.elapsed.toFixed(1),
      rev: !!window.App.autoReversing,
      speed: +window.App.rover.speed.toFixed(2),
      attempts: window.App._revAttempts || 0,
      hasPath: !!window.App.autoPath,
      btn: document.getElementById('btnAutoDrive').textContent.slice(0, 22),
    })));
  }

  out.analysis = await page.evaluate(() => {
    const logs = Array.from(document.querySelectorAll('#logfeed div, #logfeed *'))
      .map((n) => n.textContent).filter((t) => t && (t.includes('ENGEL') || t.includes('YENİDEN') || t.includes('MANEVA') || t.includes('DURDURULDU')));
    return { hudLogs: [...new Set(logs)].slice(0, 6) };
  });
  out.summary = {
    reversingEngaged: out.samples.some((s) => s.rev),
    backedUp: out.samples.some((s) => s.speed < -0.05),
    replanHappened: out.samples.some((s) => s.attempts >= 1),
    endedWithStopOrPath: out.samples[27] ? (out.samples[27].hasPath || out.samples[27].attempts >= 5 || out.samples[27].btn.includes('BAŞLAT')) : false,
  };
  await browser.close();
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.error('TEST FAIL:', e); process.exit(1); });
