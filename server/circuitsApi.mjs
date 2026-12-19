import fs from 'fs';
import path from 'path';

export const ALLOWED_MAP_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const ALLOWED_MAP_MIME_TO_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/webp', '.webp'],
]);
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export function isValidCircuitData(data) {
  return Boolean(data && Array.isArray(data.controlPoints) && data.controlPoints.length >= 2);
}

export function listValidCircuits(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.'));
  const circuits = files
    .map((file) => {
      try {
        const raw = fs.readFileSync(path.join(dir, file), 'utf8');
        const parsed = JSON.parse(raw);
        if (!isValidCircuitData(parsed)) return null;
        parsed.fileName = file;
        return parsed;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  circuits.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  return circuits;
}

export function saveCircuitToDisk(
  circuitsDir,
  circuit,
  { preserveSavedAt = false, onChange } = {}
) {
  if (!isValidCircuitData(circuit)) {
    throw new Error('O circuito está vazio (mínimo 2 pontos).');
  }
  const resolvedDir = path.resolve(circuitsDir);
  if (!fs.existsSync(resolvedDir)) fs.mkdirSync(resolvedDir, { recursive: true });

  const safeName =
    String(circuit.name || 'circuito')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9_-]/g, '_')
      .replace(/_+/g, '_') || 'circuito';

  const filename = safeName + '.json';
  const filePath = path.resolve(resolvedDir, filename);
  if (!filePath.startsWith(resolvedDir + path.sep)) {
    throw new Error('Invalid circuit file path');
  }

  const savedAt =
    preserveSavedAt && Number.isFinite(Number(circuit.savedAt))
      ? Number(circuit.savedAt)
      : Date.now();

  const nextCircuit = {
    ...circuit,
    id: circuit.id || 'circuit_' + Date.now(),
    fileName: filename,
    savedAt,
  };
  const nextRaw = JSON.stringify(nextCircuit, null, 2);

  if (fs.existsSync(filePath)) {
    try {
      const existingRaw = fs.readFileSync(filePath, 'utf8');
      const existingParsed = JSON.parse(existingRaw);
      if (isValidCircuitData(existingParsed) && existingRaw !== nextRaw) {
        const backupsDir = path.join(resolvedDir, '.backups');
        if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });
        const backupName = `${safeName}_${Date.now()}.json`;
        fs.writeFileSync(path.join(backupsDir, backupName), existingRaw, 'utf8');
        const prefix = `${safeName}_`;
        const matching = fs
          .readdirSync(backupsDir)
          .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
          .sort();
        if (matching.length > 5) {
          for (const oldFile of matching.slice(0, matching.length - 5)) {
            try {
              fs.unlinkSync(path.join(backupsDir, oldFile));
            } catch {}
          }
        }
      }
    } catch {}
  }

  fs.writeFileSync(filePath, nextRaw, 'utf8');
  if (typeof onChange === 'function') onChange();
  return { circuit: nextCircuit, filename };
}

export function deleteCircuitFromDisk(circuitsDir, rawId, { onChange } = {}) {
  const id = String(rawId || '').trim();
  if (!id || !circuitsDir) return false;
  const resolvedDir = path.resolve(circuitsDir);
  if (!fs.existsSync(resolvedDir)) return false;

  const files = fs
    .readdirSync(resolvedDir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.'));

  for (const file of files) {
    const fullPath = path.resolve(resolvedDir, file);
    if (!fullPath.startsWith(resolvedDir + path.sep)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      if (
        data.id === id ||
        file === `${id}.json` ||
        file === id ||
        (data.name && String(data.name).toLowerCase() === id.toLowerCase())
      ) {
        fs.unlinkSync(fullPath);
        if (typeof onChange === 'function') onChange();
        return true;
      }
    } catch {
      // Ignore invalid JSON file
    }
  }
  return false;
}

export function readBody(req, { maxBytes = 50 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        fail(err);
        req.resume();
        req.destroy();
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onError = (err) => {
      fail(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.end(JSON.stringify(payload));
}

function handleBodyError(res, err) {
  if (err && err.statusCode === 413) {
    sendJson(res, 413, { error: 'Payload too large' });
    return;
  }
  if (err instanceof SyntaxError) {
    sendJson(res, 400, { error: 'Invalid JSON payload' });
    return;
  }
  sendJson(res, 500, { error: 'Internal server error' });
}

export async function handleCircuitsApi(
  req,
  res,
  { circuitsDir, uploadedMapsDir, onCircuitsChanged } = {}
) {
  const urlStr = req.url || '/';
  let pathname = '/';
  try {
    pathname = new URL(urlStr, 'http://localhost').pathname;
  } catch {
    sendJson(res, 400, { error: 'Bad Request' });
    return true;
  }

  // 1. GET /api/circuits
  if (req.method === 'GET' && pathname === '/api/circuits') {
    try {
      const circuits = listValidCircuits(circuitsDir);
      sendJson(res, 200, circuits);
    } catch {
      sendJson(res, 500, { error: 'Failed to list circuits' });
    }
    return true;
  }

  // 1b. GET /api/circuits/export-all
  if (req.method === 'GET' && pathname === '/api/circuits/export-all') {
    try {
      const circuits = listValidCircuits(circuitsDir);
      const dateStr = new Date().toISOString().slice(0, 10);
      sendJson(
        res,
        200,
        {
          version: 1,
          exportedAt: Date.now(),
          circuits,
        },
        {
          'Content-Disposition': `attachment; filename="minirace3d_circuits_backup_${dateStr}.json"`,
        }
      );
    } catch {
      sendJson(res, 500, { error: 'Failed to export circuits' });
    }
    return true;
  }

  // 1c. GET /api/storage-status (no absolute filesystem paths leaked)
  if (req.method === 'GET' && pathname === '/api/storage-status') {
    try {
      const circuitsCount = listValidCircuits(circuitsDir).length;
      const uploadedMapsCount =
        uploadedMapsDir && fs.existsSync(uploadedMapsDir)
          ? fs.readdirSync(uploadedMapsDir).filter((f) => !f.startsWith('.')).length
          : 0;
      sendJson(res, 200, {
        persistent: true,
        circuitsCount,
        uploadedMapsCount,
      });
    } catch {
      sendJson(res, 500, { error: 'Failed to read storage status' });
    }
    return true;
  }

  // 1d. GET /api/circuits/:id
  if (req.method === 'GET' && pathname.startsWith('/api/circuits/')) {
    let id = '';
    try {
      id = decodeURIComponent(pathname.slice('/api/circuits/'.length).trim());
    } catch {
      sendJson(res, 400, { error: 'Invalid circuit identifier' });
      return true;
    }
    if (!id) {
      sendJson(res, 400, { error: 'Invalid circuit identifier' });
      return true;
    }
    try {
      const resolvedDir = path.resolve(circuitsDir);
      if (fs.existsSync(resolvedDir)) {
        const files = fs
          .readdirSync(resolvedDir)
          .filter((f) => f.endsWith('.json') && !f.startsWith('.'));
        for (const file of files) {
          const fullPath = path.resolve(resolvedDir, file);
          if (!fullPath.startsWith(resolvedDir + path.sep)) continue;
          try {
            const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
            if (!isValidCircuitData(parsed)) continue;
            if (
              parsed.id === id ||
              file === `${id}.json` ||
              file === id ||
              (parsed.name && String(parsed.name).toLowerCase() === id.toLowerCase())
            ) {
              parsed.fileName = file;
              sendJson(res, 200, parsed);
              return true;
            }
          } catch {}
        }
      }
      sendJson(res, 404, { error: 'Circuit not found' });
    } catch {
      sendJson(res, 500, { error: 'Failed to read circuit' });
    }
    return true;
  }

  // 2. POST /api/circuits
  if (req.method === 'POST' && pathname === '/api/circuits') {
    try {
      const body = await readBody(req);
      const circuit = JSON.parse(body);
      if (!isValidCircuitData(circuit)) {
        sendJson(res, 400, { error: 'O circuito está vazio (mínimo 2 pontos).' });
        return true;
      }
      const saved = saveCircuitToDisk(circuitsDir, circuit, {
        preserveSavedAt: false,
        onChange: onCircuitsChanged,
      });
      sendJson(res, 200, {
        success: true,
        circuit: saved.circuit,
        filename: saved.filename,
        path: 'circuits/' + saved.filename,
      });
    } catch (err) {
      handleBodyError(res, err);
    }
    return true;
  }

  // 2b. POST /api/circuits/bulk
  if (req.method === 'POST' && pathname === '/api/circuits/bulk') {
    try {
      const body = await readBody(req);
      const parsed = JSON.parse(body);
      const items = Array.isArray(parsed) ? parsed : parsed?.circuits;
      if (!Array.isArray(items)) {
        sendJson(res, 400, { error: 'Formato inválido: esperado array de circuitos.' });
        return true;
      }

      const savedList = [];
      let skippedCount = 0;
      for (const item of items) {
        if (!isValidCircuitData(item)) {
          skippedCount++;
          continue;
        }
        const saved = saveCircuitToDisk(circuitsDir, item, { preserveSavedAt: true });
        savedList.push(saved.circuit);
      }
      if (savedList.length > 0 && typeof onCircuitsChanged === 'function') {
        onCircuitsChanged();
      }

      sendJson(res, 200, {
        success: true,
        savedCount: savedList.length,
        skippedCount,
        circuits: savedList,
      });
    } catch (err) {
      handleBodyError(res, err);
    }
    return true;
  }

  // 3. DELETE /api/circuits/:id
  if (req.method === 'DELETE' && pathname.startsWith('/api/circuits/')) {
    let id = '';
    try {
      id = decodeURIComponent(pathname.slice('/api/circuits/'.length).trim());
    } catch {
      sendJson(res, 400, { error: 'Invalid circuit identifier' });
      return true;
    }
    const deleted = deleteCircuitFromDisk(circuitsDir, id, { onChange: onCircuitsChanged });
    sendJson(res, 200, { success: deleted });
    return true;
  }

  // 4. POST /api/upload-map
  if (req.method === 'POST' && pathname === '/api/upload-map') {
    try {
      const body = await readBody(req, { maxBytes: 40 * 1024 * 1024 });
      const payload = JSON.parse(body);
      const dataUrl = typeof payload?.dataUrl === 'string' ? payload.dataUrl : '';
      const rawName = typeof payload?.fileName === 'string' ? payload.fileName : payload?.filename;
      if (!dataUrl) {
        sendJson(res, 400, { error: 'Missing dataUrl' });
        return true;
      }
      const matches = dataUrl.match(/^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/);
      if (!matches || matches.length !== 3) {
        sendJson(res, 400, { error: 'Invalid dataUrl format' });
        return true;
      }
      const mimeType = matches[1].toLowerCase().trim();
      const inputExt = typeof rawName === 'string' ? path.extname(rawName).toLowerCase() : '';
      if (mimeType.includes('svg') || inputExt === '.svg') {
        sendJson(res, 400, {
          error: 'SVG uploads are not allowed; upload PNG/JPEG/WebP.',
        });
        return true;
      }

      const ext = ALLOWED_MAP_MIME_TO_EXT.get(mimeType);
      if (!ext || !ALLOWED_MAP_EXTS.has(ext)) {
        sendJson(res, 400, {
          error: 'Unsupported image format. Allowed: PNG, JPEG, WebP.',
        });
        return true;
      }

      const buffer = Buffer.from(matches[2], 'base64');
      if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
        sendJson(res, buffer.length === 0 ? 400 : 413, {
          error: buffer.length === 0 ? 'Empty image payload' : 'Image exceeds 25 MB limit',
        });
        return true;
      }

      const cleanBase =
        String(rawName || 'map')
          .replace(/\.[^/.]+$/, '')
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9_-]/g, '_')
          .slice(0, 64) || 'map';
      const finalFileName = 'upload_' + cleanBase + '_' + Date.now() + ext;

      const resolvedMapsDir = path.resolve(uploadedMapsDir);
      if (!fs.existsSync(resolvedMapsDir)) fs.mkdirSync(resolvedMapsDir, { recursive: true });
      const targetPath = path.resolve(resolvedMapsDir, finalFileName);
      if (!targetPath.startsWith(resolvedMapsDir + path.sep)) {
        sendJson(res, 400, { error: 'Invalid upload filename' });
        return true;
      }
      fs.writeFileSync(targetPath, buffer);

      sendJson(res, 200, {
        success: true,
        url: '/maps/' + finalFileName,
        filename: finalFileName,
      });
    } catch (err) {
      handleBodyError(res, err);
    }
    return true;
  }

  return false;
}
