import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { attachRaceRoomServer, invalidateCircuitCache } from './server/raceRoomServer.mjs';
import { handleCircuitsApi, isValidCircuitData, listValidCircuits } from './server/circuitsApi.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const DIST_DIR = path.resolve(__dirname, 'dist');
const SEED_CIRCUITS_DIR = path.resolve(__dirname, 'circuits');
const SEED_MAPS_DIR = path.resolve(__dirname, 'public', 'maps');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(__dirname, 'data');
const CIRCUITS_DIR = path.join(DATA_DIR, 'circuits');
const UPLOADED_MAPS_DIR = path.join(DATA_DIR, 'maps');
const SEED_MANIFEST_PATH = path.join(DATA_DIR, '.seeded_circuits.json');

const ALLOWED_ORIGINS_RAW = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const ALLOW_ALL_ORIGINS = ALLOWED_ORIGINS_RAW.includes('*');
const ALLOWED_ORIGINS_SET = new Set(ALLOWED_ORIGINS_RAW);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

function isLocalhostName(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function applyCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;

  let allowed = false;
  if (ALLOW_ALL_ORIGINS || ALLOWED_ORIGINS_SET.has(origin)) {
    allowed = true;
  } else {
    try {
      const parsedOrigin = new URL(origin);
      const hostHeader = String(req.headers.host || '').trim();
      if (hostHeader && parsedOrigin.host === hostHeader) {
        allowed = true;
      } else if (isLocalhostName(parsedOrigin.hostname)) {
        allowed = true;
      }
    } catch {
      allowed = false;
    }
  }

  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  }
  return allowed;
}

function initPersistentStorage() {
  fs.mkdirSync(CIRCUITS_DIR, { recursive: true });
  fs.mkdirSync(UPLOADED_MAPS_DIR, { recursive: true });

  let seededList = [];
  if (fs.existsSync(SEED_MANIFEST_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(SEED_MANIFEST_PATH, 'utf8'));
      if (Array.isArray(parsed)) {
        seededList = parsed.filter((item) => typeof item === 'string');
      }
    } catch {
      seededList = [];
    }
  }
  const seededSet = new Set(seededList);
  let manifestChanged = false;

  if (fs.existsSync(SEED_CIRCUITS_DIR)) {
    const seedFiles = fs
      .readdirSync(SEED_CIRCUITS_DIR)
      .filter((f) => f.endsWith('.json') && !f.startsWith('.'));
    for (const file of seedFiles) {
      try {
        const raw = fs.readFileSync(path.join(SEED_CIRCUITS_DIR, file), 'utf8');
        const parsed = JSON.parse(raw);
        if (!isValidCircuitData(parsed)) continue;
        if (!seededSet.has(file)) {
          const targetPath = path.join(CIRCUITS_DIR, file);
          if (!fs.existsSync(targetPath)) {
            fs.writeFileSync(targetPath, raw, 'utf8');
          }
          seededSet.add(file);
          manifestChanged = true;
        }
      } catch {
        // Ignore malformed seed file
      }
    }
  }

  if (manifestChanged || !fs.existsSync(SEED_MANIFEST_PATH)) {
    try {
      fs.writeFileSync(
        SEED_MANIFEST_PATH,
        JSON.stringify(Array.from(seededSet).sort(), null, 2),
        'utf8'
      );
    } catch {}
  }

  const validCount = listValidCircuits(CIRCUITS_DIR).length;
  const mapsCount = fs
    .readdirSync(UPLOADED_MAPS_DIR)
    .filter((f) => !f.startsWith('.')).length;
  console.log(
    `[Storage] persistent storage ready | circuits=${validCount} | uploadedMaps=${mapsCount}`
  );
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function serveFile(req, res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
  } catch {
    res.statusCode = 404;
    res.end('Not found');
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
  res.setHeader('Content-Length', String(stat.size));
  if (ext === '.svg') {
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  }

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Internal server error');
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

initPersistentStorage();

const server = http.createServer(async (req, res) => {
  const urlStr = req.url || '/';
  let pathname = '/';
  try {
    pathname = new URL(urlStr, 'http://localhost').pathname;
  } catch {
    res.statusCode = 400;
    res.end('Bad Request');
    return;
  }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  const corsAllowed = applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.statusCode = corsAllowed ? 204 : 403;
    res.end();
    return;
  }

  // 1. Shared Circuits & Map Upload REST API
  const handledApi = await handleCircuitsApi(req, res, {
    circuitsDir: CIRCUITS_DIR,
    uploadedMapsDir: UPLOADED_MAPS_DIR,
    onCircuitsChanged: () => invalidateCircuitCache(),
  });
  if (handledApi) return;

  // Reject unmatched /api/* endpoints with 404 JSON instead of SPA fallback
  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: 'API endpoint not found' });
    return;
  }

  // 2. Serve static files from persistent uploaded maps, dist/, and public/maps/
  if (req.method === 'GET' || req.method === 'HEAD') {
    let decodedPathname = pathname;
    try {
      decodedPathname = decodeURIComponent(pathname);
    } catch {
      res.statusCode = 400;
      res.end('Bad Request');
      return;
    }

    if (decodedPathname.startsWith('/maps/')) {
      const mapName = path.basename(decodedPathname);
      const uploadedTarget = path.resolve(UPLOADED_MAPS_DIR, mapName);
      if (
        uploadedTarget.startsWith(UPLOADED_MAPS_DIR + path.sep) &&
        fs.existsSync(uploadedTarget) &&
        fs.statSync(uploadedTarget).isFile()
      ) {
        serveFile(req, res, uploadedTarget);
        return;
      }

      const seedMapTarget = path.resolve(SEED_MAPS_DIR, mapName);
      if (
        seedMapTarget.startsWith(SEED_MAPS_DIR + path.sep) &&
        fs.existsSync(seedMapTarget) &&
        fs.statSync(seedMapTarget).isFile()
      ) {
        serveFile(req, res, seedMapTarget);
        return;
      }

      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Map not found');
      return;
    }

    const safeRel = path.normalize(decodedPathname).replace(/^(\.\.[/\\])+/, '');
    const relPath = safeRel === '/' || safeRel === '\\' ? 'index.html' : safeRel.replace(/^[/\\]+/, '');
    const distTarget = path.resolve(DIST_DIR, relPath);
    const isInsideDist = distTarget === DIST_DIR || distTarget.startsWith(DIST_DIR + path.sep);

    if (isInsideDist && fs.existsSync(distTarget) && fs.statSync(distTarget).isFile()) {
      serveFile(req, res, distTarget);
      return;
    }

    const indexHtml = path.join(DIST_DIR, 'index.html');
    if (fs.existsSync(indexHtml)) {
      serveFile(req, res, indexHtml);
      return;
    }
  }

  res.statusCode = 404;
  res.end('Not found. Run "npm run build" first.');
});

attachRaceRoomServer(server, { circuitsDir: CIRCUITS_DIR });

server.listen(PORT, '0.0.0.0', () => {
  console.log(`MiniRace 3D server listening on http://0.0.0.0:${PORT}`);
});
