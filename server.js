const path = require('path');
const express = require('express');
const multer = require('multer');
const { inspectToolchain } = require('./src/toolchain');
const { inspectWebsite } = require('./src/siteInspector');
const { BuildManager } = require('./src/buildManager');

const PORT = parseInt(process.env.PORT || '3000', 10);
const app = express();
const buildManager = new BuildManager(__dirname);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error('App logo must be a PNG, JPG, or WebP image.'));
    }
    cb(null, true);
  },
});

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', async (_req, res) => {
  try {
    const status = await inspectToolchain();
    res.json({
      ok: true,
      toolchainReady: status.toolchainReady,
      androidCompileSdk: status.androidCompileSdk,
      installedPlatforms: status.installedPlatforms,
      installedBuildTools: status.installedBuildTools,
      missing: status.missing,
      summary: status.summary,
    });
  } catch (err) {
    res.status(500).json({ ok: false, toolchainReady: false, error: err.message });
  }
});

app.post('/api/inspect-url', async (req, res) => {
  try {
    const { url } = req.body || {};
    const info = await inspectWebsite(url, true);
    res.json(info);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

function decodeDataUrlIcon(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return null;
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length === 0 || buf.length > 2 * 1024 * 1024) return null;
  return buf;
}

app.post('/api/builds', upload.single('appLogo'), async (req, res) => {
  try {
    const iconBuffer = req.file?.buffer || decodeDataUrlIcon(req.body?.fetchedIconDataUrl);
    const job = buildManager.enqueueBuild(req.body || {}, iconBuffer);
    res.status(202).json(job);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/builds/:id', (req, res) => {
  const job = buildManager.getJob(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Build job not found.' });
  }
  res.json(job);
});

app.get('/api/builds/:id/download', (req, res) => {
  const apk = buildManager.getApkForDownload(req.params.id);
  if (!apk) {
    return res.status(404).json({ error: 'Signed APK not found or build did not succeed.' });
  }

  buildManager.recordDownload(apk);
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', `attachment; filename="${apk.filename}"`);
  res.sendFile(apk.filePath);
});

app.get('/api/history/builds', (_req, res) => {
  res.json(buildManager.listBuildHistory());
});

app.get('/api/history/downloads', (_req, res) => {
  res.json(buildManager.listDownloadHistory());
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `Upload error: ${err.message}` });
  }
  res.status(400).json({ error: err.message || 'Bad request' });
});

app.listen(PORT, () => {
  console.log(`Web2APK Studio server running at http://localhost:${PORT}`);
});
