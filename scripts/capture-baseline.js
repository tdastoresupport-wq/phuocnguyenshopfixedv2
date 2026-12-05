import http from 'http';
import fs from 'fs';
import path from 'path';
import puppeteer from 'puppeteer';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const screenshotDir = path.join(rootDir, 'docs', 'uiux', 'screenshots', 'baseline');

if (!fs.existsSync(screenshotDir)) {
  fs.mkdirSync(screenshotDir, { recursive: true });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

const mockCategories = [
  { id: 'cat-1', name: 'Roblox Items', slug: 'roblox-items', description: 'Vật phẩm Roblox hiếm', icon_url: '/assets/images/categories/cat-roblox-items.svg' },
  { id: 'cat-2', name: 'Gamepass VIP', slug: 'gamepasses', description: 'Gamepass ưu đãi lớn', icon_url: '/assets/images/categories/cat-gamepasses.svg' },
  { id: 'cat-3', name: 'Tài Khoản VIP', slug: 'accounts', description: 'Acc Roblox nhiều Robux', icon_url: '/assets/images/categories/cat-accounts.svg' },
  { id: 'cat-4', name: 'Cày Thuê', slug: 'services', description: 'Dịch vụ cày cấp uy tín', icon_url: '/assets/images/categories/cat-services.svg' }
];

const mockProducts = [
  {
    id: 'prod-1',
    name: 'Gói 10,000 Robux Clean 100% — Nhận Sau 15 Phút',
    slug: 'goi-10000-robux-clean',
    price: 650000,
    original_price: 850000,
    stock_quantity: 45,
    category_slug: 'roblox-items',
    category_name: 'Roblox Items',
    featured: 1,
    image_url: '/assets/images/placeholders/product-placeholder.svg',
    short_description: 'Robux clean chính hãng từ nhóm uy tín, an toàn tuyệt đối.',
    description: 'Robux sạch 100%, bảo hành trọn đời không lo bị ban tài khoản.'
  },
  {
    id: 'prod-2',
    name: 'Gamepass VIP Blox Fruits — x2 Beli & x2 Drop Master',
    slug: 'gamepass-vip-blox-fruits-x2',
    price: 180000,
    original_price: 220000,
    stock_quantity: 20,
    category_slug: 'gamepasses',
    category_name: 'Gamepass VIP',
    featured: 1,
    image_url: '/assets/images/placeholders/product-placeholder.svg',
    short_description: 'Tăng x2 Beli và x2 tỷ lệ rớt đồ vĩnh viễn trong Blox Fruits.',
    description: 'Gamepass chính thức được chuyển thẳng vào tài khoản của bạn.'
  },
  {
    id: 'prod-3',
    name: 'Tài Khoản Blox Fruits Max Level + Dark Blade V2 + Soul Guitar',
    slug: 'acc-blox-fruits-max-lv-dark-blade',
    price: 490000,
    original_price: 600000,
    stock_quantity: 8,
    category_slug: 'accounts',
    category_name: 'Tài Khoản VIP',
    featured: 1,
    image_url: '/assets/images/placeholders/product-placeholder.svg',
    short_description: 'Tài khoản sạch, chưa liên kết email hay số điện thoại.',
    description: 'Full thông tin, bàn giao tức thì sau khi thanh toán.'
  },
  {
    id: 'prod-4',
    name: 'Dịch Vụ Cày Thuê Level 1 Đến Max — Blox Fruits Siêu Tốc',
    slug: 'dich-vu-cay-thue-level-max',
    price: 120000,
    original_price: 150000,
    stock_quantity: 99,
    category_slug: 'services',
    category_name: 'Cày Thuê',
    featured: 1,
    image_url: '/assets/images/placeholders/product-placeholder.svg',
    short_description: 'Cày tay 100%, hoàn thành trong vòng 24 - 48 tiếng.',
    description: 'Đội ngũ cày thuê chuyên nghiệp, cam kết không dùng tool/hack.'
  }
];

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url, 'http://localhost');
  const pathname = parsedUrl.pathname;

  // Mock API routes so UI renders cleanly
  if (pathname === '/api/v1/categories' || pathname === '/api/categories') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, data: mockCategories }));
  }

  if (pathname === '/api/v1/products' || pathname === '/api/products') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: true,
      data: mockProducts,
      pagination: { total: 4, page: 1, limit: 12, total_pages: 1 }
    }));
  }

  if (pathname.startsWith('/api/v1/products/')) {
    const slug = pathname.replace('/api/v1/products/', '');
    const product = mockProducts.find(p => p.slug === slug || p.id === slug) || mockProducts[0];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true, data: product }));
  }

  if (pathname === '/api/v1/auth/me' || pathname === '/api/auth/me') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      success: true,
      data: { id: 'usr-1', email: 'customer@zevx.store', full_name: 'ZevX Gamer', role: 'customer' }
    }));
  }

  if (pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'healthy', database: 'connected' }));
  }

  // Static files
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

server.listen(4123, '127.0.0.1', async () => {
  console.log('Capture server running on http://127.0.0.1:4123');

  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const routes = [
    { name: 'home', path: '/index.html' },
    { name: 'products', path: '/products.html' },
    { name: 'product-detail', path: '/product-detail.html?slug=goi-10000-robux-clean' },
    { name: 'cart', path: '/cart.html' },
    { name: 'checkout', path: '/checkout.html' },
    { name: 'order-lookup', path: '/order-lookup.html' },
    { name: 'order-success', path: '/order-success.html?order_code=ZX-TEST-999' },
    { name: 'login', path: '/login.html' },
    { name: 'register', path: '/register.html' },
    { name: 'profile', path: '/profile.html' },
    { name: 'admin-index', path: '/admin/index.html' },
    { name: 'admin-payments', path: '/admin/payments/index.html' },
    { name: 'admin-login', path: '/admin/login.html' },
    { name: 'terms', path: '/terms.html' },
    { name: 'privacy', path: '/privacy.html' },
    { name: 'warranty', path: '/warranty.html' },
    { name: 'guide', path: '/guide.html' },
    { name: '404', path: '/404.html' }
  ];

  const viewports = [
    { name: 'desktop-1440', width: 1440, height: 900 },
    { name: 'tablet-768', width: 768, height: 1024 },
    { name: 'mobile-390', width: 390, height: 844 },
    { name: 'mobile-320', width: 320, height: 600 }
  ];

  for (const route of routes) {
    for (const vp of viewports) {
      // For some pages only take desktop and mobile 390 to save time unless key page
      if (['mobile-320', 'tablet-768'].includes(vp.name) && !['home', 'products', 'product-detail', 'cart', 'checkout'].includes(route.name)) {
        continue;
      }

      const page = await browser.newPage();
      await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 1 });
      
      try {
        await page.goto(`http://127.0.0.1:4123${route.path}`, { waitUntil: 'networkidle2', timeout: 8000 });
        await new Promise(r => setTimeout(r, 600)); // wait for transitions/DOM
        const filename = `${route.name}_${vp.name}.png`;
        const filepath = path.join(screenshotDir, filename);
        await page.screenshot({ path: filepath, fullPage: true });
        console.log(`Saved screenshot: ${filename}`);
      } catch (err) {
        console.error(`Error capturing ${route.name} at ${vp.name}:`, err.message);
      } finally {
        await page.close();
      }
    }
  }

  await browser.close();
  server.close(() => {
    console.log('Capture finished, server closed.');
    process.exit(0);
  });
});
