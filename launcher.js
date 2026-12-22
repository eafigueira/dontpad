const express = require('express');
const WebSocket = require('ws');
const http = require('http');
const https = require('https');
const path = require('path');
const os = require('os');
const { exec, spawn } = require('child_process');
const { promisify } = require('util');
const { pipeline } = require('stream/promises');
const fs = require('fs');
const fsp = fs.promises;
const multer = require('multer');
const net = require('net');

const run = promisify(exec);

const SUBDOMAIN = process.argv[2];
const PORT = parseInt(process.argv[3], 10);
const TUNNEL_MODE_RAW = (process.argv[4] || process.env.TUNNEL_MODE || 'cloudflare').toLowerCase();
const TUNNEL_MODE = TUNNEL_MODE_RAW === 'lt' ? 'cloudflare' : TUNNEL_MODE_RAW;

if (!SUBDOMAIN || !PORT) {
  console.error('Uso: code-mirror.exe <nome> <porta> [cloudflare|none]');
  console.error('  cloudflare — túnel Cloudflare (padrão; baixa cloudflared se faltar)');
  console.error('  none       — só localhost/LAN (sem túnel externo)');
  process.exit(1);
}

if (TUNNEL_MODE !== 'cloudflare' && TUNNEL_MODE !== 'none') {
  console.error(`Modo de túnel desconhecido: "${TUNNEL_MODE_RAW}". Use cloudflare ou none.`);
  process.exit(1);
}

let serverInstance;
let cloudflareProcess;
let interval;
let shuttingDown = false;
let clients = new Set();
let tunnelUrl = null;
let tunnelReconnectTimer = null;
let tunnelHealthTimer = null;
let tunnelBackoffMs = 2000;
const TUNNEL_BACKOFF_MAX = 60000;
let tunnelStarting = false;
let tunnelHealthFailures = 0;
let tunnelPublicReady = false;
const TUNNEL_DNS_POLL_MS = 5000;
const TUNNEL_DNS_LOG_MS = 15000;

const isPkg = typeof process.pkg !== 'undefined';
const BASE_DIR = isPkg ? process.cwd() : __dirname;
const STATE_FILE = path.join(BASE_DIR, 'state.json');
const TUNNEL_URL_FILE = path.join(BASE_DIR, 'tunnel-url.txt');

// --- Utilitários ---

async function killPortIfBusy(port) {
  console.log(`🔍 Verificando se a porta ${port} está em uso...`);
  try {
    const { stdout } = await run(`netstat -aon | findstr :${port}`);
    const lines = stdout.trim().split('\n').filter(Boolean);
    const pids = new Set();

    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      const pid = parts[parts.length - 1];
      if (pid && !isNaN(pid) && pid !== '0') {
        pids.add(pid);
      }
    }

    if (pids.size === 0) {
      console.log(`✅ Porta ${port} está livre.`);
      return;
    }

    for (const pid of pids) {
      console.log(`⚠️ Porta ${port} em uso. Finalizando PID ${pid}...`);
      await run(`taskkill /PID ${pid} /F`).catch(() => {
        console.warn(`⚠️ Falha ao matar PID ${pid} (talvez já tenha sido finalizado).`);
      });
    }
  } catch (e) {
    // findstr retorna código 1 quando não há linhas = porta livre
    if (e.code === 1) {
      console.log(`✅ Porta ${port} está livre.`);
      return;
    }
    console.warn('⚠️ Não foi possível verificar a porta:', e.message);
  }
}

async function waitForPortToBeListening(port, retries = 20, delay = 300) {
  for (let i = 0; i < retries; i++) {
    const isOpen = await new Promise((resolve) => {
      const socket = new net.Socket();
      socket
        .setTimeout(1000)
        .once('error', () => resolve(false))
        .once('timeout', () => resolve(false))
        .connect(port, '127.0.0.1', () => {
          socket.end();
          resolve(true);
        });
    });

    if (isOpen) return;
    console.log(`⏳ Aguardando o servidor escutar na porta ${port}...`);
    await new Promise((r) => setTimeout(r, delay));
  }
  console.warn(`⚠️ Porta ${port} ainda não escutando após ${retries} tentativas.`);
}

function broadcast(message) {
  clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(message));
    }
  });
}

function clearTunnelTimers() {
  if (tunnelReconnectTimer) {
    clearTimeout(tunnelReconnectTimer);
    tunnelReconnectTimer = null;
  }
  if (tunnelHealthTimer) {
    clearInterval(tunnelHealthTimer);
    tunnelHealthTimer = null;
  }
}

function resetTunnelBackoff() {
  tunnelBackoffMs = 2000;
  tunnelHealthFailures = 0;
}

function scheduleTunnelReconnect(reason) {
  if (shuttingDown || tunnelReconnectTimer || TUNNEL_MODE === 'none') return;

  const delaySec = (tunnelBackoffMs / 1000).toFixed(1);
  console.warn(`⛔ ${reason}. Reconectando em ${delaySec}s...`);

  tunnelReconnectTimer = setTimeout(() => {
    tunnelReconnectTimer = null;
    startTunnel();
  }, tunnelBackoffMs);

  tunnelBackoffMs = Math.min(Math.round(tunnelBackoffMs * 1.5), TUNNEL_BACKOFF_MAX);
}

async function closeTunnel() {
  clearTunnelTimers();

  if (cloudflareProcess) {
    cloudflareProcess.killedByUs = true;
    cloudflareProcess.kill();
    cloudflareProcess = null;
  }

  tunnelUrl = null;
  tunnelPublicReady = false;
}

function stopServer() {
  if (interval) clearInterval(interval);
  if (serverInstance) {
    serverInstance.close(() => {
      console.log('🛑 Servidor finalizado.');
    });
  }
}

const CLOUDFLARED_MIN_BYTES = 1_000_000;

function cloudflaredAssetName() {
  const plat = process.platform;
  const arch = process.arch;
  if (plat === 'win32') {
    return arch === 'arm64' ? 'cloudflared-windows-arm64.exe' : 'cloudflared-windows-amd64.exe';
  }
  if (plat === 'darwin') {
    return arch === 'arm64' ? 'cloudflared-darwin-arm64' : 'cloudflared-darwin-amd64';
  }
  if (arch === 'arm64') return 'cloudflared-linux-arm64';
  return 'cloudflared-linux-amd64';
}

function whichCloudflared() {
  return new Promise((resolve) => {
    const child =
      process.platform === 'win32'
        ? spawn('where.exe', ['cloudflared'], { windowsHide: true })
        : spawn('which', ['cloudflared']);
    let out = '';
    child.stdout.on('data', (d) => {
      out += d.toString();
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) return resolve(null);
      const first = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      resolve(first || null);
    });
  });
}

function getFollow(url, redirectsLeft = 8) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('http:') ? http : https;
    lib
      .get(url, { headers: { 'User-Agent': 'code-mirror' } }, (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('Muitos redirects ao baixar cloudflared'));
            return;
          }
          resolve(getFollow(new URL(res.headers.location, url).toString(), redirectsLeft - 1));
          return;
        }
        resolve({ statusCode: res.statusCode, stream: res });
      })
      .on('error', reject);
  });
}

async function isUsableBinary(filePath) {
  try {
    const st = await fsp.stat(filePath);
    if (!st.isFile() || st.size < CLOUDFLARED_MIN_BYTES) return false;
    if (process.platform === 'win32') {
      const fh = await fsp.open(filePath, 'r');
      try {
        const buf = Buffer.alloc(2);
        await fh.read(buf, 0, 2, 0);
        return buf.toString('ascii') === 'MZ';
      } finally {
        await fh.close();
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function downloadCloudflared(dest) {
  const asset = cloudflaredAssetName();
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.download`;
  await fsp.rm(tmp, { force: true }).catch(() => undefined);

  const { statusCode, stream } = await getFollow(url);
  if (!statusCode || statusCode >= 400) {
    stream.resume();
    throw new Error(`Falha ao baixar cloudflared (HTTP ${statusCode})`);
  }

  await pipeline(stream, fs.createWriteStream(tmp));
  const st = await fsp.stat(tmp);
  if (st.size < CLOUDFLARED_MIN_BYTES) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw new Error(
      `Download do cloudflared parece inválido (${st.size} bytes). Verifique acesso ao GitHub.`
    );
  }

  const fh = await fsp.open(tmp, 'r');
  try {
    const buf = Buffer.alloc(2);
    await fh.read(buf, 0, 2, 0);
    if (process.platform === 'win32' && buf.toString('ascii') !== 'MZ') {
      throw new Error('Arquivo baixado não é um executável Windows (cabeçalho MZ ausente)');
    }
  } finally {
    await fh.close();
  }

  await fsp.rm(dest, { force: true }).catch(() => undefined);
  await fsp.rename(tmp, dest);
  if (process.platform !== 'win32') {
    await fsp.chmod(dest, 0o755);
  }
}

async function ensureCloudflared() {
  const existing = await whichCloudflared();
  if (existing && (await isUsableBinary(existing))) return existing;

  const binName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const shared = path.join(os.homedir(), '.folder-bridge', 'bin', binName);
  if (await isUsableBinary(shared)) return shared;

  const local = path.join(os.homedir(), '.code-mirror', 'bin', binName);
  if (await isUsableBinary(local)) return local;

  await fsp.rm(local, { force: true }).catch(() => undefined);
  console.log('⬇️ cloudflared não encontrado — baixando a release mais recente…');
  await downloadCloudflared(local);
  console.log(`✅ cloudflared instalado em ${local}`);
  return local;
}

async function stopTunnel() {
  await closeTunnel();
  console.log('🔌 Tunnel encerrado.');
}

async function gracefulShutdown() {
  if (shuttingDown) return;
  console.log('\n🧼 Encerrando...');
  shuttingDown = true;
  clearTunnelTimers();
  await stopTunnel();
  stopServer();
  setTimeout(() => process.exit(0), 1000);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (typeof data.text === 'string') return data.text;
    }
  } catch (e) {
    console.warn('⚠️ Não foi possível carregar estado:', e.message);
  }
  return '';
}

let saveStateTimer;
function scheduleSaveState(text) {
  clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    fs.writeFile(STATE_FILE, JSON.stringify({ text, updatedAt: Date.now() }), () => {});
  }, 400);
}

function publishTunnelUrl(url) {
  tunnelUrl = url;
  tunnelPublicReady = false;
  fs.writeFileSync(TUNNEL_URL_FILE, `${url}\n`, 'utf8');
  console.log('');
  console.log(`🌐 URL pública: ${url}`);
  console.log(`   (salva em ${TUNNEL_URL_FILE})`);
  console.log('⏳ Aguardando a Cloudflare publicar o DNS deste hostname...');
  console.log('   Não reinicie o processo: um túnel novo troca o link e a espera recomeça.');
  console.log('');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function dohQueryA(hostname) {
  return new Promise((resolve) => {
    const req = https.get(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
      {
        headers: { Accept: 'application/dns-json', 'User-Agent': 'code-mirror' },
        timeout: 10000,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            const json = JSON.parse(body);
            const answers = (json.Answer || []).filter((item) => item.type === 1 && item.data);
            resolve(answers.map((item) => item.data));
          } catch {
            resolve([]);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
    req.on('error', () => resolve([]));
  });
}

function lookupViaDoh(hostname, options, callback) {
  dohQueryA(hostname).then((ips) => {
    if (!ips.length) {
      const err = new Error(`ENOTFOUND ${hostname}`);
      err.code = 'ENOTFOUND';
      callback(err);
      return;
    }
    if (options && options.all) {
      callback(
        null,
        ips.map((address) => ({ address, family: 4 }))
      );
      return;
    }
    callback(null, ips[0], 4);
  });
}

function probePublicHealth(publicUrl) {
  return new Promise((resolve) => {
    const url = new URL(publicUrl);
    const req = https.request(
      {
        hostname: url.hostname,
        port: 443,
        path: '/health',
        method: 'GET',
        timeout: 15000,
        lookup: lookupViaDoh,
        servername: url.hostname,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function waitForPublicTunnel(url) {
  const hostname = new URL(url).hostname;
  const startedAt = Date.now();
  let lastLog = 0;

  while (!shuttingDown && tunnelUrl === url && cloudflareProcess) {
    const ips = await dohQueryA(hostname);
    if (ips.length && (await probePublicHealth(url))) {
      tunnelPublicReady = true;
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      console.log(`✅ URL acessível em ${elapsedSec}s: ${url}`);
      return true;
    }

    const now = Date.now();
    if (now - lastLog >= TUNNEL_DNS_LOG_MS) {
      lastLog = now;
      const elapsedSec = Math.round((now - startedAt) / 1000);
      const reason = ips.length ? 'DNS ok, origem ainda sem HTTP 200' : 'DNS ainda NXDOMAIN';
      console.log(`⏳ ${reason} (${elapsedSec}s). Mantendo o mesmo túnel: ${url}`);
    }

    await sleep(TUNNEL_DNS_POLL_MS);
  }

  return false;
}

function startTunnelHealthCheck() {
  if (tunnelHealthTimer || !tunnelUrl || TUNNEL_MODE === 'none') return;

  tunnelHealthTimer = setInterval(async () => {
    if (!tunnelUrl || shuttingDown || !tunnelPublicReady) return;

    const ok = await probePublicHealth(tunnelUrl);

    if (ok) {
      tunnelHealthFailures = 0;
      return;
    }

    tunnelHealthFailures++;
    if (tunnelHealthFailures >= 2) {
      console.warn('⚠️ Health check do túnel falhou — forçando reconexão.');
      tunnelHealthFailures = 0;
      forceTunnelReconnect('túnel não responde ao health check');
    }
  }, 45000);
}

async function forceTunnelReconnect(reason) {
  if (tunnelStarting || shuttingDown) return;
  clearTunnelTimers();
  await closeTunnel();
  scheduleTunnelReconnect(reason);
}

async function startCloudflareTunnel() {
  const bin = await ensureCloudflared();
  console.log(`🚇 cloudflared: ${bin}`);

  return new Promise((resolve, reject) => {
    if (cloudflareProcess) {
      cloudflareProcess.killedByUs = true;
      cloudflareProcess.kill();
      cloudflareProcess = null;
    }

    const child = spawn(
      bin,
      ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    cloudflareProcess = child;

    let settled = false;
    let output = '';
    const tryResolve = (text) => {
      process.stderr.write(text);
      output = (output + text).slice(-8000);
      const match = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (match && !settled) {
        settled = true;
        publishTunnelUrl(match[0]);
        resolve();
      }
    };

    child.stdout.on('data', (chunk) => tryResolve(chunk.toString()));
    child.stderr.on('data', (chunk) => tryResolve(chunk.toString()));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.on('close', (code) => {
      if (cloudflareProcess === child) cloudflareProcess = null;
      if (!settled) {
        settled = true;
        reject(new Error(`cloudflared encerrou antes da URL (código ${code})`));
        return;
      }
      if (!shuttingDown && !child.killedByUs) {
        tunnelUrl = null;
        scheduleTunnelReconnect(`cloudflared encerrou (código ${code})`);
      }
    });

    setTimeout(() => {
      if (!settled) {
        settled = true;
        child.killedByUs = true;
        child.kill();
        reject(new Error('timeout aguardando URL do cloudflared (90s)'));
      }
    }, 90000);
  });
}

async function startTunnel() {
  if (TUNNEL_MODE === 'none' || shuttingDown) return;
  if (tunnelStarting) return;

  tunnelStarting = true;
  clearTunnelTimers();

  try {
    await closeTunnel();
    await new Promise((r) => setTimeout(r, 1500));
    await startCloudflareTunnel();
    const ready = await waitForPublicTunnel(tunnelUrl);
    if (!ready) {
      if (!shuttingDown && !tunnelReconnectTimer) {
        scheduleTunnelReconnect('túnel encerrou antes de ficar acessível');
      }
      return;
    }
    resetTunnelBackoff();
    startTunnelHealthCheck();
  } catch (err) {
    console.error('❌ Falha ao criar túnel:', err.message);
    if (!shuttingDown) scheduleTunnelReconnect(err.message);
  } finally {
    tunnelStarting = false;
  }
}

// --- Express ---
const app = express();
const uploadFolder = isPkg
  ? path.join(process.cwd(), 'uploads')
  : path.join(__dirname, 'uploads');

if (!fs.existsSync(uploadFolder)) {
  fs.mkdirSync(uploadFolder, { recursive: true });
}

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadFolder),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname),
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

function safeUploadFilename(originalName) {
  const base = path.basename(originalName || 'arquivo').replace(/[^\w.\-()+ ]/g, '_');
  return `${Date.now()}-${base}`;
}

const pendingUploads = new Map();
const pendingImages = new Map();
const UPLOAD_SESSION_MS = 5 * 60 * 1000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SHARED_IMAGES = 40;
const sharedImages = new Map();

function clearPendingImage(id) {
  const pending = pendingImages.get(id);
  if (!pending) return;
  if (pending.timer) clearTimeout(pending.timer);
  pendingImages.delete(id);
}

function isAllowedImageMime(mime) {
  return /^image\/(png|jpe?g|gif|webp|bmp)$/i.test(mime);
}

function addSharedImage({ id, mimeType, name, data }) {
  sharedImages.set(id, { id, mimeType, name, data, createdAt: Date.now() });

  while (sharedImages.size > MAX_SHARED_IMAGES) {
    const oldest = [...sharedImages.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    sharedImages.delete(oldest.id);
    broadcast({ type: 'imageRemoved', id: oldest.id });
  }

  broadcast({ type: 'imageAdded', id, mimeType, name, data });
  console.log(`🖼️ Imagem compartilhada: ${name} (${id})`);
}

function sendImageSync(ws) {
  for (const img of sharedImages.values()) {
    ws.send(
      JSON.stringify({
        type: 'imageAdded',
        id: img.id,
        mimeType: img.mimeType,
        name: img.name,
        data: img.data,
      })
    );
  }
}

function clearPendingUpload(id) {
  const pending = pendingUploads.get(id);
  if (!pending) return;
  if (pending.timer) clearTimeout(pending.timer);
  pendingUploads.delete(id);
}

function saveUploadedBuffer(originalName, buffer, cb) {
  if (!buffer || buffer.length === 0) {
    return cb(new Error('Arquivo vazio.'));
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    return cb(new Error(`Arquivo excede ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`));
  }
  const filename = safeUploadFilename(originalName);
  const filepath = path.join(uploadFolder, filename);
  fs.writeFile(filepath, buffer, (err) => {
    if (err) return cb(err);
    console.log(`📂 Arquivo enviado: ${filename}`);
    broadcast({ type: 'filesUpdated' });
    cb(null, filename);
  });
}

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    tunnel: tunnelUrl,
    tunnelMode: TUNNEL_MODE,
    clients: clients.size,
  });
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(uploadFolder));

app.post('/upload', (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      console.error('Upload HTTP:', err.message);
      return res.status(400).send(err.message);
    }
    if (!req.file) return res.status(400).send('Nenhum arquivo enviado.');
    console.log(`📂 Arquivo enviado: ${req.file.filename}`);
    broadcast({ type: 'filesUpdated' });
    res.send('Upload concluído!');
  });
});

app.get('/uploads', (req, res) => {
  fs.readdir(uploadFolder, { withFileTypes: true }, (err, entries) => {
    if (err) {
      console.error('Erro ao listar uploads:', err);
      return res.status(500).json([]);
    }

    const files = entries
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);

    res.json(files);
  });
});

app.delete('/uploads/:filename', (req, res) => {
  const filename = req.params.filename;
  const filepath = path.normalize(path.join(uploadFolder, filename));

  if (!filepath.startsWith(uploadFolder)) {
    console.warn('⚠️ Tentativa de acesso fora da pasta de uploads:', filepath);
    return res.status(400).send('Caminho inválido.');
  }

  if (!fs.existsSync(filepath)) {
    return res.status(404).send('Arquivo não encontrado.');
  }

  fs.unlink(filepath, (err) => {
    if (err) {
      console.error('Erro ao excluir arquivo:', err);
      return res.status(500).send('Erro ao excluir arquivo.');
    }
    console.log(`🗑️ Arquivo excluído: ${filename}`);
    broadcast({ type: 'filesUpdated' });
    res.send('Arquivo excluído.');
  });
});

// --- HTTP + WebSocket ---
serverInstance = http.createServer(app);
const WS_CHUNK_MAX = 512 * 1024;

const wss = new WebSocket.Server({
  server: serverInstance,
  maxPayload: WS_CHUNK_MAX + 64 * 1024,
});

let currentText = loadState();

wss.on('connection', (ws) => {
  ws.isAlive = true;
  clients.add(ws);

  ws.send(JSON.stringify({ type: 'init', text: currentText }));
  sendImageSync(ws);

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (message) => {
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }
    if (data.type === 'ping') return;

    if (data.type === 'imageStart') {
      const { id, mimeType, name, size, totalChunks } = data;
      if (
        typeof id !== 'string' ||
        typeof mimeType !== 'string' ||
        typeof name !== 'string' ||
        typeof size !== 'number' ||
        typeof totalChunks !== 'number' ||
        !isAllowedImageMime(mimeType) ||
        size <= 0 ||
        size > MAX_IMAGE_BYTES ||
        totalChunks < 1 ||
        totalChunks > 500
      ) {
        ws.send(JSON.stringify({ type: 'imageDone', id, ok: false, error: 'Imagem inválida.' }));
        return;
      }
      clearPendingImage(id);
      pendingImages.set(id, {
        mimeType,
        name,
        size,
        totalChunks,
        chunks: new Array(totalChunks),
        received: 0,
        ws,
        timer: setTimeout(() => clearPendingImage(id), UPLOAD_SESSION_MS),
      });
      ws.send(JSON.stringify({ type: 'imageProgress', id, percent: 0 }));
      return;
    }

    if (data.type === 'imageChunk') {
      const { id, index, data: chunkData } = data;
      const pending = pendingImages.get(id);
      if (
        !pending ||
        pending.ws !== ws ||
        typeof index !== 'number' ||
        typeof chunkData !== 'string' ||
        index < 0 ||
        index >= pending.totalChunks
      ) {
        return;
      }
      if (pending.chunks[index]) return;

      let chunk;
      try {
        chunk = Buffer.from(chunkData, 'base64');
      } catch {
        ws.send(JSON.stringify({ type: 'imageDone', id, ok: false, error: 'Chunk inválido.' }));
        clearPendingImage(id);
        return;
      }

      pending.chunks[index] = chunk;
      pending.received++;
      const percent = Math.min(99, Math.round((pending.received / pending.totalChunks) * 100));
      ws.send(JSON.stringify({ type: 'imageProgress', id, percent }));
      return;
    }

    if (data.type === 'imageEnd') {
      const { id } = data;
      const pending = pendingImages.get(id);
      if (!pending || pending.ws !== ws) {
        ws.send(JSON.stringify({ type: 'imageDone', id, ok: false, error: 'Sessão de imagem não encontrada.' }));
        return;
      }
      clearPendingImage(id);

      if (pending.received !== pending.totalChunks || pending.chunks.some((c) => !c)) {
        ws.send(JSON.stringify({ type: 'imageDone', id, ok: false, error: 'Imagem incompleta.' }));
        return;
      }

      const buffer = Buffer.concat(pending.chunks);
      if (buffer.length > MAX_IMAGE_BYTES) {
        ws.send(JSON.stringify({ type: 'imageDone', id, ok: false, error: 'Imagem muito grande.' }));
        return;
      }

      const dataB64 = buffer.toString('base64');
      addSharedImage({
        id,
        mimeType: pending.mimeType,
        name: pending.name,
        data: dataB64,
      });
      ws.send(JSON.stringify({ type: 'imageProgress', id, percent: 100 }));
      ws.send(JSON.stringify({ type: 'imageDone', id, ok: true }));
      return;
    }

    if (data.type === 'imageRemove') {
      if (typeof data.id !== 'string' || !sharedImages.has(data.id)) return;
      sharedImages.delete(data.id);
      broadcast({ type: 'imageRemoved', id: data.id });
      return;
    }

    if (data.type === 'uploadStart') {
      const { id, name, size, totalChunks } = data;
      if (
        typeof id !== 'string' ||
        typeof name !== 'string' ||
        typeof size !== 'number' ||
        typeof totalChunks !== 'number' ||
        size <= 0 ||
        size > MAX_UPLOAD_BYTES ||
        totalChunks < 1 ||
        totalChunks > 10000
      ) {
        ws.send(JSON.stringify({ type: 'uploadDone', id, ok: false, error: 'Upload inválido.' }));
        return;
      }
      clearPendingUpload(id);
      pendingUploads.set(id, {
        name,
        size,
        totalChunks,
        chunks: new Array(totalChunks),
        received: 0,
        ws,
        timer: setTimeout(() => clearPendingUpload(id), UPLOAD_SESSION_MS),
      });
      ws.send(JSON.stringify({ type: 'uploadProgress', id, percent: 0 }));
      return;
    }

    if (data.type === 'uploadChunk') {
      const { id, index, data: chunkData } = data;
      const pending = pendingUploads.get(id);
      if (
        !pending ||
        pending.ws !== ws ||
        typeof index !== 'number' ||
        typeof chunkData !== 'string' ||
        index < 0 ||
        index >= pending.totalChunks
      ) {
        return;
      }
      if (pending.chunks[index]) return;

      let chunk;
      try {
        chunk = Buffer.from(chunkData, 'base64');
      } catch {
        ws.send(JSON.stringify({ type: 'uploadDone', id, ok: false, error: 'Chunk inválido.' }));
        clearPendingUpload(id);
        return;
      }

      pending.chunks[index] = chunk;
      pending.received++;
      const percent = Math.min(99, Math.round((pending.received / pending.totalChunks) * 100));
      ws.send(JSON.stringify({ type: 'uploadProgress', id, percent }));
      return;
    }

    if (data.type === 'uploadEnd') {
      const { id } = data;
      const pending = pendingUploads.get(id);
      if (!pending || pending.ws !== ws) {
        ws.send(JSON.stringify({ type: 'uploadDone', id, ok: false, error: 'Sessão de upload não encontrada.' }));
        return;
      }
      clearPendingUpload(id);

      if (pending.received !== pending.totalChunks || pending.chunks.some((c) => !c)) {
        ws.send(JSON.stringify({ type: 'uploadDone', id, ok: false, error: 'Upload incompleto.' }));
        return;
      }

      const buffer = Buffer.concat(pending.chunks);
      saveUploadedBuffer(pending.name, buffer, (err, filename) => {
        if (err) {
          ws.send(JSON.stringify({ type: 'uploadDone', id, ok: false, error: err.message }));
          return;
        }
        ws.send(JSON.stringify({ type: 'uploadProgress', id, percent: 100 }));
        ws.send(JSON.stringify({ type: 'uploadDone', id, ok: true, filename }));
      });
      return;
    }

    if (data.type === 'uploadFile') {
      const uploadId = `legacy-${Date.now()}`;
      if (typeof data.name !== 'string' || typeof data.data !== 'string') {
        ws.send(JSON.stringify({ type: 'uploadDone', id: uploadId, ok: false, error: 'Dados inválidos.' }));
        return;
      }
      let buffer;
      try {
        buffer = Buffer.from(data.data, 'base64');
      } catch {
        ws.send(JSON.stringify({ type: 'uploadDone', id: uploadId, ok: false, error: 'Base64 inválido.' }));
        return;
      }
      saveUploadedBuffer(data.name, buffer, (err, filename) => {
        if (err) {
          ws.send(JSON.stringify({ type: 'uploadDone', id: uploadId, ok: false, error: err.message }));
          return;
        }
        ws.send(JSON.stringify({ type: 'uploadDone', id: uploadId, ok: true, filename }));
      });
      return;
    }

    if (data.type === 'update' && typeof data.text === 'string') {
      currentText = data.text;
      scheduleSaveState(currentText);
      clients.forEach((client) => {
        if (client !== ws && client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ type: 'update', text: currentText }));
        }
      });
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    for (const [id, pending] of pendingUploads) {
      if (pending.ws === ws) clearPendingUpload(id);
    }
    for (const [id, pending] of pendingImages) {
      if (pending.ws === ws) clearPendingImage(id);
    }
    console.log('🔴 Cliente desconectado');
  });
});

interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

// --- Main ---
(async () => {
  if (TUNNEL_MODE_RAW === 'lt') {
    console.log('ℹ️ loca.lt foi removido. Usando túnel Cloudflare.');
  }
  console.log(`📌 Sessão: ${SUBDOMAIN}`);
  console.log(`📌 Porta: ${PORT}`);
  console.log(`📌 Túnel: ${TUNNEL_MODE}`);
  if (currentText) console.log('📄 Estado anterior restaurado do disco.');

  await killPortIfBusy(PORT);
  serverInstance.listen(PORT, async () => {
    console.log(`🚀 Servidor: http://localhost:${PORT}`);
    if (TUNNEL_MODE === 'none') {
      console.log('ℹ️ Modo sem túnel — use IP da máquina na mesma rede, ex.: http://192.168.x.x:' + PORT);
      return;
    }
    await waitForPortToBeListening(PORT);
    await startTunnel();
  });
})();
