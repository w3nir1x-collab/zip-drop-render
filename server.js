import express from 'express';
import multer from 'multer';
import yauzl from 'yauzl';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const MB = 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const positive = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
const fail = (status, message) => Object.assign(new Error(message), { status });

async function validZip(filename) {
  return new Promise((resolve, reject) => {
    yauzl.open(filename, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (error, zip) => {
      if (error) return reject(fail(400, 'Это не ZIP-архив или он повреждён.'));
      let count = 0;
      zip.on('error', () => { zip.close(); reject(fail(400, 'Не удалось прочитать структуру ZIP-архива.')); });
      zip.on('entry', () => {
        if (++count > 100000) { zip.close(); reject(fail(400, 'В архиве слишком много файлов.')); }
        else zip.readEntry();
      });
      zip.on('end', resolve);
      zip.readEntry();
    });
  });
}

function cleanName(original) {
  let name = original;
  // Multipart headers commonly carry UTF-8 bytes through Latin-1.
  if ([...name].every(c => c.charCodeAt(0) <= 255)) {
    const decoded = Buffer.from(name, 'latin1').toString('utf8');
    if (!decoded.includes('\uFFFD')) name = decoded;
  }
  name = name.replaceAll('\\', '/').split('/').pop().replace(/[\x00-\x1f\x7f]/g, '').trim().normalize('NFC');
  if (!name || !/\.zip$/i.test(name) || name.length > 200) throw fail(400, 'Выберите ZIP-архив с именем до 200 символов.');
  return name;
}

export async function createApp(options = {}) {
  const dataDir = path.resolve(options.dataDir ?? process.env.DATA_DIR ?? path.join(here, 'data'));
  const maxUploadBytes = options.maxUploadBytes ?? positive(process.env.MAX_UPLOAD_MB, 500) * MB;
  const maxStorageBytes = options.maxStorageBytes ?? positive(process.env.MAX_STORAGE_MB, 5000) * MB;
  const persistent = options.persistent ?? process.env.STORAGE_PERSISTENT === 'true';
  const tempDir = path.join(dataDir, 'incoming');
  const fileDir = path.join(dataDir, 'archives');
  const recordDir = path.join(dataDir, 'records');
  await Promise.all([tempDir, fileDir, recordDir].map(dir => fs.mkdir(dir, { recursive: true })));
  // Incoming files belong only to this single-instance service; clear interrupted uploads.
  for (const name of await fs.readdir(tempDir)) if (uuid.test(name)) await fs.unlink(path.join(tempDir, name));
  const records = new Map();
  let usedBytes = 0;
  for (const filename of await fs.readdir(recordDir)) {
    if (!uuid.test(filename.replace(/\.json$/, ''))) continue;
    try {
      const record = JSON.parse(await fs.readFile(path.join(recordDir, filename), 'utf8'));
      if (!uuid.test(record.id) || filename !== `${record.id}.json` || typeof record.name !== 'string' || typeof record.comment !== 'string') continue;
      const stat = await fs.stat(path.join(fileDir, `${record.id}.zip`));
      if (stat.size !== record.size) continue;
      records.set(record.id, record); usedBytes += stat.size;
    } catch (error) { console.error(JSON.stringify({ event: 'record_unavailable', filename, code: error.code ?? 'invalid' })); }
  }
  // Recover a crash between moving an archive and committing its metadata.
  for (const name of await fs.readdir(fileDir)) {
    const id = name.replace(/\.zip$/, '');
    if (uuid.test(id) && name === `${id}.zip` && !records.has(id)) await fs.unlink(path.join(fileDir, name));
  }
  const app = express();
  app.disable('x-powered-by');
  if (process.env.RENDER === 'true') app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'" });
    next();
  });
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/api/config', (_req, res) => res.json({ maxUploadBytes, maxStorageBytes, persistent }));
  app.get('/api/files', (req, res) => {
    const q = String(req.query.q ?? '').slice(0, 200).toLocaleLowerCase();
    const page = Math.max(1, Math.min(100000, positive(req.query.page, 1)));
    const all = [...records.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const matching = all.filter(row => `${row.name}\n${row.comment}`.toLocaleLowerCase().includes(q));
    res.set('Cache-Control', 'no-store').json({ files: matching.slice((page - 1) * 30, page * 30),
      page, pages: Math.max(1, Math.ceil(matching.length / 30)), matches: matching.length,
      total: records.size, usedBytes, maxStorageBytes });
  });
  app.get('/api/files/:id', (req, res) => {
    const row = records.get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Архив не найден.' });
    res.set('Cache-Control', 'no-store').json(row);
  });
  app.get('/api/files/:id/download', (req, res, next) => {
    const row = records.get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Архив не найден.' });
    res.set({ 'Content-Type': 'application/zip', 'Cache-Control': 'private, no-store' });
    res.download(path.join(fileDir, `${row.id}.zip`), row.name, error => { if (error) next(error); });
  });
  const upload = multer({
    storage: multer.diskStorage({ destination: tempDir, filename: (_req, _file, cb) => cb(null, randomUUID()) }),
    limits: { fileSize: maxUploadBytes, files: 1, fields: 1, parts: 2, fieldSize: 8000, fieldNameSize: 30 },
    fileFilter: (_req, file, cb) => { try { cleanName(file.originalname); cb(null, true); } catch (error) { cb(error); } },
  }).single('archive');
  let activeUploads = 0;
  let reservedBytes = 0;
  const rates = new Map();
  app.post('/api/files', (req, res, next) => {
    const origin = req.get('origin');
    if (origin) {
      try { if (new URL(origin).host !== req.get('host')) return next(fail(403, 'Загрузка разрешена только с этого сайта.')); }
      catch { return next(fail(403, 'Недопустимый источник запроса.')); }
    }
    const now = Date.now();
    for (const [key, rate] of rates) if (rate.until <= now) rates.delete(key);
    const ip = req.ip ?? 'unknown';
    const rate = rates.get(ip) ?? { count: 0, until: now + 10 * 60 * 1000 };
    if (rate.count >= 10) { res.set('Retry-After', String(Math.ceil((rate.until - now) / 1000))); return next(fail(429, 'Слишком много загрузок. Повторите через несколько минут.')); }
    if (activeUploads >= 2) return next(fail(503, 'Сейчас загружаются другие архивы. Попробуйте чуть позже.'));
    const length = Number(req.get('content-length'));
    const reserve = Number.isSafeInteger(length) && length > 0 ? Math.min(length, maxUploadBytes) : maxUploadBytes;
    if (usedBytes + reservedBytes + reserve > maxStorageBytes) return next(fail(507, 'В хранилище недостаточно места.'));
    rate.count++; rates.set(ip, rate); activeUploads++; reservedBytes += reserve;
    const requestId = randomUUID();
    const started = Date.now();
    upload(req, res, async error => {
      let moved = false; let committed = false; let destination; let metadataTemp;
      try {
        if (error) throw error;
        if (!req.file) throw fail(400, 'Добавьте ZIP-архив.');
        const name = cleanName(req.file.originalname);
        if (typeof req.body?.comment !== 'string' && req.body?.comment !== undefined) throw fail(400, 'Комментарий должен быть текстом.');
        const comment = (req.body?.comment ?? '').replace(/\r\n?/g, '\n').trim();
        if (comment.length > 2000) throw fail(400, 'Комментарий должен быть не длиннее 2000 символов.');
        await validZip(req.file.path);
        if (usedBytes + req.file.size > maxStorageBytes) throw fail(507, 'В хранилище недостаточно места.');
        const id = req.file.filename;
        const row = { id, name, comment, size: req.file.size, createdAt: new Date().toISOString() };
        destination = path.join(fileDir, `${id}.zip`);
        metadataTemp = path.join(recordDir, `${id}.pending`);
        await fs.rename(req.file.path, destination); moved = true;
        await fs.writeFile(metadataTemp, JSON.stringify(row), { flag: 'wx' });
        await fs.rename(metadataTemp, path.join(recordDir, `${id}.json`));
        records.set(id, row); usedBytes += row.size; committed = true;
        console.log(JSON.stringify({ event: 'upload_complete', requestId, id, bytes: row.size, elapsedMs: Date.now() - started }));
        res.status(201).json(row);
      } catch (error) {
        if (!committed) {
          if (req.file?.path) await fs.unlink(req.file.path).catch(() => {});
          if (moved) await fs.unlink(destination).catch(() => {});
          if (metadataTemp) await fs.unlink(metadataTemp).catch(() => {});
        }
        next(error);
      } finally { activeUploads--; reservedBytes -= reserve; }
    });
  });
  app.get('/f/:id', (_req, res) => res.sendFile(path.join(here, 'public/index.html')));
  app.use(express.static(path.join(here, 'public'), { maxAge: '1h', etag: true }));
  app.use((_req, res) => res.status(404).json({ error: 'Страница не найдена.' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    let status = error.status ?? 500;
    let message = error.message;
    if (error instanceof multer.MulterError) {
      status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      message = error.code === 'LIMIT_FILE_SIZE' ? `Архив превышает лимит ${maxUploadBytes / MB} МБ.` : 'Добавьте один ZIP и комментарий до 2000 символов.';
    }
    if (error.code === 'ENOSPC') { status = 507; message = 'В хранилище недостаточно места.'; }
    console.error(JSON.stringify({ event: 'request_failed', method: req.method, status, code: error.code ?? error.name }));
    res.status(status).json({ error: status >= 500 && status !== 507 && status !== 503 ? 'Ошибка сервера. Повторите попытку.' : message });
  });
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await createApp();
  const port = positive(process.env.PORT, 3000);
  const server = app.listen(port, '0.0.0.0', () => console.log(`ZIP Drop: http://localhost:${port}`));
  server.requestTimeout = 15 * 60 * 1000;
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(1), 25000).unref(); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
