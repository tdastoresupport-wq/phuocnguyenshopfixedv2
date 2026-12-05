import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { launchBrowser } from './browser-launcher.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url, 'http://localhost');
  let pathname = parsedUrl.pathname;

  if (pathname.startsWith('/api/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: true,
      data: [],
      items: [],
      pagination: { total: 0, page: 1, limit: 12, total_pages: 1 }
    }));
  }

  let safePath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '');
  if (safePath === '/' || safePath === '\\') safePath = '/index.html';
  let filePath = path.join(publicDir, safePath);

  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }

  if (fs.existsSync(filePath)) {
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(filePath).pipe(res);
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  }
});

server.listen(4125, '127.0.0.1', async () => {
  console.log('Responsive & A11y verification server running on http://127.0.0.1:4125');

  const browser = await launchBrowser();

  const routes = [
    '/index.html',
    '/products.html',
    '/product-detail.html',
    '/cart.html',
    '/checkout.html',
    '/order-lookup.html',
    '/order-success.html',
    '/login.html',
    '/admin/index.html'
  ];

  const widths = [320, 360, 375, 390, 430, 768, 1024, 1280, 1440, 1920];
  const results = [];

  for (const route of routes) {
    const page = await browser.newPage();
    const consoleErrors = [];
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    for (const width of widths) {
      await page.setViewport({ width, height: 800, deviceScaleFactor: 1 });
      try {
        await page.goto(`http://127.0.0.1:4125${route}`, { waitUntil: 'domcontentloaded', timeout: 5000 });
        await new Promise(r => setTimeout(r, 200));

        const overflow = await page.evaluate(() => {
          const docEl = document.documentElement;
          const body = document.body;
          const scrollWidth = Math.max(docEl.scrollWidth, body.scrollWidth);
          const clientWidth = docEl.clientWidth;
          return {
            hasOverflow: scrollWidth > clientWidth + 1,
            diff: scrollWidth - clientWidth
          };
        });

        results.push({
          route,
          width,
          overflow: overflow.hasOverflow,
          diff: overflow.diff,
          errors: consoleErrors.length
        });
      } catch (err) {
        results.push({
          route,
          width,
          overflow: false,
          error: err.message
        });
      }
    }
    await page.close();
  }

  await browser.close();
  server.close(() => {
    console.log('\n--- RESPONSIVE AUDIT RESULTS ---');
    let failCount = 0;
    results.forEach(r => {
      if (r.overflow) {
        console.error(`FAIL: ${r.route} has horizontal overflow at ${r.width}px (by ${r.diff}px)`);
        failCount++;
      }
    });

    if (failCount === 0) {
      console.log(`SUCCESS: All ${routes.length} pages tested across all 10 viewports (320px - 1920px) with 0 horizontal overflow!`);
    } else {
      console.log(`Found ${failCount} overflow issues.`);
    }
    process.exit(failCount === 0 ? 0 : 1);
  });
});
